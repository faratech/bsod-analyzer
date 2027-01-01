import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { topLevelInit } from './helpers/serverAst.mjs';

// Browser-side WinDBG status polling (services/windbgService.ts), driven by a
// fake clock that moves Date.now together with the timers.
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

let pages = 0;
async function loadModule(relativePath) {
  const bundle = await rolldown({
    input: path.join(root, relativePath),
    plugins: [{
      name: 'resolve-ts-from-js-specifier',
      async resolveId(source, importer) {
        if (source.startsWith('.') && source.endsWith('.js') && importer) {
          const candidate = path.resolve(path.dirname(importer), source.slice(0, -3) + '.ts');
          try {
            await fs.access(candidate);
            return candidate;
          } catch {
            return null;
          }
        }
        return null;
      }
    }]
  });
  const { output } = await bundle.generate({ format: 'esm' });
  const encoded = Buffer.from(output[0].code, 'utf8').toString('base64');
  // A new URL is a new module instance: each test is its own page, without the
  // jobs an earlier test left unfinished.
  return import(`data:text/javascript;base64,${encoded}#${relativePath}-${++pages}`);
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function installClock(t) {
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const savedNow = Date.now;
  const savedPerfNow = globalThis.performance?.now;
  const startNow = 1_800_000_000_000;
  let now = startNow;
  let perfOffset = 0;
  let nextId = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
    return id;
  };
  globalThis.clearTimeout = id => { timers.delete(id); };
  Date.now = () => now;
  if (globalThis.performance) {
    globalThis.performance.now = () => (now - startNow) + perfOffset;
  }
  t.after(() => {
    Object.assign(globalThis, saved);
    Date.now = savedNow;
    if (globalThis.performance && savedPerfNow) globalThis.performance.now = savedPerfNow;
  });
  return {
    now: () => now,
    // The clock moves on while a request is answered.
    skip(ms) { now += ms; },
    // Simulate a wall-clock jump without changing monotonic performance.now().
    jumpWallClock(deltaMs) { now += deltaMs; perfOffset -= deltaMs; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!due || timer.at < due[1].at)) due = [id, timer];
        }
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
        for (let i = 0; i < 5; i++) await settle();
      }
      now = Math.max(now, end);
      await settle();
    }
  };
}

// Starts an analysis whose upload is accepted at once. `onStatus(elapsedMs, n)`
// answers status poll number n (1-based), `elapsedMs` after the first poll.
// run.again(bytes) analyzes another file, or the same one again, in the same page.
async function startPolling(t, onStatus, { signal } = {}) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    fetch: globalThis.fetch
  };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.window = new EventTarget();
  globalThis.window.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });

  const { analyzeWithWinDBG } = await loadModule('services/windbgService.ts');
  const clock = installClock(t);
  const run = { clock, polls: [], messages: [], uploads: 0, downloads: 0, result: null };
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {
      run.uploads++;
      this.status = 200;
      this.responseText = JSON.stringify({ success: true, data: { uid: 'x', status: 'pending', handle: 'h' } });
      queueMicrotask(() => this.onload());
    }
    abort() {}
  };
  let firstPollAt = null;
  globalThis.fetch = async url => {
    if (String(url).startsWith('/api/windbg/status')) {
      firstPollAt ??= clock.now();
      const elapsed = clock.now() - firstPollAt;
      run.polls.push(elapsed);
      return onStatus(elapsed, run.polls.length, clock);
    }
    run.downloads++;
    return status(200, { success: true, analysisText: 'BUGCHECK_CODE: d1' });
  };
  const dump = [0x4d, 0x44, 0x4d, 0x50];
  const start = async (bytes, runSignal) => {
    const pollsBefore = run.polls.length;
    run.result = null;
    analyzeWithWinDBG(new File([new Uint8Array(bytes)], 'crash.dmp'), (stage, message) => run.messages.push([stage, message]), undefined, runSignal)
      .then(result => { run.result = result; });
    // Hashing the file takes real time.
    for (let i = 0; i < 5000 && run.polls.length === pollsBefore; i++) await settle();
    for (let i = 0; i < 20; i++) await settle();
    assert.ok(run.polls.length > pollsBefore, 'polling started');
  };
  run.again = (bytes = dump) => start(bytes);
  await start(dump, signal);
  return run;
}

