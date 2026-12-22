import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { JSDOM } from 'jsdom';
import { createMountTracker, failFileAfter, JSDOM_FILE_TIMEOUT_MS } from './helpers/jsdomCleanup.mjs';

// Browser-side session and sign-in handling: expired sessions (#214, #215),
// the tier wait before WinDBG (#213), sign-out races (#216), and the scrub of
// invented driver names (#210). fetch and XMLHttpRequest are stubbed.
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const file = name => JSON.stringify(path.join(root, name));

let bundles = 0;
async function load(entry) {
  const bundle = await rolldown({
    input: 'entry',
    platform: 'browser',
    logLevel: 'silent',
    transform: { define: { 'process.env.NODE_ENV': '"development"' } },
    plugins: [{
      name: 'entry',
      resolveId: id => (id === 'entry' ? id : null),
      load: id => (id === 'entry' ? entry : null)
    }]
  });
  const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
  // A fresh URL gives each test its own module state (session, tier).
  return import(`data:text/javascript;base64,${Buffer.from(output[0].code, 'utf8').toString('base64')}#${++bundles}`);
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function installBrowser(t, { sso = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><div id="root"></div>', { url: 'https://bsod.windowsforum.com/analyzer' });
  const { window } = dom;
  if (sso) window.__WF_SSO_ENABLED__ = true;
  const values = {
    window, document: window.document, localStorage: window.localStorage, CustomEvent: window.CustomEvent,
    FileReader: class {
      readAsArrayBuffer(blob) {
        blob.arrayBuffer().then(result => { this.result = result; this.onload?.({ target: this }); });
      }
    },
    fetch: undefined, XMLHttpRequest: undefined, IS_REACT_ACT_ENVIRONMENT: true
  };
  const saved = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    window.close();
  });
  const invalidations = { count: 0 };
  window.addEventListener('bsod-session-invalid', () => { invalidations.count++; });
  return { window, invalidations };
}

// answer(n) gives the nth upload's { status, body }.
function installUpload(answer) {
  const state = { uploads: 0 };
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {
      const { status, body } = answer(++state.uploads);
      this.status = status;
      this.responseText = JSON.stringify(body);
      queueMicrotask(() => this.onload());
    }
    abort() {}
  };
  return state;
}
const queuedUpload = () => ({ status: 200, body: { success: true, data: { uid: 'x', status: 'pending', handle: 'h' } } });
const failedUpload = () => ({ status: 503, body: { success: false, error: 'WinDBG unavailable', code: 'WINDBG_UNAVAILABLE' } });
const finishedUpload = () => ({ status: 200, body: { success: true, cached: true, cachedAnalysis: 'BUGCHECK_CODE: d1\nMODULE_NAME: foo', data: { uid: 'x', handle: 'h' } } });

const report = extra => json(200, { text: JSON.stringify({ summary: 's', probableCause: 'c', culprit: 'foo.sys', recommendations: [], ...extra }) });
const dump = (text = '') => {
  const bytes = new Uint8Array(4096);
  bytes.set([0x4d, 0x44, 0x4d, 0x50]);
  bytes.set(Buffer.from(text, 'latin1'), 2048);
  return { id: 'f1', file: new File([bytes], 'crash.dmp'), dumpType: 'minidump', status: 'ANALYZING' };
};

const PROXY = `
export { analyzeDumpFiles } from ${file('services/geminiProxy.ts')};
export { setClientTier } from ${file('services/tierState.ts')};`;

// --- #214 ---

for (const code of ['TURNSTILE_REQUIRED', 'NO_SESSION']) {
  for (const leg of ['upload', 'status', 'download']) {
    test(`a lost session (${code}) on the WinDBG ${leg} leg asks for the security check, not local analysis (#214)`, async t => {
      const { invalidations } = installBrowser(t);
      const { analyzeDumpFiles } = await load(PROXY);
      const lost = { error: code === 'NO_SESSION' ? 'Session required' : 'Turnstile verification required', code };
      const upload = installUpload(leg === 'upload' ? () => ({ status: 401, body: lost }) : queuedUpload);
      let aiCalls = 0;
      let legCalls = 0;
      globalThis.fetch = async url => {
        if (String(url).includes('generateContent')) { aiCalls++; return report(); }
        if (String(url).startsWith(`/api/windbg/${leg}`)) { legCalls++; return json(401, lost); }
        if (String(url).startsWith('/api/windbg/status')) return json(200, { success: true, data: { status: 'completed' } });
        if (String(url) === '/api/auth/session') return json(401, { code: 'TURNSTILE_REQUIRED' });
        throw new Error(`unexpected fetch ${url}`);
      };
      const [result] = await analyzeDumpFiles([dump()]);
      assert.equal(result.status, 'ERROR');
      assert.match(result.error, /Turnstile verification required/);
      assert.equal(aiCalls, 0, 'no fallback analysis');
      assert.equal(upload.uploads + legCalls, leg === 'upload' ? 1 : 2, 'no retry loop');
      assert.equal(invalidations.count, 1, 'the visitor is asked once');
    });
  }
}

