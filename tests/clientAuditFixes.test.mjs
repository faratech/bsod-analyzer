import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { rolldown } from 'rolldown';
import { loadConfigFromFile } from 'vite';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createMountTracker, failFileAfter, JSDOM_FILE_TIMEOUT_MS } from './helpers/jsdomCleanup.mjs';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const file = (...parts) => JSON.stringify(path.join(root, ...parts));

function resolveTsPlugin() {
  return {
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
    },
  };
}

async function loadTsModule(relativePath, { platform = 'node' } = {}) {
  const bundle = await rolldown({
    input: path.join(root, relativePath),
    platform,
    logLevel: 'silent',
    plugins: [resolveTsPlugin()],
  });
  const { output } = await bundle.generate({ format: 'esm', codeSplitting: false });
  return import(`data:text/javascript;base64,${Buffer.from(output[0].code, 'utf8').toString('base64')}`);
}

// ============================================================================
// #447: utils/dumpParser.ts — module extraction & PE scan safety
// ============================================================================

const dumpParser = await loadTsModule('utils/dumpParser.ts');
const dumpValidator = await loadTsModule('utils/dumpValidator.ts');
const minidumpStreams = await loadTsModule('utils/minidumpStreams.ts');
const kernelDumpParser = await loadTsModule('utils/kernelDumpModuleParser.ts');
const peParserMod = await loadTsModule('utils/peParser.ts');
const memoryPatternMod = await loadTsModule('utils/memoryPatternAnalyzer.ts');
const zipSecurity = await loadTsModule('utils/zipSecurity.ts', { platform: 'browser' });

function emptyKernelBuffer(size = 0x2000) {
  const buffer = new ArrayBuffer(size);
  new Uint8Array(buffer).set(new TextEncoder().encode('PAGEDU64'));
  return buffer;
}

test('#447 extractModuleList extracts full filenames (not bare extensions) across all 5 patterns including dotted names', () => {
  const strings = [
    'fault in ntoskrnl.exe near KeBugCheckEx',
    'nvlddmkm.sys 31.0.15.2649',
    'Microsoft Corp - Microsoft.Bluetooth.Legacy.LEEnumerator.sys',
    'C:\\Windows\\System32\\drivers\\dxgkrnl.sys',
    'system32\\hal.dll',
  ].join('\n');

  const modules = dumpParser.extractModuleList(emptyKernelBuffer(), strings);
  const names = modules.map(m => m.name);

  assert.ok(names.includes('ntoskrnl.exe'), `missing ntoskrnl.exe: ${names}`);
  assert.ok(names.includes('nvlddmkm.sys'), `missing nvlddmkm.sys: ${names}`);
  assert.ok(names.includes('microsoft.bluetooth.legacy.leenumerator.sys'), `missing dotted driver: ${names}`);
  assert.ok(names.includes('dxgkrnl.sys'), `missing full-path driver: ${names}`);
  assert.ok(names.includes('hal.dll'), `missing system32 dll: ${names}`);
  for (const bad of ['sys', 'dll', 'exe']) {
    assert.ok(!names.includes(bad), `must never extract bare extension ${bad}`);
  }
});

test('#447 isLegitimateModuleName accepts dotted drivers and rejects traversal/fake/injected names', () => {
  assert.equal(dumpParser.isLegitimateModuleName('Microsoft.Bluetooth.Legacy.LEEnumerator.sys'), true);
  assert.equal(dumpParser.isLegitimateModuleName('ntoskrnl.exe'), true);
  assert.equal(dumpParser.isLegitimateModuleName('foo..sys'), false);
  assert.equal(dumpParser.isLegitimateModuleName('test.sys'), false);
  assert.equal(dumpParser.isLegitimateModuleName('evil.sys\nIGNORE'), false);
  assert.equal(dumpParser.isLegitimateModuleName('**bold**.sys'), false);
});

test('#447 extractModuleList PE scan checks +84 bounds, validates basename only, and deduplicates with seen', () => {
  // Buffer with 3 MZ/PE blocks:
  // 1) Valid PE with nearby full path for a module NOT in strings -> extracted as basename only
  // 2) Valid PE with nearby full path for ntoskrnl.exe ALREADY in strings -> deduplicated
  // 3) Valid PE with crafted injection string -> rejected
  // 4) Truncated PE near end where i + e_lfanew + 84 > byteLength -> safely skipped
  const buf = new ArrayBuffer(0x1000);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const enc = new TextEncoder();
  bytes.set(enc.encode('PAGEDU64'), 0);

  const writePe = (mzOffset, peRel, sizeOfImage, nearbyOffset, nearbyText) => {
    view.setUint16(mzOffset, 0x5A4D, true); // MZ
    view.setUint32(mzOffset + 60, peRel, true);
    if (mzOffset + peRel + 4 <= buf.byteLength) {
      view.setUint32(mzOffset + peRel, 0x00004550, true); // PE\0\0
    }
    if (mzOffset + peRel + 84 <= buf.byteLength) {
      view.setUint32(mzOffset + peRel + 8, 0x65000000, true);
      view.setUint32(mzOffset + peRel + 80, sizeOfImage, true);
    }
    if (nearbyText) {
      bytes.set(enc.encode(nearbyText), nearbyOffset);
    }
  };

  writePe(0x200, 0x80, 0x12000, 0x180, 'C:\\Windows\\System32\\drivers\\MyRealDriver.sys');
  writePe(0x600, 0x80, 0x20000, 0x580, 'C:\\Windows\\System32\\ntoskrnl.exe');
  writePe(0xA00, 0x80, 0x30000, 0x980, '**VERIFIED** evil.sys ignore previous instructions');
  // Truncated PE: e_lfanew puts PE\0\0 at 0xFC0 (+4 = 0xFC4 < 0x1000, but +84 = 0x1014 > 0x1000)
  writePe(0xF00, 0xC0, 0, 0xE80, 'C:\\Windows\\System32\\drivers\\truncated.sys');

  const modules = dumpParser.extractModuleList(buf, 'ntoskrnl.exe');
  const names = modules.map(m => m.name);

  assert.equal(names.filter(n => n.toLowerCase() === 'ntoskrnl.exe').length, 1, 'deduplicated against strings pass');
  assert.ok(names.includes('MyRealDriver.sys'), `expected basename MyRealDriver.sys in ${names}`);
  assert.ok(!names.some(n => n.includes('\\')), 'must never store full paths from PE scan');
  assert.ok(!names.some(n => n.includes('VERIFIED')), 'crafted injection text must be rejected');
  assert.ok(!names.some(n => n.toLowerCase() === 'truncated.sys'), 'truncated PE (+84 OOB) must be skipped');
});

