import test from 'node:test';
import assert from 'node:assert/strict';
import { routePreloadTags } from '../scripts/routePreloads.mjs';

const FILES = {
  'Analyzer-AbCd_12-.js': 'import{a}from"./react-vendor-11111111.js";import"./PageLayout-22222222.js";const z=()=>import("./jszip-33333333.js");',
  'AnalyzerHelp-44444444.js': '',
  'PageLayout-22222222.js': "import { x } from './shared-55555555.js';",
  'shared-55555555.js': 'import{p}from"./PageLayout-22222222.js";',
  'react-vendor-11111111.js': '',
  'jszip-33333333.js': '',
};
const options = {
  chunkName: 'Analyzer',
  assets: Object.keys(FILES),
  readAsset: file => FILES[file],
  integrity: { 'Analyzer-AbCd_12-.js': 'sha384-abc' },
  html: '<link rel="modulepreload" href="/assets/react-vendor-11111111.js">',
};

test('a route preloads its chunk and static imports, not lazy ones or those already linked', () => {
  const tags = routePreloadTags(options);
  assert.deepEqual(tags.map(tag => /assets\/([^"]+)/.exec(tag)[1]), ['Analyzer-AbCd_12-.js', 'PageLayout-22222222.js', 'shared-55555555.js']);
  assert.match(tags[0], /integrity="sha384-abc" crossorigin="anonymous"/);
});

test('a page without its own chunk gets no guess', () => {
  assert.equal(routePreloadTags({ ...options, chunkName: 'Missing' }), null);
});
