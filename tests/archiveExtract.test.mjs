import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';

import { createArchiveDumpExtractor, selectAnalyzableDump } from '../server/archiveExtract.js';

const LIMITS = {
  maxRawFileSize: 100 * 1024 * 1024,
  maxExtractedSize: 100 * 1024 * 1024,
  maxFileCount: 20,
  maxCompressionRatio: 100
};

function makeExtractor(overrides = {}) {
  return createArchiveDumpExtractor({ ...LIMITS, ...overrides });
}

function makeDump(size = 64 * 1024) {
  // Random content: real dumps do not compress 100:1, so the ratio guard
  // stays out of the way unless a test specifically targets it.
  const buffer = randomBytes(size);
  buffer.write('MDMP', 0, 'ascii');
  return buffer;
}

async function makeZip(entries, { compression = 'DEFLATE' } = {}) {
  const zip = new JSZip();
  for (const [name, data] of entries) {
    zip.file(name, data);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression });
}

let has7z;
function sevenZipAvailable() {
  if (has7z === undefined) {
    try {
      execFileSync('which', ['7z'], { stdio: 'ignore' });
      has7z = true;
    } catch {
      has7z = false;
    }
  }
  return has7z;
}

test('zip archives extract through the bounded on-disk path (issue #76)', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor();
  const zip = await makeZip([
    ['nested/dir/one.dmp', makeDump()],
    ['two.dmp', makeDump()]
  ]);

  const dumps = await extractor.extractDumps(zip, 'upload.zip', 'zip');
  assert.equal(dumps.length, 2);
  const names = dumps.map(d => d.fileName).sort();
  assert.deepEqual(names, ['one.dmp', 'two.dmp']);
  for (const dump of dumps) {
    assert.ok(dump.buffer.slice(0, 4).toString('ascii') === 'MDMP');
    assert.ok(!dump.sourcePath.startsWith('/'));
  }
});

test('entries beyond the file-count cap are rejected from the listing', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor({ maxFileCount: 5 });
  const entries = [];
  for (let i = 0; i < 6; i++) entries.push([`d${i}.dmp`, makeDump()]);
  const zip = await makeZip(entries);

  await assert.rejects(
    () => extractor.extractDumps(zip, 'upload.zip', 'zip'),
    /too many files/i
  );
});

test('path traversal entries are rejected before extraction', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor();
  const zip = await makeZip([['a/../../evil.dmp', makeDump()]]);

  await assert.rejects(
    () => extractor.extractDumps(zip, 'upload.zip', 'zip'),
    /unsafe path/i
  );
});

test('invalid dumps are skipped while valid ones survive', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor();
  const garbage = randomBytes(64 * 1024); // right size, wrong magic
  const zip = await makeZip([
    ['garbage.dmp', garbage],
    ['good.dmp', makeDump()]
  ]);

  const dumps = await extractor.extractDumps(zip, 'upload.zip', 'zip');
  assert.equal(dumps.length, 1);
  assert.equal(dumps[0].fileName, 'good.dmp');
});

test('a dump larger than the per-file cap is rejected after extraction', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor({ maxRawFileSize: 32 * 1024 });
  const zip = await makeZip([['big.dmp', makeDump(64 * 1024)]]);

  await assert.rejects(
    () => extractor.extractDumps(zip, 'upload.zip', 'zip'),
    /too large/i
  );
});

test('compression bombs are rejected from the listing before any expansion', { skip: !sevenZipAvailable() }, async () => {
  const extractor = makeExtractor({ maxCompressionRatio: 10 });
  // ~5MB of zeros compresses to a few KB: ratio far above 10.
  const zip = await makeZip([['zeros.dmp', Buffer.alloc(5 * 1024 * 1024, 0)]]);

  await assert.rejects(
    () => extractor.extractDumps(zip, 'upload.zip', 'zip'),
    /archive bomb/i
  );
});

test('rar listings with symlink entries are rejected via bsdtar output', async () => {
  // bsdtar is not installed in this environment; stub the process runner with
  // realistic `bsdtar -tvf` output to pin the symlink guard.
  const listing = [
    'lrwxrwxrwx  1 root root      12 Jan  1 00:00 link.dmp -> /etc/passwd',
    '-rwxrwxrwa  1 root root   65536 Jan  1 00:00 ok.dmp'
  ].join('\n');
  const paths = 'link.dmp\nok.dmp';
  const run = async (bin, args) => {
    if (args[0] === 'tvf') return { stdout: listing };
    if (args[0] === 'tf') return { stdout: paths };
    return { stdout: '' };
  };
  const extractor = makeExtractor({ run });

  await assert.rejects(
    () => extractor.extractDumps(Buffer.alloc(1024), 'upload.rar', 'rar'),
    /symbolic links/i
  );
});