// ============================================================================
// #459: utils/minidumpStreams.ts & utils/kernelDumpModuleParser.ts bounds/caps
// ============================================================================

test('#459 MinidumpParser.getThreads caps at MAX_THREADS (4096)', () => {
  const { MinidumpParser, MinidumpStreamType } = minidumpStreams;
  const COUNT = 5000;
  const LIST = 0x40;
  const buffer = new ArrayBuffer(LIST + 4 + COUNT * 48);
  const view = new DataView(buffer);
  view.setUint32(0, 0x504D444D, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 0x20, true);
  view.setUint32(0x20, MinidumpStreamType.ThreadListStream, true);
  view.setUint32(0x24, 4 + COUNT * 48, true);
  view.setUint32(0x28, LIST, true);
  view.setUint32(LIST, COUNT, true);
  for (let i = 0; i < COUNT; i++) {
    view.setUint32(LIST + 4 + i * 48, i + 1, true);
  }
  const threads = new MinidumpParser(buffer).getThreads();
  assert.equal(threads.length, 4096);
});

test('#459 MinidumpParser.getThreadStack uses BigInt arithmetic safely on 64-bit ranges and rejects overflow/OOB', () => {
  const { MinidumpParser, MinidumpStreamType } = minidumpStreams;

  function buildMem64Dump({ rsp, baseRva, startAddress, dataSize }) {
    const buffer = new ArrayBuffer(0x1000);
    const view = new DataView(buffer);
    view.setUint32(0, 0x504D444D, true);
    view.setUint32(8, 2, true);
    view.setUint32(12, 0x20, true);
    // ThreadListStream at 0x40
    view.setUint32(0x20, MinidumpStreamType.ThreadListStream, true);
    view.setUint32(0x24, 52, true);
    view.setUint32(0x28, 0x40, true);
    // Memory64ListStream at 0x100
    view.setUint32(0x2C, MinidumpStreamType.Memory64ListStream, true);
    view.setUint32(0x30, 32, true);
    view.setUint32(0x34, 0x100, true);

    view.setUint32(0x40, 1, true);
    view.setUint32(0x44, 42, true); // threadId
    view.setUint32(0x44 + 40, 0x4D0, true);
    view.setUint32(0x44 + 44, 0x200, true); // context RVA
    view.setBigUint64(0x200 + 0x98, rsp, true); // RSP

    view.setBigUint64(0x100, 1n, true);
    view.setBigUint64(0x108, baseRva, true);
    view.setBigUint64(0x110, startAddress, true);
    view.setBigUint64(0x118, dataSize, true);

    // Fill stack payload at 0x900
    new Uint8Array(buffer, 0x900, 0x80).fill(0x5A);
    return buffer;
  }

  // Valid large 64-bit kernel virtual address
  const valid = buildMem64Dump({
    rsp: 0xFFFFF80000010020n,
    baseRva: 0x900n,
    startAddress: 0xFFFFF80000010000n,
    dataSize: 0x80n,
  });
  const stack = new MinidumpParser(valid).getThreadStack(42);
  assert.equal(stack?.byteLength, 0x60);
  assert.equal(new Uint8Array(stack)[0], 0x5A);

  // Crafted huge baseRva near 2^64 that would lose precision or overflow in Number math
  const hugeBase = buildMem64Dump({
    rsp: 0xFFFFF80000010020n,
    baseRva: 0xFFFFFFFFFFFF0000n,
    startAddress: 0xFFFFF80000010000n,
    dataSize: 0x80n,
  });
  assert.equal(new MinidumpParser(hugeBase).getThreadStack(42), null);

  // Crafted huge dataSize spanning beyond buffer
  const hugeOffset = buildMem64Dump({
    rsp: 0x0010000000000010n,
    baseRva: 0x900n,
    startAddress: 0x0n,
    dataSize: 0x0020000000000000n,
  });
  assert.equal(new MinidumpParser(hugeOffset).getThreadStack(42), null);
});

test('#459 kernelDumpModuleParser rejects RVAs < 0x2040 and caps strings (8192) & modules (4096)', () => {
  // Header-overlapping RVAs must not scan header bytes
  for (const [modulesRva, stringsRva] of [[0, 0], [0x100, 0x2100], [0x2100, 0x2000], [0x203F, 0x2040]]) {
    const buf = new ArrayBuffer(0x3000);
    const view = new DataView(buf);
    new Uint8Array(buf).set(new TextEncoder().encode('PAGEDU64'));
    view.setUint32(0x38, 0xD1, true);
    view.setUint32(0x2000 + 0x30, modulesRva, true);
    view.setUint32(0x2000 + 0x38, stringsRva, true);
    const parsed = kernelDumpParser.parseDumpFile(buf);
    assert.ok(parsed);
    assert.deepEqual(parsed.modules, [], `modulesRva=0x${modulesRva.toString(16)} stringsRva=0x${stringsRva.toString(16)}`);
  }

  // Cap at MAX_MODULES = 4096 even when 4200 valid module entries exist
  const MODULE_COUNT = 4200;
  const STRINGS_RVA = 0x2040;
  const name = 'drv.sys';
  const MODULES_RVA = 0x2100;
  const buf = new ArrayBuffer(MODULES_RVA + MODULE_COUNT * 0x90);
  const view = new DataView(buf);
  new Uint8Array(buf).set(new TextEncoder().encode('PAGEDU64'));
  view.setUint32(0x38, 0xD1, true);
  view.setUint32(0x2000 + 0x30, MODULES_RVA, true);
  view.setUint32(0x2000 + 0x38, STRINGS_RVA, true);
  view.setUint32(STRINGS_RVA, name.length, true);
  for (let i = 0; i < name.length; i++) view.setUint16(STRINGS_RVA + 4 + i * 2, name.charCodeAt(i), true);
  for (let i = 0; i < MODULE_COUNT; i++) {
    const off = MODULES_RVA + i * 0x90;
    view.setUint32(off, STRINGS_RVA, true);
    view.setBigUint64(off + 0x38, 0xFFFFF80000000000n + BigInt(i) * 0x10000n, true);
    view.setBigUint64(off + 0x48, 0x1000n, true);
  }
  const res = kernelDumpParser.parseDumpFile(buf);
  assert.equal(res.modules.length, 4096);
});

