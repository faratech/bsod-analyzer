import test, { after } from 'node:test';
import { createMountTracker, failFileAfter, JSDOM_FILE_TIMEOUT_MS } from './helpers/jsdomCleanup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { JSDOM } from 'jsdom';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const file = (...parts) => JSON.stringify(path.join(root, ...parts));


const HARNESS = `
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import LazyBsodAiChat from ${file('components', 'LazyBsodAiChat.tsx')};
export async function mount(container, props) {
  const r = createRoot(container);
  await act(async () => { r.render(React.createElement(LazyBsodAiChat, props)); });
  return () => act(() => r.unmount());
}
export { act };
`;
const STUBS = {
  './BsodAiChat': `
    import React from 'react';
    export default ({ files }) => React.createElement('section', { id: 'bsod-ai-chat' }, 'CHAT ' + files.length);`,
  '../utils/chunkReload': `
    export const optionalImport = load => (globalThis.__offline ? Promise.reject(new Error('404')) : load());`,
};

const bundle = await rolldown({
  input: 'harness',
  platform: 'browser',
  logLevel: 'silent',
  transform: { define: { 'process.env.NODE_ENV': '"development"' } },
  plugins: [{
    name: 'harness',
    resolveId: id => (id === 'harness' ? id : Object.hasOwn(STUBS, id) ? `\0stub:${id}` : null),
    load: id => (id === 'harness' ? HARNESS : id.startsWith('\0stub:') ? STUBS[id.slice(6)] : null),
  }],
});

// act() queues work through MessageChannels whose ports would keep the process alive.
const channels = [];
const NodeMessageChannel = globalThis.MessageChannel;
globalThis.MessageChannel = class extends NodeMessageChannel {
  constructor() { super(); channels.push(this); }
};
after(() => { for (const { port1, port2 } of channels) { port1.close(); port2.close(); } });

const dom = new JSDOM('<!DOCTYPE html><div id="root"></div>', { url: 'https://bsod.windowsforum.com/analyzer' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true, writable: true });
}
let scrolls = 0;
dom.window.matchMedia = () => ({ matches: true });
dom.window.HTMLElement.prototype.scrollIntoView = () => { scrolls += 1; };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
const harness = await import(`data:text/javascript;base64,${Buffer.from(output[0].code, 'utf8').toString('base64')}`);
failFileAfter(JSDOM_FILE_TIMEOUT_MS, 'lazyBsodAiChat.test.mjs');
const track = createMountTracker();

test('the analyzer page does not import the chat itself', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'pages', 'Analyzer.tsx'), 'utf8'), /components\/BsodAiChat'/);
});

test('a chat that cannot be loaded says so, can be retried and can be closed', async () => {
  const container = document.getElementById('root');
  let closed = 0;
  globalThis.__offline = true;
  const unmount = track(await harness.mount(container, { files: [{}, {}], onClose: () => { closed += 1; } }));
  assert.match(container.textContent, /could not be loaded. Your reports are still here/);
  const button = name => [...container.querySelectorAll('button')].find(b => b.textContent === name);
  await harness.act(async () => { button('Close').click(); });
  assert.equal(closed, 1);

  globalThis.__offline = false;
  await harness.act(async () => { button('Try again').click(); });
  assert.equal(container.textContent, 'CHAT 2');
  assert.equal(scrolls, 1, 'the loaded chat is brought into view');
  await unmount();
});