test('rar listings without parseable sizes are rejected rather than trusted', async () => {
  const listing = 'drwxrwxrwx  1 root root     ??? Jan  1 00:00 weird.dmp';
  const run = async (bin, args) => (args[0] === 'tvf' ? { stdout: listing } : { stdout: 'weird.dmp' });
  const extractor = makeExtractor({ run });

  await assert.rejects(
    () => extractor.extractDumps(Buffer.alloc(1024), 'upload.rar', 'rar'),
    /unable to determine uncompressed size/i
  );
});

test('a missing extractor binary keeps its spawn code so callers report a 5xx', async () => {
  const run = async () => {
    throw Object.assign(new Error('spawn 7z ENOENT'), { code: 'ENOENT' });
  };
  const extractor = makeExtractor({ run });

  await assert.rejects(
    () => extractor.extractDumps(Buffer.alloc(1024), 'upload.7z', '7z'),
    error => error.code === 'ENOENT' && /Failed to read archive/.test(error.message)
  );
});

test('a bad archive (non-zero tool exit) carries no infrastructure code', async () => {
  const run = async () => {
    throw Object.assign(new Error('Command failed: 7z l'), { code: 2, stderr: 'Can not open the file as archive' });
  };
  const extractor = makeExtractor({ run });

  await assert.rejects(
    () => extractor.extractDumps(Buffer.alloc(1024), 'upload.7z', '7z'),
    error => error.code === undefined && /Failed to read archive/.test(error.message)
  );
});

// Issue #275: extraction keeps 32-bit PAGEDUMP files for the browser, and
// /api/analyze took extractedDumps[0] and rejected the whole archive when that
// one was 32-bit even if a later dump was analyzable.
function make32BitPageDump(size = 64 * 1024) {
  const buffer = randomBytes(size);
  buffer.write('PAGEDUMP', 0, 'ascii');
  return buffer;
}

test('selectAnalyzableDump picks the first dump that passes strict validation (#275)', () => {
  const dumps = [
    { fileName: 'a_old32.dmp', buffer: make32BitPageDump() },
    { fileName: 'b_mini.dmp', buffer: makeDump() }
  ];
  const selection = selectAnalyzableDump(dumps);
  assert.equal(selection.dump?.fileName, 'b_mini.dmp');
  assert.equal(selection.skipped.length, 1);
  assert.equal(selection.skipped[0].fileName, 'a_old32.dmp');
  assert.equal(selection.skipped[0].code, 'UNSUPPORTED_DUMP_TYPE');
});