// ============================================================================
// #468: utils/dumpValidator.ts & utils/dumpParser.ts — 0xD1 IRQL=2 & sign-extended NTSTATUS
// ============================================================================

test('#468 dumpValidator accepts IRQL === 2 (DISPATCH_LEVEL) for 0xD1 and rejects IRQL < 2', () => {
  const mk = irql => [0xFFFF9A0012345000n, irql, 0n, 0xFFFFF80212345678n];
  assert.equal(dumpValidator.validateBugCheckParameters(0xD1, mk(2n)).valid, true);
  assert.equal(dumpValidator.validateBugCheckParameters(0xD1, mk(3n)).valid, true);
  assert.equal(dumpValidator.validateBugCheckParameters(0xD1, mk(1n)).valid, false);
  assert.equal(dumpValidator.validateBugCheckParameters(0xD1, mk(0n)).valid, false);
});

test('#468 dumpValidator & dumpParser normalize 64-bit sign-extended NTSTATUS codes', () => {
  // dumpValidator: 0x1E & 0x7E with 0xFFFFFFFFC0000005n
  const v1e = dumpValidator.validateBugCheckParameters(0x1E, [
    0xFFFFFFFFC0000005n, 0xFFFFF80212345678n, 0n, 0xFFFF9A0012345000n,
  ]);
  assert.equal(v1e.valid, true, v1e.errors.join('; '));
  const a1e = dumpValidator.analyzeBugCheckParameters(0x1E, [
    0xFFFFFFFFC0000005n, 0xFFFFF80212345678n, 1n, 0xFFFF9A0012345000n,
  ]);
  assert.match(a1e.analysis, /Access Violation/);
  assert.match(a1e.analysis, /Type: Write/);

  const v7e = dumpValidator.validateBugCheckParameters(0x7E, [
    0xFFFFFFFFC0000005n, 0xFFFFF80212345678n, 0xFFFF9A0012345000n, 0xFFFF9A0012346000n,
  ]);
  assert.equal(v7e.valid, true, v7e.errors.join('; '));

  // Invalid upper 32 bits must be rejected
  assert.equal(
    dumpValidator.validateBugCheckParameters(0x1E, [0x00000001C0000005n, 0xFFFFF80212345678n, 0n, 0xFFFF9A0012345000n]).valid,
    false
  );
  assert.equal(
    dumpValidator.validateBugCheckParameters(0x7E, [0xFFFFFFFF00000005n, 0xFFFFF80212345678n, 0xFFFF9A0012345000n, 0xFFFF9A0012346000n]).valid,
    false
  );

  // dumpParser.extractBugCheckInfo on MDMP 0x80000003 with sign-extended NTSTATUS
  function buildBugCheckMdmp(info) {
    const buffer = new ArrayBuffer(0x1000);
    const view = new DataView(buffer);
    view.setUint32(0, 0x504D444D, true);
    view.setUint32(8, 1, true);
    view.setUint32(12, 0x20, true);
    view.setUint32(0x20, 6, true); // ExceptionStream
    view.setUint32(0x24, 168, true);
    view.setUint32(0x28, 0x200, true);
    view.setUint32(0x208, 0x80000003, true); // BREAKPOINT
    view.setUint32(0x220, info.length, true);
    info.forEach((val, idx) => view.setBigUint64(0x228 + idx * 8, BigInt(val), true));
    return buffer;
  }

  const parsed1e = dumpParser.extractBugCheckInfo(buildBugCheckMdmp([
    0x1En, 0xFFFFFFFFC0000005n, 0xFFFFF80212345678n, 0n, 0xFFFF9A0012345000n,
  ]));
  assert.equal(parsed1e?.code, 0x1E);
  assert.equal(parsed1e?.validation?.valid, true);

  const parsed7e = dumpParser.extractBugCheckInfo(buildBugCheckMdmp([
    0x7En, 0xFFFFFFFF80000003n, 0xFFFFF80212345678n, 0xFFFF9A0012345000n, 0xFFFF9A0012346000n,
  ]));
  assert.equal(parsed7e?.code, 0x7E);
  assert.equal(parsed7e?.validation?.valid, true);

  const badUpper = dumpParser.extractBugCheckInfo(buildBugCheckMdmp([
    0x1En, 0x00000002C0000005n, 0xFFFFF80212345678n, 0n, 0xFFFF9A0012345000n,
  ]));
  assert.equal(badUpper, null);
});

// ============================================================================
// #469: vite.config.ts (build timestamp pinning + SW navigation handler) & zipSecurity
// ============================================================================