// --- #215 ---

const SESSION_LEGS = {
  'archive extraction': {
    path: '/api/extract-archive',
    run: m => m.extractArchiveServerSide(new File(['7z'], 'dumps.7z'))
  },
  'cache check': {
    path: '/api/cache/check',
    run: m => m.checkCacheStatus([new File(['MDMP'], 'a.dmp')])
  }
};
const SERVICES = `
export { extractArchiveServerSide } from ${file('services/archiveService.ts')};
export { checkCacheStatus } from ${file('services/windbgService.ts')};`;

for (const [label, { path: legPath, run }] of Object.entries(SESSION_LEGS)) {
  for (const renewable of [true, false]) {
    test(`${label}: an expired session is ${renewable ? 'renewed and the request retried once' : 'not retried when it cannot be renewed'} (#215)`, async t => {
      const { invalidations } = installBrowser(t);
      const m = await load(SERVICES);
      const calls = [];
      // The retry is refused as well, so an unbounded loop would show up here.
      globalThis.fetch = async url => {
        calls.push(String(url));
        if (String(url) === '/api/auth/session') {
          return renewable ? json(200, { success: true }) : json(401, { code: 'TURNSTILE_REQUIRED' });
        }
        return json(401, { error: 'Session required', code: 'NO_SESSION' });
      };
      const outcome = await run(m).catch(error => error);
      assert.deepEqual(calls, [legPath, '/api/auth/session', ...(renewable ? [legPath] : [])]);
      assert.equal(invalidations.count, 1);
      if (label === 'cache check') assert.equal([...outcome.values()][0].cached, false);
      else if (!renewable) assert.match(outcome.message, /session expired.*security check.*dumps\.7z/i);
    });
  }
}

test('the cache answer of the retried request is used (#215)', async t => {
  installBrowser(t);
  const m = await load(SERVICES);
  let checks = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) === '/api/auth/session') return json(200, { success: true });
    if (++checks === 1) return json(401, { code: 'NO_SESSION' });
    return json(200, { success: true, cached: Object.fromEntries(JSON.parse(init.body).hashes.map(h => [h, true])) });
  };
  const result = await m.checkCacheStatus([new File(['MDMP'], 'a.dmp')]);
  assert.equal([...result.values()][0].cached, true);
});

// --- #213 ---

test('an analysis started before sign-in resolves waits for the premium tier (#213)', async t => {
  installBrowser(t, { sso: true });
  const { analyzeDumpFiles, setClientTier } = await load(PROXY);
  const upload = installUpload(finishedUpload);
  globalThis.fetch = async () => report();
  const run = analyzeDumpFiles([dump()]);
  await settle();
  assert.equal(upload.uploads, 0);
  setClientTier('premium');
  const [result] = await run;
  assert.equal(result.analysisMethod, 'windbg');
  assert.equal(upload.uploads, 1);
});

