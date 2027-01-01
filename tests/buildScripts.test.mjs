import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROUTES } from '../scripts/prerenderRoutes.mjs';
import { computeInlineScriptSources } from '../server/securityHeaders.js';

// The build scripts find dist/ next to their own folder, so each test runs a
// copy of them inside a throwaway project.
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsod-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'server'));
  fs.copyFileSync(path.join(root, 'server', 'securityHeaders.js'), path.join(dir, 'server', 'securityHeaders.js'));
  fs.symlinkSync(fs.realpathSync(path.join(root, 'node_modules')), path.join(dir, 'node_modules'));
  for (const [name, content] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return {
    run: script => {
      const result = spawnSync(process.execPath, [path.join(dir, 'scripts', script)], { encoding: 'utf8', timeout: 60_000 });
      return { status: result.status, output: result.stdout + result.stderr };
    },
    read: name => fs.readFileSync(path.join(dir, name), 'utf8'),
    remove: name => fs.rmSync(path.join(dir, name)),
  };
}

const sri = content => `sha384-${createHash('sha384').update(content).digest('base64')}`;

const INDEX = [
  '<html><head><script>theme()</script>',
  '<script type="module" crossorigin src="/assets/index-aaaaaaaa.js"></script>',
  '<link rel="modulepreload" crossorigin href="/assets/vendor-bbbbbbbb.js">',
  '<link rel="stylesheet" crossorigin href="/assets/index-cccccccc.css">',
  '<link rel="preload" as="image" href="/assets/hero.webp">',
  '</head><body><div id="root"></div></body></html>',
].join('\n');
const ASSETS = {
  'dist/assets/index-aaaaaaaa.js': 'import("./Lazy-dddddddd.js")',
  'dist/assets/vendor-bbbbbbbb.js': 'vendor()',
  'dist/assets/index-cccccccc.css': 'a{}',
  'dist/assets/hero.webp': 'image',
  'dist/assets/Lazy-dddddddd.js': 'lazy()',
  'dist/assets/nested/Deep-eeeeeeee.js': 'deep()',
};

test('generate-sri fails the build when dist/index.html or dist/assets is missing (issue #180)', t => {
  const noHtml = project(t, ASSETS).run('generate-sri.js');
  assert.notEqual(noHtml.status, 0);
  assert.match(noHtml.output, /index\.html not found/);
  const noAssets = project(t, { 'dist/index.html': INDEX }).run('generate-sri.js');
  assert.notEqual(noAssets.status, 0);
  assert.match(noAssets.output, /dist\/assets not found/);
});

test('generate-sri fails when the page references a script or stylesheet it has no hash for (issue #181)', t => {
  for (const missing of ['index-aaaaaaaa.js', 'vendor-bbbbbbbb.js', 'index-cccccccc.css']) {
    const build = project(t, { 'dist/index.html': INDEX, ...ASSETS });
    build.remove(`dist/assets/${missing}`);
    const { status, output } = build.run('generate-sri.js');
    assert.notEqual(status, 0, missing);
    assert.ok(output.includes(`/assets/${missing}`), output);
  }
});

test('an import map gives lazy chunks integrity, ahead of every module, and is in the CSP hashes (issue #181)', t => {
  const build = project(t, { 'dist/index.html': INDEX, ...ASSETS });
  assert.equal(build.run('generate-sri.js').status, 0);
  const html = build.read('dist/index.html');
  const [tag, text] = /<script type="importmap">([^<]*)<\/script>/.exec(html);
  assert.deepEqual(JSON.parse(text), {
    integrity: Object.fromEntries(Object.entries(ASSETS)
      .filter(([name]) => name.endsWith('.js'))
      .map(([name, content]) => [name.replace(/^dist/, ''), sri(content)])),
  });
  assert.ok(html.indexOf(tag) < html.indexOf('type="module"'));
  assert.ok(html.indexOf(tag) < html.indexOf('rel="modulepreload"'));

  const sha256 = content => createHash('sha256').update(content).digest('base64');
  const sources = computeInlineScriptSources(html, { sha256 });
  assert.ok(sources.includes(`'sha256-${sha256(text)}'`));
  assert.deepEqual(JSON.parse(build.read('dist/inline-script-hashes.json')), sources);

  // A second run replaces the map instead of adding another.
  assert.equal(build.run('generate-sri.js').status, 0);
  assert.equal(build.read('dist/index.html'), html);
});

