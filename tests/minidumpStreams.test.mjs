import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { rolldown } from 'rolldown';

// TypeScript 7 removed transpileModule from its JS API, so tests load .ts
// sources through rolldown (already a vite dependency). minidumpStreams.ts
// imports the leaf bugCheckCodes.ts, so it is bundled, with its `.js`
// specifiers resolved back to `.ts` sources.
async function loadMinidumpParser() {
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const bundle = await rolldown({
    input: path.join(root, 'utils', 'minidumpStreams.ts'),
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
  return import(`data:text/javascript;base64,${encoded}`);
}

test('minidump thread context descriptor reads DataSize before RVA', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const contextRva = 0x80;
  const contextSize = 0x4d0;
  const buffer = new ArrayBuffer(contextRva + contextSize);
  const view = new DataView(buffer);

  view.setUint32(0, 0x504d444d, true); // MDMP
  view.setUint32(8, 1, true); // stream count
  view.setUint32(12, 0x20, true); // stream directory RVA

  view.setUint32(0x20, MinidumpStreamType.ThreadListStream, true);
  view.setUint32(0x24, 4 + 48, true);
  view.setUint32(0x28, 0x40, true);

  view.setUint32(0x40, 1, true); // number of threads
  const threadOffset = 0x44;
  view.setUint32(threadOffset, 1234, true);
  view.setUint32(threadOffset + 40, contextSize, true);
  view.setUint32(threadOffset + 44, contextRva, true);

  view.setBigUint64(contextRva + 0xf8, 0x1111222233334444n, true);
  view.setBigUint64(contextRva + 0x98, 0x5555666677778888n, true);
  view.setBigUint64(contextRva + 0xa0, 0x9999aaaabbbbccccn, true);

  const [thread] = new MinidumpParser(buffer).getThreads();
  assert.equal(thread.instructionPointer, 0x1111222233334444n);
  assert.equal(thread.stackPointer, 0x5555666677778888n);
  assert.equal(thread.framePointer, 0x9999aaaabbbbccccn);
});

// An MDMP with one stream of the given type at 0x100, declared dataSize bytes
// long, whose bytes run on past that size.
const STREAM = 0x100;
function buildOneStream(type, dataSize, size = 0x1000) {
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  view.setUint32(0, 0x504d444d, true); // MDMP
  view.setUint32(8, 1, true); // stream count
  view.setUint32(12, 0x20, true); // stream directory RVA
  view.setUint32(0x20, type, true);
  view.setUint32(0x24, dataSize, true);
  view.setUint32(0x28, STREAM, true);
  return { buffer, view };
}

test('an exception or system info stream shorter than its structure is not read (issue #191)', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const exceptionDump = dataSize => {
    const { buffer, view } = buildOneStream(MinidumpStreamType.ExceptionStream, dataSize);
    view.setUint32(STREAM + 8, 0x80000003, true);
    view.setUint32(STREAM + 32, 5, true);
    [0x1an, 2n, 1n, 0x1000n, 0n].forEach((p, i) => view.setBigUint64(STREAM + 40 + i * 8, p, true));
    return new MinidumpParser(buffer);
  };
  for (const dataSize of [0, 8, 167]) {
    assert.equal(exceptionDump(dataSize).getException(), null, `dataSize ${dataSize}`);
    assert.equal(exceptionDump(dataSize).getBugCheckInfo(), null, `dataSize ${dataSize}`);
  }
  assert.equal(exceptionDump(168).getBugCheckInfo()?.code, 0x1a);

  const systemInfo = dataSize => new MinidumpParser(buildOneStream(MinidumpStreamType.SystemInfoStream, dataSize).buffer).getSystemInfo();
  assert.equal(systemInfo(55), null);
  assert.ok(systemInfo(56));
});

test('thread and module lists stop at the declared stream size and at the end of the file (issue #191)', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  for (const [type, entrySize, method] of [
    [MinidumpStreamType.ThreadListStream, 48, 'getThreads'],
    [MinidumpStreamType.ModuleListStream, 108, 'getModules'],
  ]) {
    const count = (dataSize, size) => {
      const { buffer, view } = buildOneStream(type, dataSize, size);
      view.setUint32(STREAM, 3, true); // three entries declared
      return new MinidumpParser(buffer)[method]().length;
    };
    assert.equal(count(4 + 3 * entrySize), 3, `${method}: a whole stream`);
    assert.equal(count(4 + 2 * entrySize), 2, `${method}: two entries fit`);
    assert.equal(count(4 + 2 * entrySize - 1), 1, `${method}: a partial entry is dropped`);
    assert.equal(count(3), 0, `${method}: no room for the count`);
    assert.equal(count(4 + 3 * entrySize, STREAM + 4 + 2 * entrySize), 2, `${method}: truncated file`);
  }
});