test('a tier that never resolves is waited for once, then the local path runs (#213)', async t => {
  installBrowser(t, { sso: true });
  const { analyzeDumpFiles } = await load(PROXY);
  const upload = installUpload(finishedUpload);
  let aiCalls = 0;
  globalThis.fetch = async () => { aiCalls++; return report(); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = analyzeDumpFiles([dump(), dump(), dump()]);
  await settle();
  assert.equal(aiCalls, 0, 'still waiting');
  t.mock.timers.tick(5000);
  const results = await run;
  assert.deepEqual(results.map(r => r.analysisMethod), ['local', 'local', 'local']);
  assert.equal(upload.uploads, 0);
});

test('cancelling a run stops the wait for the tier at once (#213)', async t => {
  installBrowser(t, { sso: true });
  const { analyzeDumpFiles } = await load(PROXY);
  const upload = installUpload(finishedUpload);
  let aiCalls = 0;
  globalThis.fetch = async () => { aiCalls++; return report(); };
  t.mock.timers.enable({ apis: ['setTimeout'] }); // never advanced
  const controller = new AbortController();
  const run = analyzeDumpFiles([dump()], undefined, undefined, undefined, { signal: controller.signal });
  await settle();
  assert.equal(aiCalls, 0, 'the run is waiting');
  controller.abort();
  const [result] = await run;
  assert.equal(result.status, 'ERROR');
  assert.equal(aiCalls + upload.uploads, 0);
});

test('with forum sign-in off nothing waits for a tier (#213)', async t => {
  installBrowser(t);
  const { analyzeDumpFiles } = await load(PROXY);
  installUpload(finishedUpload);
  globalThis.fetch = async () => report();
  t.mock.timers.enable({ apis: ['setTimeout'] }); // never advanced
  const [result] = await analyzeDumpFiles([dump()]);
  assert.equal(result.analysisMethod, 'windbg');
});

// --- #210 ---

async function localReport(t, dumpText, aiReport) {
  installBrowser(t);
  const { analyzeDumpFiles } = await load(PROXY);
  installUpload(failedUpload);
  globalThis.fetch = async () => report(aiReport);
  const [result] = await analyzeDumpFiles([dump(dumpText)]);
  assert.equal(result.analysisMethod, 'local', result.error);
  return result.report;
}

test('invented driver names are scrubbed from every field without a bug check (#210)', async t => {
  const scrubbed = await localReport(t, 'nothing of note', {
    summary: 'Crash in wxr.sys.',
    probableCause: 'The driver WEB.SYS (or vS .sys) failed.',
    culprit: ' wxr.sys ',
    recommendations: ['Update wXr.sys', 'Update the web browser; compare AMD vs Intel, and .dll vs .sys files', 'Check epp-web.sys and srvs.sys'],
    hardwareError: { isHardwareError: true, errorType: 'x', component: 'y', severity: 'fatal', details: [], recommendations: ['Remove Vs.sys'] }
  });
  const gone = '[driver name could not be determined]';
  assert.equal(scrubbed.culprit, 'Could not determine culprit driver');
  assert.equal(scrubbed.summary, `Crash in ${gone}.`);
  assert.equal(scrubbed.probableCause, `The driver ${gone} (or ${gone}) failed.`);
  assert.deepEqual(scrubbed.recommendations, [
    `Remove ${gone}`,
    `Update ${gone}`,
    'Update the web browser; compare AMD vs Intel, and .dll vs .sys files',
    'Check epp-web.sys and srvs.sys'
  ]);
});

test('a driver name that is in the dump is never scrubbed (#210)', async t => {
  const kept = await localReport(t, '\\SystemRoot\\System32\\drivers\\VS.sys', {
    summary: 'Crash in vs.sys, not wXr.sys.',
    probableCause: 'vS.sys failed.',
    culprit: 'vs.sys',
    recommendations: ['Update vs.sys']
  });
  assert.equal(kept.culprit, 'vs.sys');
  assert.equal(kept.summary, 'Crash in vs.sys, not [driver name could not be determined].');
  assert.equal(kept.probableCause, 'vS.sys failed.');
  assert.deepEqual(kept.recommendations, ['Update vs.sys']);
});

// --- #216 ---

const AUTH = `
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${file('hooks/useAuth.tsx')};
export { getClientTier } from ${file('services/tierState.ts')};
export { act };
export const seen = {};
const Probe = () => { seen.auth = useAuth(); return null; };
export async function mount(container) {
  const r = createRoot(container);
  await act(async () => { r.render(React.createElement(AuthProvider, null, React.createElement(Probe))); });
  return () => act(() => r.unmount());
}`;

// act() queues work through MessageChannels whose ports would keep the test
// process alive (see mobileNavigation.test.mjs).
const channels = [];
const NodeMessageChannel = globalThis.MessageChannel;
globalThis.MessageChannel = class extends NodeMessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
after(() => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
});
failFileAfter(JSDOM_FILE_TIMEOUT_MS, 'clientSession.test.mjs');
const track = createMountTracker();

for (const during of ['whoami', 'exchange', 'session']) {
  for (const check of ['re-verification', 'first check']) {
    test(`signing out during the ${during} request of a ${check} stays signed out (#216)`, async t => {
      const { window } = installBrowser(t, { sso: true });
      const m = await load(AUTH);
      const user = { userId: 1, username: 'u', avatar: '', tier: 'premium', isPremium: true };
      const calls = [];
      let gate = null;
      globalThis.fetch = async url => {
        const name = String(url).includes('/sso/whoami') ? 'whoami'
          : String(url).endsWith('/wf/exchange') ? 'exchange'
          : String(url).endsWith('/wf/clear') ? 'clear' : 'session';
        calls.push(name);
        if (gate && name === during) await gate.promise;
        if (name === 'whoami') return during === 'session' ? json(503, {}) : json(200, { logged_in: true, token: 'tok' });
        return json(200, { success: true, tier: 'premium', user });
      };

      if (check === 'first check') gate = deferred();
      const unmount = track(await m.mount(window.document.getElementById('root')));
      let pending;
      if (check === 're-verification') {
        assert.equal(m.seen.auth.isPremium, true);
        gate = deferred();
        await m.act(async () => { pending = m.seen.auth.refresh(); await settle(); });
      }
      assert.equal(calls.at(-1), during);
      await m.act(async () => { await m.seen.auth.signOut(); });
      await m.act(async () => { gate.resolve(); await pending; await settle(); });

      assert.equal(m.seen.auth.loggedIn, false);
      assert.equal(m.seen.auth.signedOut, true);
      assert.equal(m.seen.auth.status, 'ready');
      assert.equal(m.getClientTier(), 'anon');
      assert.equal(window.localStorage.getItem('wf_sso_auto_sign_in_suppressed'), '1');
      const afterSignOut = calls.slice(calls.indexOf('clear') + 1);
      assert.ok(!afterSignOut.includes('exchange'), 'no new forum session is requested');
      // An exchange answered after the sign-out re-created the server session.
      assert.equal(afterSignOut.includes('clear'), during === 'exchange');
      await unmount();
    });
  }
}