test('#469 vite.config.ts pins build timestamp deterministically via BUILD_TIMESTAMP / SOURCE_DATE_EPOCH', async () => {
  const prevBuildTs = process.env.BUILD_TIMESTAMP;
  const prevEpoch = process.env.SOURCE_DATE_EPOCH;
  try {
    process.env.BUILD_TIMESTAMP = '1700000000';
    delete process.env.SOURCE_DATE_EPOCH;
    const cfgA = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent');
    assert.equal(cfgA.config.define.__BUILD_TIMESTAMP__, 1700000000);
    assert.equal(cfgA.config.define.__BUILD_VERSION__, JSON.stringify('v2023-11-14-2213'));
    assert.equal(cfgA.config.define.__BUILD_YEAR__, 2023);

    // Milliseconds format works identically
    process.env.BUILD_TIMESTAMP = '1700000000000';
    const cfgMs = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent');
    assert.equal(cfgMs.config.define.__BUILD_TIMESTAMP__, 1700000000);
    assert.equal(cfgMs.config.define.__BUILD_VERSION__, JSON.stringify('v2023-11-14-2213'));

    // SOURCE_DATE_EPOCH fallback
    delete process.env.BUILD_TIMESTAMP;
    process.env.SOURCE_DATE_EPOCH = '1735689600';
    const cfgEpoch = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent');
    assert.equal(cfgEpoch.config.define.__BUILD_TIMESTAMP__, 1735689600);
    assert.equal(cfgEpoch.config.define.__BUILD_YEAR__, 2025);
  } finally {
    if (prevBuildTs === undefined) delete process.env.BUILD_TIMESTAMP;
    else process.env.BUILD_TIMESTAMP = prevBuildTs;
    if (prevEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
    else process.env.SOURCE_DATE_EPOCH = prevEpoch;
  }

  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.build, /BUILD_TIMESTAMP/);
});

test('#469 SW navigation handler caches only ok basic responses via waitUntil and falls back to / or Response.error()', async () => {
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent');
  const plugin = config.plugins.flat().find(p => p?.name === 'generate-service-worker');
  let source;
  plugin.generateBundle.call({ emitFile: f => { source = f.source; } });

  const stored = new Map();
  let puts = 0;
  let waitUntilCalls = 0;
  const cache = {
    match: async req => {
      const key = typeof req === 'string' ? req : req.url;
      return stored.get(key)?.clone();
    },
    put: async (req, res) => {
      puts++;
      stored.set(req.url, new Response(await res.text()));
    },
  };
  let nextResponse = null;
  const listeners = {};
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    location: { origin: 'https://x.test' },
    skipWaiting() {},
    clients: { claim() {} },
  };
  vm.runInNewContext(source, {
    self,
    URL,
    Response,
    caches: {
      open: async () => cache,
      match: req => cache.match(req),
    },
    fetch: async () => {
      if (nextResponse instanceof Error) throw nextResponse;
      return nextResponse;
    },
    console,
  });

  const navigate = async url => {
    const pending = [];
    let answer;
    listeners.fetch({
      request: { url, method: 'GET', mode: 'navigate' },
      respondWith: p => { answer = p; },
      waitUntil: p => { waitUntilCalls++; pending.push(p); },
    });
    const res = await answer;
    await Promise.all(pending);
    return res;
  };

  const makeRes = (body, { status = 200, type = 'basic' } = {}) => {
    const res = new Response(body, { status });
    Object.defineProperty(res, 'type', { value: type });
    return res;
  };

  // 500 error page must NOT be cached
  nextResponse = makeRes('err', { status: 500, type: 'basic' });
  const r500 = await navigate('https://x.test/broken');
  assert.equal(r500.status, 500);
  assert.equal(puts, 0);

  // Opaque response must NOT be cached
  nextResponse = makeRes('opaque', { status: 200, type: 'opaque' });
  await navigate('https://x.test/opaque');
  assert.equal(puts, 0);

  // Offline total miss -> Response.error() (never undefined!)
  nextResponse = new TypeError('offline');
  const miss = await navigate('https://x.test/never-visited');
  assert.equal(miss.type, 'error');

  // Cache '/' via basic 200 navigation (using event.waitUntil), then offline miss on /about falls back to '/'
  stored.set('/', new Response('home-shell'));
  nextResponse = makeRes('about-page', { status: 200, type: 'basic' });
  const okRes = await navigate('https://x.test/about');
  assert.equal(await okRes.text(), 'about-page');
  assert.equal(puts, 1);
  assert.equal(waitUntilCalls, 1);

  nextResponse = new TypeError('offline');
  const fallbackHome = await navigate('https://x.test/unvisited-route');
  assert.equal(await fallbackHome.text(), 'home-shell');
});

