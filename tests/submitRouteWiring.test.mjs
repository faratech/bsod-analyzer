// server.js wiring for the submit-side protections whose logic is unit-tested
// elsewhere (issue #355): nothing else fails if a route stops using them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { find, routeMiddleware, routes, text, topLevelInit } from './helpers/serverAst.mjs';

// #338: the per-instance submit cap refuses before the limiters spend a slot
// and before upload.single reads (up to 100 MB of) the body.
test('the upload route runs the cap gate after the session and before the limiters and the body parser (#338, #355)', () => {
  const chain = routeMiddleware('post', '/api/windbg/upload');
  assert.ok(chain, '/api/windbg/upload must be registered');
  const gateAt = chain.indexOf('windbgUploadCapGate');
  assert.ok(gateAt >= 0, `the upload route must run windbgUploadCapGate: ${chain}`);
  assert.equal(chain.lastIndexOf('windbgUploadCapGate'), gateAt, 'the gate runs once');
  const sessionAt = chain.indexOf('requireSession');
  assert.ok(sessionAt >= 0 && sessionAt < gateAt, `requireSession must run before the cap gate: ${chain}`);
  for (const later of ['windbgUploadLimiter', 'windbgUploadSessionLimiter', 'windbgUploadConcurrency', 'single']) {
    const at = chain.indexOf(later);
    assert.ok(at > gateAt, `${later} must run after the cap gate: ${chain}`);
  }

  const gate = topLevelInit('windbgUploadCapGate');
  assert.equal(gate?.callee?.name, 'createWinDbgUploadCapGate');
  const submitter = gate.arguments[0].properties.find(p => p.key.name === 'submitter');
  assert.equal(submitter && text(submitter.value), 'windbgUploadSubmitter', 'the gate counts the upload route\'s own submitter');
});

// #437: a browser polls every 2 s at first. Those requests have their own limit; counted against
// the general one as well, they would lock an address out of uploads, sessions and AI reports.
test('WinDBG polls and downloads count only against their own limit (#437)', () => {
  const skip = topLevelInit('apiLimiter').arguments[0].properties.find(p => p.key.name === 'skip').value;
  const skips = new Function(`return ${text(skip)}`)();
  for (const path of ['/api/windbg/status', '/api/windbg/download']) {
    assert.equal(skips({ path }), true, path);
    assert.equal(routeMiddleware('get', path)[0], 'windbgPollLimiter', `${path} must have its own limit`);
  }
  for (const path of ['/api/windbg/upload', '/api/windbg/status/', '/api/auth/session']) {
    assert.equal(skips({ path }), false, path);
  }
});

// #336: an unconfirmed outcome has no result; it must answer the 409 hold
// before anything reads submitted.result (that threw: a retryable 500).
test('/api/analyze answers an unconfirmed submit with the held 409 before reading the result (#336, #355)', () => {
  const route = routes('post').find(entry => entry.path === '/api/analyze');
  assert.ok(route, '/api/analyze must be registered');
  const handler = route.call.arguments.at(-1);
  const outcomeBranch = outcome => find(handler, node => node.type === 'IfStatement'
    && /^submitted\.outcome === '([a-z]+)'$/.test(text(node.test)) && text(node.test).endsWith(`'${outcome}'`))
    .map(({ node }) => node);

  const [unconfirmed, ...extra] = outcomeBranch('unconfirmed');
  assert.ok(unconfirmed, 'the handler must branch on submitted.outcome === \'unconfirmed\'');
  assert.equal(extra.length, 0);
  const [timeout] = outcomeBranch('timeout');
  assert.ok(timeout && unconfirmed.start < timeout.start, 'unconfirmed is handled before timeout');
  const resultReads = find(handler, node => node.type === 'MemberExpression' && text(node) === 'submitted.result').map(({ node }) => node.start);
  assert.ok(resultReads.length > 0);
  assert.ok(resultReads.every(at => at > unconfirmed.end), 'submitted.result is only read after the unconfirmed branch');

  const held = find(unconfirmed.consequent, node => node.type === 'VariableDeclarator'
    && node.init?.type === 'CallExpression' && node.init.callee.name === 'analyzeHeldSubmissionResponse')[0];
  assert.ok(held, 'the branch builds its answer with analyzeHeldSubmissionResponse');
  const name = held.node.id.name;
  const body = text(unconfirmed.consequent);
  assert.ok(body.includes(`res.set(${name}.headers)`), body);
  assert.ok(body.includes(`return res.status(${name}.status).json(${name}.body)`), body);
});

// #437: the browser's status route reads only status fields, so it polls
// without the result. The download route and the /api/analyze resolver (one
// GET for status and analysis) read the result from the same answer.
test('only the browser status route polls WinDBG with statusOnly (#437)', () => {
  const statusOnly = root => find(root, node => node.type === 'CallExpression' && node.callee.name === 'getWinDbgJob')
    .map(({ node }) => node.arguments[0].properties.some(p => p.key.name === 'statusOnly' && p.value.value === true));
  const handler = path => routes('get').find(entry => entry.path === path).call.arguments.at(-1);
  assert.deepEqual(statusOnly(handler('/api/windbg/status')), [true]);
  assert.deepEqual(statusOnly(handler('/api/windbg/download')), [false]);
  assert.deepEqual(statusOnly(topLevelInit('externalJobResolver')), [false]);
});

// #440: a job may outlast the deadline, so a resubmission of its dump must be
// handed the running job for as long as its uid answers polls.
test('the /api/analyze reuse entry lasts as long as the job uid (#440)', () => {
  const option = (init, name) => {
    const prop = topLevelInit(init)?.arguments[0].properties.find(p => p.key.name === name);
    return prop && text(prop.value);
  };
  const uidLifetime = option('externalJobCodec', 'maxAgeMs');
  assert.ok(uidLifetime);
  assert.equal(option('submitExternalDump', 'ttlMs'), uidLifetime);
});