const status = (code, body) => new Response(JSON.stringify(body), { status: code });
const jobStatus = (state, extra = {}) => status(200, { success: true, data: { status: state, ...extra } });
const seconds = polls => polls.map(ms => ms / 1000);

test('status polls come every 2 s for the first 40 s, then every 10 s, and stop at 10 minutes (#437)', async t => {
  const run = await startPolling(t, () => jobStatus('processing'));
  await run.clock.advance(20 * 60_000);
  assert.ok(run.result, 'the run settled');
  assert.equal(run.result.success, false);
  assert.match(run.result.error, /timed out after 10 minutes/);

  const fast = Array.from({ length: 21 }, (_, i) => i * 2);
  const slow = Array.from({ length: 55 }, (_, i) => 50 + i * 10);
  assert.deepEqual(seconds(run.polls), [...fast, ...slow]);
  // Two analyses run at once in one browser; the site allows an address this
  // many polls and downloads (at most 3 tries each) per 15 minutes.
  const max = topLevelInit('windbgPollLimiter').arguments[0].properties.find(p => p.key.name === 'max').value;
  const limit = max.arguments[1].value;
  assert.ok(2 * (run.polls.length + 3) < limit, `${run.polls.length} polls per job, limit ${limit}`);
});

test('a job that finishes in seconds is downloaded at the next 2 s poll (#437)', async t => {
  const run = await startPolling(t, elapsed => jobStatus(elapsed >= 5_000 ? 'completed' : 'processing'));
  await run.clock.advance(9_000);
  assert.equal(run.result?.success, true, run.result?.error);
  assert.deepEqual(seconds(run.polls), [0, 2, 4, 6]);
});

test('the 10-minute ceiling is measured by the clock, not by the number of polls (#437)', async t => {
  // Every status answer takes 15 s, so 60 polls would take 25 minutes.
  const run = await startPolling(t, (_elapsed, _n, clock) => { clock.skip(15_000); return jobStatus('processing'); });
  await run.clock.advance(20 * 60_000);
  assert.match(run.result?.error || '', /timed out after 10 minutes/);
  assert.ok(run.polls.at(-1) <= 10 * 60_000, `last poll at ${run.polls.at(-1)} ms`);
});

test('the queued messages show the time that really passed (#437)', async t => {
  const run = await startPolling(t, (_elapsed, n) => jobStatus('pending', n > 2 ? { queue_position: 4 } : {}));
  await run.clock.advance(4_000);
  assert.deepEqual(run.messages.filter(([stage]) => stage === 'queued').map(([, message]) => message), [
    'Waiting for WinDBG server...',
    'Waiting for WinDBG server... (0s)',
    'Waiting for WinDBG server... (2s)',
    'Queued for analysis (position 4) — 4s elapsed'
  ]);
});

test('a failed poll still waits 10 s, so a 30 s outage is survived in the fast phase too (#437)', async t => {
  const run = await startPolling(t, elapsed => {
    if (elapsed < 10_000) return status(503, { success: false });
    if (elapsed < 20_000) throw new TypeError('Failed to fetch');
    if (elapsed < 30_000) return status(429, { success: false });
    return jobStatus('completed');
  });
  await run.clock.advance(40_000);
  assert.equal(run.result?.success, true, run.result?.error);
  assert.deepEqual(seconds(run.polls), [0, 10, 20, 30]);
});

test('cancelling between two polls stops the run at once (#437)', async t => {
  const controller = new AbortController();
  const run = await startPolling(t, () => jobStatus('processing'), { signal: controller.signal });
  await run.clock.advance(3_000);
  const before = run.polls.length;
  controller.abort();
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(run.result?.errorCode, 'ABORTED');
  await run.clock.advance(60_000);
  assert.equal(run.polls.length, before);
});

// --- A retry in the same page while the first job still runs upstream ---