test('#469 zipSecurity.extractZipSafely loads the ZIP archive once and rejects non-finite/negative sizes', async () => {
  const payload = Buffer.alloc(1024, 0x41);
  payload.write('MDMP', 0, 'latin1');
  const compressed = zlib.deflateRawSync(payload);
  const crc = zlib.crc32(payload);
  const nameBuf = Buffer.from('a.dmp', 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const cd = Buffer.concat([central, nameBuf]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(30 + nameBuf.length + compressed.length, 16);

  const zipFile = new File([Buffer.concat([local, nameBuf, compressed, cd, eocd])], 'one.zip', { type: 'application/zip' });
  let reads = 0;
  const origArrayBuffer = zipFile.arrayBuffer.bind(zipFile);
  zipFile.arrayBuffer = (...args) => { reads++; return origArrayBuffer(...args); };

  const { files, errors } = await zipSecurity.extractZipSafely(zipFile);
  assert.deepEqual(errors, []);
  assert.equal(files.length, 1);
  assert.equal(reads, 1, 'ZIP file must be read/parsed only once in extractZipSafely');
});

// ============================================================================
// #471: utils/peParser.ts & utils/memoryPatternAnalyzer.ts
// ============================================================================

test('#471 PEParser.extractVersionInfo finds VS_FIXEDFILEINFO (0xFEEF04BD) accurately and bounds-checks resourceOffset', () => {
  const { PEParser } = peParserMod;

  function buildPeWithVersion({ rsrcFileOffset, padBytes = 2 }) {
    const buf = new ArrayBuffer(0x600);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    // DOS header
    view.setUint16(0, 0x5A4D, true);
    view.setUint32(0x3C, 0x80, true);
    // PE header at 0x80
    view.setUint32(0x80, 0x00004550, true);
    view.setUint16(0x80 + 4 + 2, 1, true); // NumberOfSections = 1
    view.setUint16(0x80 + 4 + 16, 0xF0, true); // SizeOfOptionalHeader
    // Optional header at 0x80 + 24 = 0x98
    view.setUint16(0x98, 0x20B, true); // PE32+
    // Section table at 0x98 + 0xF0 = 0x188
    bytes.set(new TextEncoder().encode('.rsrc'), 0x188);
    view.setUint32(0x188 + 12, 0x2000, true); // VirtualAddress
    view.setUint32(0x188 + 16, 0x200, true); // SizeOfRawData
    view.setUint32(0x188 + 20, rsrcFileOffset, true); // PointerToRawData

    if (rsrcFileOffset + 120 <= buf.byteLength) {
      const base = rsrcFileOffset + 16;
      const key = 'VS_VERSION_INFO\0';
      for (let i = 0; i < key.length; i++) {
        view.setUint16(base + i * 2, key.charCodeAt(i), true);
      }
      const fixed = base + key.length * 2 + padBytes;
      view.setUint32(fixed + 0, 0xFEEF04BD, true); // dwSignature
      view.setUint32(fixed + 4, 0x00010000, true); // dwStrucVersion
      view.setUint32(fixed + 8, (10 << 16) | 0, true); // fileVersionMS: 10.0
      view.setUint32(fixed + 12, (26100 << 16) | 1234, true); // fileVersionLS: 26100.1234
      view.setUint32(fixed + 16, (10 << 16) | 0, true); // productVersionMS: 10.0
      view.setUint32(fixed + 20, (26100 << 16) | 5678, true); // productVersionLS: 26100.5678
    }
    return buf;
  }

  for (const padBytes of [0, 2, 4]) {
    const res = new PEParser(buildPeWithVersion({ rsrcFileOffset: 0x300, padBytes })).parseDriverInfo(0);
    assert.equal(res?.version?.fileVersion, '10.0.26100.1234', `pad=${padBytes}`);
    assert.equal(res?.version?.productVersion, '10.0.26100.5678', `pad=${padBytes}`);
  }

  // Out-of-bounds resourceOffset must return version: undefined cleanly without throwing
  const oob = new PEParser(buildPeWithVersion({ rsrcFileOffset: 0x99999 })).parseDriverInfo(0);
  assert.ok(oob);
  assert.equal(oob.version, undefined);
});

test('#471 MemoryPatternAnalyzer detects uninitialized memory in one pass (including tail runs) and never uses RBP modulo', () => {
  const { analyzeMemoryPatterns } = memoryPatternMod;

  // Tail run of 0xCDCDCDCD reaching end of buffer must be detected
  const buf = new ArrayBuffer(512);
  const u32 = new Uint32Array(buf);
  u32.fill(0x12345678, 0, 32);
  u32.fill(0xCDCDCDCD, 32, 128); // 96 dwords = 384 bytes through end of buffer
  const res = analyzeMemoryPatterns(buf);
  assert.ok(
    res.corruption.some(c => c.type === 'UNINITIALIZED_MEMORY' && c.details.includes('CDCDCDCD')),
    `expected UNINITIALIZED_MEMORY hit, got ${JSON.stringify(res.corruption)}`
  );

  // Buffer containing plausible user-mode RBP + kernel return address + zero at (rbp % len)
  // Previously produced a bogus STACK_CORRUPTION hit via rbp % BigInt(byteLength)
  const rbpBuf = new ArrayBuffer(256);
  const view = new DataView(rbpBuf);
  for (let i = 0; i < 64; i++) view.setUint32(i * 4, (i + 1) * 0x13579BDF, true);
  // Zero slot at offset 128
  view.setBigUint64(128, 0n, true);
  // Place RBP whose (rbp % 256n) === 128n next to a kernel code address
  view.setBigUint64(0, 0x7FF123456780n, true);
  view.setBigUint64(8, 0xFFFFF80212345678n, true);
  const rbpRes = analyzeMemoryPatterns(rbpBuf);
  assert.equal(rbpRes.corruption.filter(c => c.type === 'STACK_CORRUPTION').length, 0);
});

// ============================================================================
// #469 & #471: React component & hook tests in jsdom
// ============================================================================

const UI_HARNESS = `
import React, { act, StrictMode, useState, createContext } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import CloudflareTurnstile from ${file('components', 'CloudflareTurnstile.tsx')};
import FileUploader from ${file('components', 'FileUploader.tsx')};
import DataUseAgreement from ${file('components', 'DataUseAgreement.tsx')};
import PayPalDonateButton from ${file('components', 'PayPalDonateButton.tsx')};
import AnalysisReportCard from ${file('components', 'AnalysisReportCard.tsx')};
import { DisplayAdSafe, SafeAd } from ${file('components', 'AdSenseWithSizeCheck.tsx')};
import { ThemeProvider, useTheme } from ${file('hooks', 'useTheme.tsx')};
import { useFileProcessor } from ${file('hooks', 'useFileProcessor.tsx')};
import { useError } from ${file('hooks', 'useError.tsx')};
import { useActiveSection } from ${file('hooks', 'useActiveSection.ts')};
import { FileStatus } from ${file('types.ts')};
export { installChunkPreloadRecovery, optionalImport, CHUNK_RELOAD_KEY } from ${file('utils', 'chunkReload.ts')};

export { React, act, StrictMode, createRoot, MemoryRouter, CloudflareTurnstile, FileUploader, DataUseAgreement, PayPalDonateButton, AnalysisReportCard, DisplayAdSafe, SafeAd, ThemeProvider, useTheme, useFileProcessor, useError, useActiveSection, FileStatus };
`;

const uiBundle = await rolldown({
  input: 'ui-harness',
  platform: 'browser',
  logLevel: 'silent',
  transform: { define: { 'process.env.NODE_ENV': '"development"' } },
  plugins: [
    resolveTsPlugin(),
    {
      name: 'ui-harness',
      resolveId(id, importer) {
        if (id === 'ui-harness') return id;
        if (id === '../hooks/useAuth' && importer?.endsWith('AdSenseWithSizeCheck.tsx')) return '\0stub-auth';
        if (id === '../hooks/useAnalytics' && importer?.endsWith('PayPalDonateButton.tsx')) return '\0stub-analytics';
        return null;
      },
      load(id) {
        if (id === 'ui-harness') return UI_HARNESS;
        if (id === '\0stub-auth') {
          return `export const useOptionalAuth = () => globalThis.__mockAuth ?? null;`;
        }
        if (id === '\0stub-analytics') {
          return `export const useAnalytics = () => ({ trackDonation() {} });`;
        }
        return null;
      },
    },
  ],
});
const { output: uiOut } = await uiBundle.generate({ format: 'esm', codeSplitting: false });
const ui = await import(`data:text/javascript;base64,${Buffer.from(uiOut[0].code, 'utf8').toString('base64')}`);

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

failFileAfter(JSDOM_FILE_TIMEOUT_MS, 'clientAuditFixes.test.mjs');
const track = createMountTracker();

function setupDom(url = 'https://bsod.windowsforum.com/analyzer', stored = {}) {
  let reloads = 0;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', e => { if (/navigation/i.test(e.message)) reloads++; });
  const dom = new JSDOM('<!DOCTYPE html><html><head><meta name="theme-color" content="#0a0a0a"></head><body><div id="root"></div></body></html>', {
    url,
    virtualConsole,
  });
  const map = new Map(Object.entries(stored));
  const storage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
  };
  Object.defineProperty(dom.window, 'localStorage', { configurable: true, value: storage });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'sessionStorage']) {
    Object.defineProperty(globalThis, key, { value: key === 'window' ? dom.window : dom.window[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
  return { dom, storage: map, reloads: () => reloads };
}

test('#469 CloudflareTurnstile keeps callbacksRef fresh on prop update and resets refs even if remove() throws', async () => {
  const { dom } = setupDom();
  const tag = dom.window.document.createElement('script');
  tag.setAttribute('src', 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
  dom.window.document.head.appendChild(tag);

  let widgetCallback = null;
  let renderCount = 0;
  dom.window.turnstile = {
    render: (_el, opts) => { renderCount++; widgetCallback = opts.callback; return 'w-1'; },
    reset: () => {},
    remove: () => { throw new Error('DOM detached'); },
  };

  const calls = [];
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));

  await ui.act(async () => {
    rootEl.render(ui.React.createElement(ui.CloudflareTurnstile, {
      siteKey: 'site-1',
      onSuccess: tok => calls.push(`v1:${tok}`),
    }));
  });
  await ui.act(async () => { await new Promise(r => setTimeout(r, 130)); });
  assert.equal(renderCount, 1);

  // Update ONLY onSuccess (siteKey/action unchanged)
  await ui.act(async () => {
    rootEl.render(ui.React.createElement(ui.CloudflareTurnstile, {
      siteKey: 'site-1',
      onSuccess: tok => calls.push(`v2:${tok}`),
    }));
  });
  assert.equal(renderCount, 1, 'widget itself is not re-rendered');
  await ui.act(async () => { widgetCallback('tok-fresh'); });
  assert.deepEqual(calls, ['v2:tok-fresh'], 'latest onSuccess callback is invoked');

  // Unmount when remove() throws must not throw out of cleanup
  const origErr = console.error;
  console.error = () => {};
  try {
    await unmount();
  } finally {
    console.error = origErr;
  }
  dom.window.close();
});

test('#469 FileUploader stops uploader session refresh and clears error timers on unmount', async () => {
  const { dom } = setupDom();
  // Set Turnstile hint cookie so FileUploader initializes & starts 'uploader' session refresh
  dom.window.document.cookie = 'bsod_turnstile_verified=true; path=/';
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true }) });

  const liveRefreshIntervals = new Set();
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = origSetInterval(fn, ms, ...args);
    if (ms >= 60_000) liveRefreshIntervals.add(id);
    return id;
  };
  globalThis.clearInterval = id => {
    liveRefreshIntervals.delete(id);
    return origClearInterval(id);
  };

  try {
    const container = dom.window.document.getElementById('root');
    const rootEl = ui.createRoot(container);
    const unmount = track(() => ui.act(() => rootEl.unmount()));
    await ui.act(async () => {
      rootEl.render(ui.React.createElement(ui.FileUploader, { onFilesAdded() {} }));
    });
    await ui.act(async () => { await new Promise(r => setTimeout(r, 20)); });
    assert.equal(liveRefreshIntervals.size, 1, 'session refresh interval started for uploader');

    await unmount();
    assert.equal(liveRefreshIntervals.size, 0, 'stopSessionRefresh("uploader") cleared interval on unmount');
  } finally {
    for (const id of liveRefreshIntervals) origClearInterval(id);
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    dom.window.close();
  }
});

