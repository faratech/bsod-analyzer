import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTurnstileReplayGuard, fingerprintToken } from '../server/turnstile.js';

test('first reservation wins, replays are rejected (issue #72)', () => {
  const guard = createTurnstileReplayGuard();

  const first = guard.reserve('token-a');
  assert.equal(first.reserved, true);

  const replay = guard.reserve('token-a');
  assert.equal(replay.duplicate, true);
  assert.ok(!replay.reserved);
});

test('concurrent reservations of the same token yield exactly one winner', async () => {
  const guard = createTurnstileReplayGuard();

  const results = await Promise.all([
    Promise.resolve().then(() => guard.reserve('token-b')),
    Promise.resolve().then(() => guard.reserve('token-b')),
    Promise.resolve().then(() => guard.reserve('token-b'))
  ]);
  assert.equal(results.filter(r => r.reserved).length, 1);
  assert.equal(results.filter(r => r.duplicate).length, 2);
});

test('release frees the reservation so a failed verification can retry', () => {
  const guard = createTurnstileReplayGuard();

  guard.reserve('token-d');
  guard.release('token-d');
  assert.equal(guard.reserve('token-d').reserved, true);
});

test('different tokens never collide and raw tokens are not retained', () => {
  // Reservations are keyed on the 32-hex fingerprint, never the raw token
  // (the guard's in-memory map must not hold live Turnstile tokens).
  for (const token of ['token-e', 'x'.repeat(4096)]) {
    assert.match(fingerprintToken(token), /^[0-9a-f]{32}$/);
    assert.notEqual(fingerprintToken(token), token);
  }
  assert.notEqual(fingerprintToken('token-e'), fingerprintToken('token-f'));

  const guard = createTurnstileReplayGuard();
  const tokens = ['token-e', 'token-f', 'x'.repeat(4096)];
  for (const token of tokens) assert.equal(guard.reserve(token).reserved, true);
  assert.equal(guard.size(), 3);

  // The guard itself must store exactly the fingerprints (issue #265): a
  // guard keyed on the raw token passed the checks above.
  const keys = guard.keys();
  assert.deepEqual([...keys].sort(), tokens.map(fingerprintToken).sort());
  for (const token of tokens) {
    assert.ok(!keys.includes(token), 'raw token must not be a key');
    assert.ok(keys.every(key => !key.includes(token)), 'no key may embed the raw token');
  }

  // release() and prune() address the same fingerprint keys.
  guard.release('token-e');
  assert.deepEqual([...guard.keys()].sort(), tokens.slice(1).map(fingerprintToken).sort());
  assert.equal(guard.reserve('token-e').reserved, true);
});

test('prune drops reservations older than the window', () => {
  const guard = createTurnstileReplayGuard();
  const now = Date.now();
  guard.reserve('token-old', now - 10 * 60 * 1000);
  guard.reserve('token-new', now);

  guard.prune(5 * 60 * 1000, now);
  assert.equal(guard.size(), 1);
  assert.equal(guard.reserve('token-old', now).reserved, true);
  assert.equal(guard.reserve('token-new', now).duplicate, true);
});

test('replay guard bounds in-memory size via maxEntries (#458)', () => {
  const guard = createTurnstileReplayGuard({ maxEntries: 4 });
  const now = Date.now();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(guard.reserve(`tok-${i}`, now + i).reserved, true);
  }
  assert.ok(guard.size() <= 4, `size ${guard.size()} should stay <= 4`);
});