test('a retry after a cancel polls the job that is already running instead of uploading again', async t => {
  const controller = new AbortController();
  let state = 'processing';
  const run = await startPolling(t, () => jobStatus(state), { signal: controller.signal });
  await run.clock.advance(4_000);
  controller.abort();
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(run.result?.errorCode, 'ABORTED');

  run.messages.length = 0;
  await run.again();
  assert.equal(run.uploads, 1);
  assert.ok(!run.messages.some(([stage]) => stage === 'uploading'), 'no upload is announced');
  state = 'completed';
  await run.clock.advance(2_000);
  assert.equal(run.result?.success, true, run.result?.error);
  assert.equal(run.result.analysisText, 'BUGCHECK_CODE: d1');
  assert.equal(run.uploads, 1);
});

test('a retry after the 10-minute ceiling, or after an outage, polls the same job', async t => {
  let answer = () => jobStatus('pending');
  const run = await startPolling(t, () => answer());
  await run.clock.advance(11 * 60_000);
  assert.match(run.result?.error || '', /timed out after 10 minutes/);

  answer = () => status(503, { success: false });
  await run.again();
  await run.clock.advance(60_000);
  assert.match(run.result?.error || '', /HTTP 503/);

  answer = () => jobStatus('completed');
  await run.again();
  await run.clock.advance(0);
  assert.equal(run.result?.success, true, run.result?.error);
  assert.equal(run.uploads, 1);
});

test('a job that failed is not resumed, whether this page saw it fail or not', async t => {
  let answer = () => jobStatus('failed');
  const run = await startPolling(t, () => answer());
  assert.equal(run.result?.success, false);
  answer = () => jobStatus('processing');
  await run.again();
  assert.equal(run.uploads, 2, 'seen to fail: uploaded again');

  await run.clock.advance(11 * 60_000);
  let polls = 0;
  answer = () => jobStatus(polls++ === 0 ? 'failed' : 'processing');
  await run.again();
  for (let i = 0; i < 50; i++) await settle();
  assert.equal(run.uploads, 3, 'failed while nobody was watching: uploaded again');
  assert.equal(run.result, null, 'the run goes on with the new job');
});

test('a job the server no longer gives this session is uploaded again in the same run', async t => {
  let refuse = false;
  const run = await startPolling(t, () => {
    if (!refuse) return jobStatus('processing');
    refuse = false;
    return status(403, { success: false, code: 'WINDBG_FORBIDDEN' });
  });
  await run.clock.advance(11 * 60_000);
  refuse = true;
  await run.again();
  for (let i = 0; i < 50; i++) await settle();
  assert.equal(run.uploads, 2);
  assert.equal(run.result, null, 'the run goes on with the new job');
});

test('a finished job and another file are uploaded as before', async t => {
  let state = 'completed';
  const run = await startPolling(t, () => jobStatus(state));
  assert.equal(run.result?.success, true, run.result?.error);
  state = 'processing';
  await run.again();
  assert.equal(run.uploads, 2, 'the finished job is not reused');
  await run.again([0x4d, 0x44, 0x4d, 0x50, 1]);
  assert.equal(run.uploads, 3, 'another dump has its own job');
});

test('a backward wall-clock jump does not distort monotonic poll timeout (#463)', async t => {
  let jumped = false;
  const run = await startPolling(t, (elapsed, _n, clock) => {
    if (!jumped && elapsed >= 10_000) {
      jumped = true;
      clock.jumpWallClock(-30 * 60_000);
    }
    return jobStatus('processing');
  });
  await run.clock.advance(11 * 60_000);
  assert.ok(jumped);
  assert.match(run.result?.error || '', /timed out after 10 minutes/);
});