// Stand-in for the SSR bundle: every route renders every marker, except where
// a test breaks one.
const ssrEntry = (about = '') => `
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { ROUTES } from '../scripts/prerenderRoutes.mjs';
const page = () => createElement('main', null, ['Decode Your Windows Crash Screen', ...ROUTES.map(r => r.marker)].join(' '));
export const clientApp = page;
export const render = () => renderToString(page());
export const renderAsync = async route => {
  if (route === '/about') { ${about} }
  const url = 'https://bsod.windowsforum.com' + route;
  return '<title>t</title><meta name="description" content="d"/><link rel="canonical" href="' + url + '"/>' + render();
};
`;

test('prerender fails the build when a listed route throws or renders without its content (issue #184)', t => {
  const files = { 'dist/index.html': INDEX, ...ASSETS };
  const good = project(t, { ...files, 'dist-ssr/entry-server.js': ssrEntry() });
  const ok = good.run('prerender.mjs');
  assert.equal(ok.status, 0, ok.output);
  assert.match(good.read('dist/prerendered/about.html'), /Our Mission/);

  for (const broken of ["throw new Error('boom');", "return '<div>Loading</div>';"]) {
    const { status, output } = project(t, { ...files, 'dist-ssr/entry-server.js': ssrEntry(broken) }).run('prerender.mjs');
    assert.notEqual(status, 0, broken);
    assert.match(output, /\/about/);
  }
});

test('prerendered pages carry their title, description and canonical once, in the head', t => {
  const index = INDEX.replace('<head>', '<head><title>Template</title><meta name="theme-color" content="#0a0a0a" />');
  const entry = ssrEntry().replace("return '<title>t</title>",
    "return '<link rel=\"preload\" as=\"image\" href=\"/logo.webp\"/><title>t</title><meta name=\"theme-color\" content=\"#0a0a0a\"/>");
  const dir = project(t, { 'dist/index.html': index, ...ASSETS, 'dist-ssr/entry-server.js': entry });
  const { status, output } = dir.run('prerender.mjs');
  assert.equal(status, 0, output);
  for (const { file } of ROUTES) {
    const html = dir.read(`dist/prerendered/${file}`);
    const [head, body] = html.split('</head>');
    for (const tag of [/<title\b/g, /<meta [^>]*name="description"/g, /<link [^>]*rel="canonical"/g, /<meta [^>]*name="theme-color"/g]) {
      assert.equal((head.match(tag) || []).length, 1, `${file}: ${tag} once in the head`);
      assert.doesNotMatch(body, tag, `${file}: no ${tag} in the body`);
    }
    assert.match(head, /<title data-prerendered>t<\/title>/, `${file}: marked for utils/prerenderedHead.ts`);
    assert.match(body, /<div id="root"><link rel="preload" as="image"/, `${file}: the rest of the markup is untouched`);
  }
});

test('verify-hydration fails when a listed route was not prerendered (issue #184)', t => {
  const main = `<main>Decode Your Windows Crash Screen ${ROUTES.map(route => route.marker).join(' ')}</main>`;
  const dir = project(t, {
    'dist-ssr/entry-server.js': ssrEntry(),
    ...Object.fromEntries(ROUTES.map(route => [`dist/prerendered/${route.file}`, `<div id="root">${main}</div>`])),
  });
  const complete = dir.run('verify-hydration.mjs');
  assert.equal(complete.status, 0, complete.output);
  dir.remove('dist/prerendered/stats.html');
  const { status, output } = dir.run('verify-hydration.mjs');
  assert.notEqual(status, 0);
  assert.match(output, /\/stats has no/);
});

test('the stale CSP hash tool and its output are gone (issue #187)', () => {
  for (const name of ['hash-inline-scripts.js', 'inline-script-hashes.json']) {
    assert.equal(fs.existsSync(path.join(root, name)), false, name);
  }
});