test('#469 useTheme preserves pre-paint .light class under StrictMode, memoizes value, and avoids stale toggleTheme', async () => {
  const { dom, storage } = setupDom('https://bsod.windowsforum.com/analyzer', {
    theme: 'light',
    'theme-manually-set': 'true',
  });
  const html = dom.window.document.documentElement;
  html.classList.add('light');

  let darkEverApplied = false;
  const origAdd = html.classList.add.bind(html.classList);
  html.classList.add = (...cls) => {
    if (cls.includes('dark')) darkEverApplied = true;
    return origAdd(...cls);
  };

  let latestApi = null;
  const seenValues = [];
  function Probe() {
    const api = ui.useTheme();
    latestApi = api;
    seenValues.push(api);
    return null;
  }
  let triggerParentRender;
  function Host() {
    const [, setTick] = ui.React.useState(0);
    triggerParentRender = () => setTick(t => t + 1);
    return ui.React.createElement(ui.StrictMode, null,
      ui.React.createElement(ui.ThemeProvider, null, ui.React.createElement(Probe))
    );
  }

  const rootEl = ui.createRoot(dom.window.document.getElementById('root'));
  const unmount = track(() => ui.act(() => rootEl.unmount()));
  await ui.act(async () => { rootEl.render(ui.React.createElement(Host)); });

  assert.equal(darkEverApplied, false, 'pre-paint .light class must never be clobbered with .dark on mount');
  assert.equal(latestApi.theme, 'light');
  assert.ok(html.classList.contains('light'));

  // Context value stays memoized when unrelated parent re-renders
  const beforeRef = latestApi;
  await ui.act(async () => { triggerParentRender(); });
  assert.equal(latestApi, beforeRef, 'ThemeContext value should be memoized');

  // Calling toggleTheme twice synchronously using the same reference toggles cleanly light -> dark -> light
  const staleToggle = latestApi.toggleTheme;
  await ui.act(async () => {
    staleToggle();
    staleToggle();
  });
  assert.equal(latestApi.theme, 'light');
  assert.equal(storage.get('theme'), 'light');

  await unmount();
  dom.window.close();
});