test('transient 5xx download failure keeps unfinished job so retry skips re-upload; 404 drops it (#464)', async t => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    fetch: globalThis.fetch
  };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.window = new EventTarget();
  globalThis.window.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });

  const { analyzeWithWinDBG } = await loadModule('services/windbgService.ts');
  const clock = installClock(t);
  let uploads = 0;
  let statusCalls = 0;
  let downloadMode = '503';
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {
      uploads++;
      this.status = 200;
      this.responseText = JSON.stringify({ success: true, data: { uid: `uid-${uploads}`, status: 'pending', handle: 'h' } });
      queueMicrotask(() => this.onload());
    }
    abort() {}
  };
  globalThis.fetch = async url => {
    if (String(url).startsWith('/api/windbg/status')) {
      statusCalls++;
      return jobStatus('completed');
    }
    if (downloadMode === '503') return status(503, { success: false, error: 'busy' });
    if (downloadMode === '404') return status(404, { success: false, error: 'gone' });
    return status(200, { success: true, analysisText: 'BUGCHECK_CODE: d1' });
  };

  const waitForResult = async (promise, expectActivity) => {
    let done = false;
    let value;
    promise.then(v => { done = true; value = v; });
    // Let async SHA-256 hashing finish in real time before advancing the fake clock.
    for (let i = 0; i < 5000 && !done && !expectActivity(); i += 1) {
      await settle();
    }
    for (let i = 0; i < 500 && !done; i += 1) {
      await settle();
      await clock.advance(2_000);
    }
    assert.ok(done, 'analysis settled');
    return value;
  };

  const file = new File([new Uint8Array([0x4d, 0x44, 0x4d, 0x50, 9])], 'crash.dmp');
  const first = await waitForResult(analyzeWithWinDBG(file), () => uploads >= 1);
  assert.equal(first.success, false);
  assert.equal(uploads, 1);

  // Retry after 503 download failure: resumes the completed job directly without re-uploading or double-polling!
  const beforeStatus = statusCalls;
  downloadMode = 'ok';
  const second = await waitForResult(analyzeWithWinDBG(file), () => statusCalls > beforeStatus);
  assert.equal(second.success, true, second.error);
  assert.equal(uploads, 1, 'no re-upload after 5xx download failure');
  assert.equal(statusCalls - beforeStatus, 1, 'findUnfinishedJob status reused without double-polling');

  // Now verify 404 on download drops the unfinished job so a retry re-uploads.
  const file2 = new File([new Uint8Array([0x4d, 0x44, 0x4d, 0x50, 10])], 'crash2.dmp');
  downloadMode = '404';
  const third = await waitForResult(analyzeWithWinDBG(file2), () => uploads >= 2);
  assert.equal(third.success, false);
  assert.equal(uploads, 2);

  downloadMode = 'ok';
  const fourth = await waitForResult(analyzeWithWinDBG(file2), () => uploads >= 3);
  assert.equal(fourth.success, true);
  assert.equal(uploads, 3, '404 download failure dropped unfinished job so retry re-uploaded');
});

test('per-request status timeout retries instead of aborting the whole analysis (#462)', async t => {
  const savedTimeout = AbortSignal.timeout;
  let calls = 0;
  AbortSignal.timeout = () => {
    const c = new AbortController();
    if (calls === 0) queueMicrotask(() => c.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    return c.signal;
  };
  t.after(() => { AbortSignal.timeout = savedTimeout; });

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    fetch: globalThis.fetch
  };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.window = new EventTarget();
  globalThis.window.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });

  const { analyzeWithWinDBG } = await loadModule('services/windbgService.ts');
  const clock = installClock(t);
  let sentUpload = false;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {
      sentUpload = true;
      this.status = 200;
      this.responseText = JSON.stringify({ success: true, data: { uid: 'uid-timeout', status: 'pending', handle: 'h' } });
      queueMicrotask(() => this.onload());
    }
    abort() {}
  };
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('/api/windbg/status')) {
      calls++;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
            return;
          }
          init?.signal?.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return jobStatus('completed');
    }
    return status(200, { success: true, analysisText: 'BUGCHECK_CODE: d1' });
  };

  const file = new File([new Uint8Array([0x4d, 0x44, 0x4d, 0x50, 11])], 'timeout.dmp');
  let res = null;
  analyzeWithWinDBG(file).then(v => { res = v; });
  for (let i = 0; i < 5000 && !res && !sentUpload; i += 1) {
    await settle();
  }
  for (let i = 0; i < 500 && !res; i += 1) {
    await settle();
    await clock.advance(2_000);
  }
  assert.ok(res, 'analysis settled');
  assert.equal(res.success, true, res.error);
  assert.equal(calls, 2, 'timed-out status request retried instead of aborting');
});
