import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { loadConfigFromFile } from 'vite';

// The service worker vite.config.ts writes to dist/sw.js, run against fake
// caches and fetch.
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

async function workerSource() {
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent');
  const plugin = config.plugins.flat().find(p => p?.name === 'generate-service-worker');
  let source;
  plugin.generateBundle.call({ emitFile: f => { source = f.source; } });
  return source;
}

const later = () => new Promise(resolve => setTimeout(resolve, 5));

function runWorker(source, network) {
  const stored = new Map();
  let puts = 0;
  const cache = {
    match: async request => { await later(); return stored.get(request.url)?.clone(); },
    put: async (request, response) => { const body = await response.text(); puts += 1; stored.set(request.url, new Response(body)); },
  };
  const listeners = {};
  const self = { addEventListener: (type, fn) => { listeners[type] = fn; }, location: { origin: 'https://x.test' }, skipWaiting() {}, clients: { claim() {} } };
  // Opening a cache takes longer than the page needs to start reading the body.
  vm.runInNewContext(source, { self, URL, caches: { open: async () => { await later(); return cache; }, match: r => cache.match(r) }, fetch: network, console });
  return {
    puts: () => puts,
    async get(url, mode = 'cors') {
      const pending = [];
      let answer;
      listeners.fetch({ request: { url, method: 'GET', mode }, respondWith: p => { answer = p; }, waitUntil: p => pending.push(p) });
      const text = await (await answer).text();
      await Promise.all(pending);
      await new Promise(resolve => setTimeout(resolve, 20));
      return text;
    },
  };
}

const basic = body => { const res = new Response(body); Object.defineProperty(res, 'type', { value: 'basic' }); return res; };

test('hashed assets are cached on first use, served offline, and not stored again on a hit', async () => {
  let online = true;
  const worker = runWorker(await workerSource(), async () => { if (!online) throw new TypeError('offline'); return basic('code'); });
  const url = 'https://x.test/assets/index-abc.js';
  assert.equal(await worker.get(url), 'code');
  assert.equal(worker.puts(), 1);
  online = false;
  assert.equal(await worker.get(url), 'code', 'served from the cache');
  assert.equal(worker.puts(), 1);
});