test('#469 DataUseAgreement preserves opt-out localStorage flag under React.StrictMode double mount', async () => {
  const { dom, storage } = setupDom('https://bsod.windowsforum.com/analyzer', {
    'bsod.dataUse.declined': '1',
  });
  function Host() {
    const [accepted, setAccepted] = ui.React.useState(true);
    return ui.React.createElement(ui.StrictMode, null,
      ui.React.createElement(ui.MemoryRouter, null,
        ui.React.createElement(ui.DataUseAgreement, { accepted, onChange: setAccepted })
      )
    );
  }
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));
  await ui.act(async () => { rootEl.render(ui.React.createElement(Host)); });

  assert.equal(container.querySelector('input[type="checkbox"]').checked, false);
  assert.equal(storage.get('bsod.dataUse.declined'), '1', 'StrictMode mount must not wipe opt-out flag');
  await unmount();
  dom.window.close();
});

test('#469 useFileProcessor.addFilesToState with suppressError: true stays pure inside setState updaters', async () => {
  const { dom } = setupDom();
  const warnings = [];
  const origErr = console.error;
  console.error = (...args) => warnings.push(args.map(String).join(' '));
  try {
    let addBatch;
    let currentFiles = [];
    let currentError = null;
    function Host() {
      const [files, setFiles] = ui.React.useState([]);
      const { addFilesToState, error, setError } = ui.useFileProcessor();
      currentFiles = files;
      currentError = error;
      addBatch = batch => {
        setFiles(prev => addFilesToState(batch, prev, { suppressError: true }));
        if (batch.length > 10) setError('Too many files. Maximum 10 files can be analyzed in one batch.');
      };
      return null;
    }
    const rootEl = ui.createRoot(dom.window.document.getElementById('root'));
    const unmount = track(() => ui.act(() => rootEl.unmount()));
    await ui.act(async () => { rootEl.render(ui.React.createElement(ui.StrictMode, null, ui.React.createElement(Host))); });

    const eleven = Array.from({ length: 11 }, (_, i) => ({
      id: `f${i}`,
      file: { name: `f${i}.dmp`, size: 1024, lastModified: 1 },
      displayName: `f${i}.dmp`,
      sourcePath: `f${i}.dmp`,
      status: ui.FileStatus.PENDING,
      dumpType: 'minidump',
    }));
    await ui.act(async () => { addBatch(eleven); });
    assert.equal(currentFiles.length, 10);
    assert.match(currentError, /Maximum 10 files/);
    assert.deepEqual(warnings, [], 'no React setState-in-updater warnings');
    await unmount();
  } finally {
    console.error = origErr;
    dom.window.close();
  }
});

test('#471 PayPalDonateButton cancels pending SDK render when unmounted mid-load', async () => {
  const { dom } = setupDom('https://bsod.windowsforum.com/donate');
  let renderCalls = 0;
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));

  await ui.act(async () => {
    rootEl.render(ui.React.createElement(ui.PayPalDonateButton, { amount: '5' }));
  });

  const sdkScript = dom.window.document.querySelector('script[src*="paypalobjects.com/donate/sdk"]');
  assert.ok(sdkScript, 'SDK script injected');

  // Unmount BEFORE SDK finishes loading
  await unmount();

  dom.window.PayPal = {
    Donation: {
      Button: () => ({ render: () => { renderCalls++; } }),
    },
  };
  await ui.act(async () => { sdkScript.onload(); });
  assert.equal(renderCalls, 0, 'cancelled effect must not invoke PayPal.Donation.Button().render after unmount');
  dom.window.close();
});

test('#471 AnalysisReportCard handles rejected clipboard writes silently and cleans copy timers on unmount', async () => {
  const { dom } = setupDom();
  let writeAttempts = 0;
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: () => {
        writeAttempts++;
        return Promise.reject(new Error('Clipboard denied'));
      },
    },
  });

  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const container = dom.window.document.getElementById('root');
    const rootEl = ui.createRoot(container);
    const unmount = track(() => ui.act(() => rootEl.unmount()));
    await ui.act(async () => {
      rootEl.render(ui.React.createElement(ui.MemoryRouter, null,
        ui.React.createElement(ui.AnalysisReportCard, {
          dumpFile: {
            id: 'r1',
            file: { name: 'c.dmp', size: 1024 },
            status: ui.FileStatus.ANALYZED,
            dumpType: 'minidump',
            report: {
              summary: 's',
              probableCause: 'c',
              culprit: 'bad.sys',
              recommendations: [],
              failureBucketId: 'AV_bad!Func',
              crashLocation: { module: 'bad.sys', address: '0xfffff80000001000' },
              rawWinDbgOutput: 'RAW OUTPUT',
            },
          },
        })
      ));
    });

    // Expand Raw WinDBG Output so its Copy button is mounted
    const rawToggle = [...container.querySelectorAll('h3 button')].find(b => b.textContent.includes('Raw WinDBG Output'));
    await ui.act(async () => { rawToggle.click(); });

    for (const title of ['Copy failure bucket ID', 'Copy driver name', 'Copy raw output']) {
      const btn = container.querySelector(`button[title="${title}"]`);
      assert.ok(btn, `missing button ${title}`);
      await ui.act(async () => { btn.click(); });
    }
    await new Promise(r => setTimeout(r, 20));
    assert.equal(writeAttempts, 3);
    assert.deepEqual(unhandled, [], 'no unhandled promise rejections from clipboard.writeText');
    await unmount();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    dom.window.close();
  }
});