// Issue #204: realpath() of a hard link stays inside the extract dir although
// its content is another file's.
test('a hard-linked entry is never returned as a dump (issue #204)', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bsod-outside-'));
  try {
    const secret = path.join(outside, 'secret.dmp');
    fs.writeFileSync(secret, makeDump());
    const run = async (_bin, args) => {
      if (args[0] !== 'x') return { stdout: 'Path = evil.dmp\nSize = 65536\n' };
      const out = args.find(arg => arg.startsWith('-o')).slice(2);
      fs.linkSync(secret, path.join(out, 'evil.dmp'));
      fs.mkdirSync(path.join(out, 'dir', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(out, 'dir', 'good.dmp'), makeDump());
      return { stdout: '' };
    };
    const dumps = await makeExtractor({ run }).extractDumps(Buffer.alloc(65536), 'u.7z', '7z');
    assert.deepEqual(dumps.map(d => d.sourcePath), ['dir/good.dmp']);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a rar listing with a hard link is rejected before extraction (issue #204)', async () => {
  const commands = [];
  const run = async (_bin, args) => {
    commands.push(args[0]);
    return { stdout: args[0] === 'tf' ? 'evil.dmp' : 'hrw-r--r--  0 0 0 0 Jan 1 00:00 evil.dmp link to other.dmp' };
  };
  await assert.rejects(makeExtractor({ run }).extractDumps(Buffer.alloc(1024), 'u.rar', 'rar'), /hard links/);
  assert.ok(!commands.includes('xf'));
});

test('selectAnalyzableDump returns the first dump\'s rejection when none passes (#275)', () => {
  const selection = selectAnalyzableDump([
    { fileName: 'one32.dmp', buffer: make32BitPageDump() },
    { fileName: 'two32.dmp', buffer: make32BitPageDump() }
  ]);
  assert.equal(selection.dump, null);
  assert.equal(selection.validation.valid, false);
  assert.equal(selection.validation.code, 'UNSUPPORTED_DUMP_TYPE');
  assert.equal(selection.skipped.length, 2);
});

for (const archiveType of ['zip', '7z']) {
  test(`a ${archiveType} with a 32-bit dump before a minidump selects the minidump (#275)`, { skip: !sevenZipAvailable() }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsod-mixed-'));
    try {
      fs.writeFileSync(path.join(dir, 'a_old32.dmp'), make32BitPageDump());
      fs.writeFileSync(path.join(dir, 'b_mini.dmp'), makeDump());
      const archivePath = path.join(dir, `mixed.${archiveType}`);
      execFileSync('7z', ['a', `-t${archiveType}`, archivePath, 'a_old32.dmp', 'b_mini.dmp'], { cwd: dir, stdio: 'ignore' });
      const dumps = await makeExtractor().extractDumps(fs.readFileSync(archivePath), `mixed.${archiveType}`, archiveType);
      assert.equal(dumps.length, 2, 'extraction keeps the 32-bit dump for the browser path');
      const selection = selectAnalyzableDump(dumps);
      assert.equal(selection.dump?.fileName, 'b_mini.dmp');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('folders do not use up the file limit, but are bounded', { skip: !sevenZipAvailable() }, async () => {
  const zipWith = async (folders, files) => {
    const zip = new JSZip();
    for (let i = 0; i < folders; i += 1) zip.folder(`folder${i}`);
    for (let i = 0; i < files; i += 1) zip.file(`folder${i}/d.dmp`, makeDump());
    return zip.generateAsync({ type: 'nodebuffer' });
  };
  const dumps = await makeExtractor({ maxFileCount: 3 }).extractDumps(await zipWith(5, 3), 'a.zip', 'zip');
  assert.equal(dumps.length, 3);
  await assert.rejects(async () => makeExtractor({ maxFileCount: 3 }).extractDumps(await zipWith(5, 4), 'a.zip', 'zip'), /too many files/);
  await assert.rejects(async () => makeExtractor({ maxFileCount: 3 }).extractDumps(await zipWith(31, 1), 'a.zip', 'zip'), /too many folders/);
});

test('a 7z archive with folders is counted the same way', { skip: !sevenZipAvailable() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsod-7z-folders-'));
  try {
    for (const name of ['a', 'b', 'c']) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'd.dmp'), makeDump());
    }
    execFileSync('7z', ['a', 'x.7z', 'a', 'b', 'c'], { cwd: dir, stdio: 'ignore' });
    const dumps = await makeExtractor({ maxFileCount: 3 }).extractDumps(fs.readFileSync(path.join(dir, 'x.7z')), 'x.7z', '7z');
    assert.equal(dumps.length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rar folders do not use up the file limit', async () => {
  const run = async (_bin, args) => {
    if (args[0] === 'tvf') return { stdout: ['drwxr-xr-x  0 0 0 0 Jan 1 00:00 a/', 'drwxr-xr-x  0 0 0 0 Jan 1 00:00 b/', '-rw-r--r--  0 0 0 4096 Jan 1 00:00 a/x.dmp'].join('\n') };
    if (args[0] === 'tf') return { stdout: 'a/\nb/\na/x.dmp' };
    return { stdout: '' };
  };
  assert.deepEqual(await makeExtractor({ run, maxFileCount: 1 }).extractDumps(Buffer.alloc(1024), 'u.rar', 'rar'), []);
});

test('7z structural parser rejects symlinks, hardlinks, FIFOs, encrypted entries, and missing sizes, and passes -p -bb0 (#446)', async () => {
  const seenArgs = [];
  const listWith = stdout => makeExtractor({
    run: async (_bin, args) => {
      seenArgs.push(args);
      return { stdout: `----------\n${stdout}` };
    }
  }).extractDumps(Buffer.alloc(1024), 'bad.7z', '7z');

  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nSymbolic Link = /etc/passwd\n'), /special file|symbolic/i);
  assert.ok(seenArgs[0].includes('-p') && seenArgs[0].includes('-bb0'), `7z listing args: ${seenArgs[0]}`);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nHard Link = other.dmp\n'), /special file|hard/i);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nMode = lrwxrwxrwx\n'), /special file|symbolic/i);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nMode = prw-r--r--\n'), /special file/i);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nAttributes = L\n'), /special file|symbolic/i);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = 4096\nEncrypted = +\n'), /password|encrypted/i);
  await assert.rejects(() => listWith('Path = a.dmp\nFolder = -\n'), /uncompressed size/i);
  await assert.rejects(() => listWith('Path = a.dmp\nSize = nope\n'), /uncompressed size/i);
});

test('streaming extraction kills child with SIGKILL when actual inflated bytes exceed cap (#446)', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const killedSignals = [];
  const run = async () => ({
    stdout: '----------\nPath = liar.dmp\nSize = 8192\nFolder = -\n'
  });
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = sig => {
      killedSignals.push(sig);
      child.stdout.destroy();
      queueMicrotask(() => child.emit('close', null, sig));
      return true;
    };
    queueMicrotask(() => {
      // Header claimed 8 KB, stream actually writes 64 KB (> 16 KB cap).
      child.stdout.write(Buffer.alloc(32 * 1024, 0x41));
      child.stdout.write(Buffer.alloc(32 * 1024, 0x42));
    });
    return child;
  };
  const extractor = makeExtractor({ maxRawFileSize: 16 * 1024, maxExtractedSize: 16 * 1024, run, spawnImpl });
  await assert.rejects(
    () => extractor.extractDumps(Buffer.alloc(1024), 'liar.7z', '7z'),
    /too large|exceeds/i
  );
  assert.deepEqual(killedSignals, ['SIGKILL']);
});