test('stack memory ranges outside the declared memory list are ignored (issue #191)', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const LIST = 0x100;
  const CONTEXT = 0x200;
  const STACK = 0x800;
  const stackOf = (type, dataSize) => {
    const buffer = new ArrayBuffer(0x1000);
    const view = new DataView(buffer);
    view.setUint32(0, 0x504d444d, true);
    view.setUint32(8, 2, true);
    view.setUint32(12, 0x20, true);
    [[MinidumpStreamType.ThreadListStream, 52, 0x40], [type, dataSize, LIST]].forEach((entry, i) =>
      entry.forEach((value, n) => view.setUint32(0x20 + i * 12 + n * 4, value, true)));
    view.setUint32(0x40, 1, true);
    view.setUint32(0x44, 7, true); // thread id
    view.setUint32(0x44 + 40, 0x4d0, true);
    view.setUint32(0x44 + 44, CONTEXT, true);
    view.setBigUint64(CONTEXT + 0x98, 0x10000n, true); // RSP
    if (type === MinidumpStreamType.Memory64ListStream) {
      view.setBigUint64(LIST, 1n, true);
      view.setBigUint64(LIST + 8, BigInt(STACK), true);
      view.setBigUint64(LIST + 16, 0x10000n, true);
      view.setBigUint64(LIST + 24, 0x40n, true);
    } else {
      view.setUint32(LIST, 1, true);
      view.setBigUint64(LIST + 4, 0x10000n, true);
      view.setUint32(LIST + 12, 0x40, true);
      view.setUint32(LIST + 16, STACK, true);
    }
    return new MinidumpParser(buffer).getThreadStack(7);
  };
  for (const [type, whole] of [[MinidumpStreamType.Memory64ListStream, 32], [MinidumpStreamType.MemoryListStream, 20]]) {
    assert.equal(stackOf(type, whole)?.byteLength, 0x40, `type ${type}`);
    assert.equal(stackOf(type, whole - 1), null, `type ${type}: descriptor outside the stream`);
  }
});

test('threads carry no stack end made of DataSize and Rva (issue #194)', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const { buffer, view } = buildOneStream(MinidumpStreamType.ThreadListStream, 52);
  view.setUint32(STREAM, 1, true);
  view.setBigUint64(STREAM + 4 + 24, 0x7ff000n, true); // StartOfMemoryRange
  view.setUint32(STREAM + 4 + 32, 0x11111111, true); // DataSize
  view.setUint32(STREAM + 4 + 36, 0x22222222, true); // Rva
  const [thread] = new MinidumpParser(buffer).getThreads();
  assert.equal(thread.stackStart, 0x7ff000n);
  assert.ok(!('stackEnd' in thread));
});

test('a file cut inside the minidump header is refused cleanly (issue #195)', async () => {
  const { MinidumpParser } = await loadMinidumpParser();
  const header = new Uint8Array(32);
  header.set([0x4d, 0x44, 0x4d, 0x50]);
  for (let size = 0; size < 32; size++) {
    assert.throws(() => new MinidumpParser(header.slice(0, size).buffer), { message: 'Not a valid minidump file' }, `${size} bytes`);
  }
  assert.deepEqual(new MinidumpParser(header.buffer).getThreads(), []);
});

test('minidump module names are reduced to their bare filename', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const nameRva = 0x80;
  const fullName = 'C:\\Windows\\System32\\ntoskrnl.exe';
  const buffer = new ArrayBuffer(nameRva + 4 + fullName.length * 2);
  const view = new DataView(buffer);

  view.setUint32(0, 0x504d444d, true); // MDMP
  view.setUint32(8, 1, true); // stream count
  view.setUint32(12, 0x20, true); // stream directory RVA

  view.setUint32(0x20, MinidumpStreamType.ModuleListStream, true);
  view.setUint32(0x24, 4 + 108, true);
  view.setUint32(0x28, 0x30, true);

  view.setUint32(0x30, 1, true); // number of modules
  const moduleOffset = 0x34;
  view.setBigUint64(moduleOffset, 0xfffff80339a00000n, true); // base address
  view.setUint32(moduleOffset + 8, 0x800000, true); // size
  view.setUint32(moduleOffset + 20, nameRva, true); // name RVA

  // MINIDUMP_STRING: u32 byte length, then UTF-16LE characters
  view.setUint32(nameRva, fullName.length * 2, true);
  for (let i = 0; i < fullName.length; i++) {
    view.setUint16(nameRva + 4 + i * 2, fullName.charCodeAt(i), true);
  }

  const [module] = new MinidumpParser(buffer).getModules();
  assert.equal(module.name, 'ntoskrnl.exe');
  assert.equal(module.baseAddress, 0xfffff80339a00000n);
});

test('a crafted module list cannot make the parser decode one huge name thousands of times', async () => {
  const { MinidumpParser, MinidumpStreamType } = await loadMinidumpParser();
  const SIZE = 1024 * 1024;
  const COUNT = 5_000;
  const LIST = 0x100;
  const NAME = LIST + 4 + COUNT * 108;
  const buffer = new ArrayBuffer(SIZE);
  const view = new DataView(buffer);
  view.setUint32(0, 0x504d444d, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 0x20, true);
  view.setUint32(0x20, MinidumpStreamType.ModuleListStream, true);
  view.setUint32(0x24, 4 + COUNT * 108, true);
  view.setUint32(0x28, LIST, true);
  view.setUint32(LIST, COUNT, true);
  for (let i = 0; i < COUNT; i += 1) view.setUint32(LIST + 4 + i * 108 + 20, NAME, true);
  view.setUint32(NAME, SIZE - NAME - 4, true);

  const started = performance.now();
  const modules = new MinidumpParser(buffer).getModules();
  const elapsed = performance.now() - started;
  assert.equal(modules.length, 4096);
  assert.equal(modules[0].name, '');
  assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);

  // An ordinary path is still read.
  const path16 = 'C:\\Windows\\System32\\ntdll.dll';
  view.setUint32(NAME, path16.length * 2, true);
  [...path16].forEach((ch, i) => view.setUint16(NAME + 4 + i * 2, ch.charCodeAt(0), true));
  assert.equal(new MinidumpParser(buffer).getModules()[0].name, 'ntdll.dll');
});