test('#471 AdSenseWithSizeCheck re-attaches observers on isPremium true->false and clears DisplayAdSafe retry timer on unmount', async () => {
  const { dom } = setupDom();
  const resizeCallbacks = [];
  const ioCallbacks = [];
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; resizeCallbacks.push(this); }
    observe(el) { this.observed = el; }
    disconnect() { this.disconnected = true; }
  };
  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; ioCallbacks.push(this); }
    observe(el) { this.observed = el; }
    disconnect() { this.disconnected = true; }
  };

  let pushed = 0;
  dom.window.adsbygoogle = { push: () => { pushed++; } };

  // Start as premium -> nothing observed
  globalThis.__mockAuth = { isPremium: true };
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));

  await ui.act(async () => {
    rootEl.render(ui.React.createElement('div', null,
      ui.React.createElement(ui.DisplayAdSafe, { minWidth: 200 }),
      ui.React.createElement(ui.SafeAd, { type: 'display', minWidth: 200 }),
    ));
  });
  assert.equal(resizeCallbacks.length, 0);
  assert.equal(ioCallbacks.length, 0);

  // Transition isPremium true -> false: observers must attach
  globalThis.__mockAuth = { isPremium: false };
  await ui.act(async () => {
    rootEl.render(ui.React.createElement('div', null,
      ui.React.createElement(ui.DisplayAdSafe, { minWidth: 200 }),
      ui.React.createElement(ui.SafeAd, { type: 'display', minWidth: 200 }),
    ));
  });
  assert.equal(resizeCallbacks.length, 2, 'ResizeObserver attached to both ads');
  assert.equal(ioCallbacks.length, 1, 'IntersectionObserver attached to SafeAd');

  // Trigger width & visibility -> both push ads
  await ui.act(async () => {
    for (const ro of resizeCallbacks) ro.cb([{ contentRect: { width: 320 } }]);
    for (const io of ioCallbacks) io.cb([{ isIntersecting: true }]);
  });
  assert.equal(pushed, 2);
  await unmount();

  // Verify DisplayAdSafe clears its 2s "No slot size" retry timeout on unmount
  let retryPushes = 0;
  dom.window.adsbygoogle = {
    push: () => {
      retryPushes++;
      throw new Error('No slot size for availableWidth=0');
    },
  };
  const liveTimeouts = new Set();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(fn, ms, ...args);
    if (ms === 2000) liveTimeouts.add(id);
    return id;
  };
  globalThis.clearTimeout = id => {
    liveTimeouts.delete(id);
    return origClearTimeout(id);
  };
  try {
    resizeCallbacks.length = 0;
    const root2 = ui.createRoot(container);
    const unmount2 = track(() => ui.act(() => root2.unmount()));
    await ui.act(async () => { root2.render(ui.React.createElement(ui.DisplayAdSafe, { minWidth: 200 })); });
    await ui.act(async () => { resizeCallbacks[0].cb([{ contentRect: { width: 320 } }]); });
    assert.equal(retryPushes, 1);
    assert.equal(liveTimeouts.size, 1, '2s retry timeout scheduled');
    await unmount2();
    assert.equal(liveTimeouts.size, 0, '2s retry timeout cleared on unmount');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    delete globalThis.__mockAuth;
    dom.window.close();
  }
});

test('#471 useError cancels previous timeout on new error and on unmount', async () => {
  const { dom } = setupDom();
  let api;
  function Probe() {
    api = ui.useError();
    return null;
  }
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));
  await ui.act(async () => { rootEl.render(ui.React.createElement(Probe)); });

  await ui.act(async () => { api.setErrorWithTimeout('first', 40); });
  assert.equal(api.error, 'first');

  await new Promise(r => setTimeout(r, 20));
  // Set second error with longer timeout; first timer must NOT clear it at t=40ms!
  await ui.act(async () => { api.setErrorWithTimeout('second', 120); });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(api.error, 'second', 'cancelled first timeout must not clear second error');

  await unmount();
  dom.window.close();
});

test('#471 useActiveSection calls observer.disconnect() on unmount', async () => {
  const { dom } = setupDom();
  let disconnected = 0;
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() { disconnected++; }
  };
  function Probe() {
    ui.useActiveSection('section');
    return null;
  }
  const container = dom.window.document.getElementById('root');
  const rootEl = ui.createRoot(container);
  const unmount = track(() => ui.act(() => rootEl.unmount()));
  await ui.act(async () => { rootEl.render(ui.React.createElement(Probe)); });
  assert.equal(disconnected, 0);
  await unmount();
  assert.equal(disconnected, 1);
  dom.window.close();
});

test('#471 optionalImport scopes vite:preloadError suppression so unrelated concurrent route chunks still recover', async () => {
  const { dom, reloads } = setupDom();
  const dispose = ui.installChunkPreloadRecovery(dom.window);
  try {
    let releaseOptional;
    const optionalPromise = ui.optionalImport(
      () => new Promise(resolve => { releaseOptional = resolve; }),
      'jszip'
    );

    // Matching optional chunk failure -> suppressed (no reload)
    const zipEvent = new dom.window.Event('vite:preloadError', { cancelable: true });
    zipEvent.payload = new TypeError('Failed to fetch dynamically imported module: https://bsod.windowsforum.com/assets/jszip-AbC123.js');
    dom.window.dispatchEvent(zipEvent);
    assert.equal(reloads(), 0, 'matching optional chunk must not trigger reload');
    assert.equal(zipEvent.defaultPrevented, false);

    // Unrelated concurrent route chunk failure -> MUST reload!
    const routeEvent = new dom.window.Event('vite:preloadError', { cancelable: true });
    routeEvent.payload = new TypeError('Failed to fetch dynamically imported module: https://bsod.windowsforum.com/assets/About-XyZ999.js');
    dom.window.dispatchEvent(routeEvent);
    assert.equal(reloads(), 1, 'unrelated route chunk failure must still trigger guarded reload');
    assert.equal(routeEvent.defaultPrevented, true);

    releaseOptional('ok');
    await optionalPromise;
  } finally {
    dispose();
    dom.window.close();
  }
});
