// Archive → dump extraction via the bounded 7z/bsdtar path (issues #76, #446).
//
// Every supported format — including .zip — goes through "list first, then
// stream matched dump entries with a live byte cap": listed sizes, entry
// counts, special file types (symlinks, hardlinks, FIFOs, devices), and the
// compression ratio are checked against the archive metadata BEFORE any
// expansion, and each matched dump entry is streamed via stdout with a running
// byte counter that kills the child process immediately on overflow so a lying
// archive header cannot fill /tmp or the Node heap. Extracted from server.js
// with injectable limits and process runners so tests can exercise it directly.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';

import {
  sanitizeUploadFileName,
  validatePathEntry,
  validateUploadedBuffer
} from '../shared/ingestPolicy.js';

const execFileAsync = promisify(execFile);
const UNIX_MODE_RE = /^[dlhpbc-][rwxstST-]{9}$/;
const WINDOWS_ATTR_RE = /^[A-Z_]+$/;

// Pick the dump /api/analyze submits from an archive's extracted dumps
// (issue #275): extraction keeps 32-bit PAGEDUMP files for the browser's local
// parser, so the first entry may be one WinDBG cannot analyze. Returns the
// first dump that passes the strict upload validation, the entries skipped on
// the way (with why), and, when none passes, the first dump's rejection.
export function selectAnalyzableDump(dumps, validate = (buffer, fileName) =>
  validateUploadedBuffer(buffer, fileName, { allowArchives: false })) {
  const skipped = [];
  let firstRejection = null;
  for (const dump of dumps || []) {
    const fileName = sanitizeUploadFileName(dump.fileName);
    const validation = validate(dump.buffer, fileName);
    if (validation.valid) return { dump, validation, skipped };
    firstRejection ||= validation;
    skipped.push({ fileName, code: validation.code || 'INVALID_DUMP', error: validation.error });
  }
  return { dump: null, validation: firstRejection, skipped };
}

// Wraps a 7z/bsdtar failure in a user-facing message while keeping a spawn
// error's string code (ENOENT for a missing binary, EACCES, ...): callers
// tell infrastructure faults (5xx) from bad archives (4xx) by that code, and
// a bare `new Error(...)` reported a missing binary as the client's fault.
// A non-zero exit carries a numeric code, which stays dropped.
function toolError(message, err) {
  const wrapped = new Error(message);
  if (typeof err?.code === 'string') wrapped.code = err.code;
  return wrapped;
}

function assertSafeUnixMode(modeChar) {
  if (modeChar === 'l') {
    throw new Error('Archive contains symbolic links, which are not supported');
  }
  if (modeChar === 'h') {
    throw new Error('Archive contains hard links, which are not supported');
  }
  if (modeChar === 'p' || modeChar === 'b' || modeChar === 'c') {
    throw new Error('Archive contains unsupported special file entries');
  }
}

function parse7zEntryBlocks(listing, archivePath) {
  const separator = /^-{10,}$/m.exec(listing);
  const body = separator ? listing.slice(separator.index + separator[0].length) : listing;
  const archiveBase = path.basename(archivePath);
  const blocks = body.split(/\r?\n\r?\n/);
  const files = [];
  let totalListedSize = 0;
  let fileCount = 0;
  let folderCount = 0;

  for (const block of blocks) {
    const fields = new Map();
    for (const line of block.split(/\r?\n/)) {
      const idx = line.indexOf(' = ');
      if (idx > 0) {
        fields.set(line.slice(0, idx).trim(), line.slice(idx + 3));
      } else if (line.endsWith(' =')) {
        fields.set(line.slice(0, -2).trim(), '');
      }
    }
    const entryPath = fields.get('Path');
    if (entryPath === undefined) continue;
    if (entryPath === archivePath || entryPath === archiveBase) continue;

    if (!validatePathEntry(entryPath)) {
      throw new Error('Archive contains an unsafe path');
    }
    if (fields.get('Encrypted') === '+') {
      throw new Error('Password-protected archives are not supported');
    }
    if (fields.get('Symbolic Link')) {
      throw new Error('Archive contains symbolic links, which are not supported');
    }
    if (fields.get('Hard Link')) {
      throw new Error('Archive contains hard links, which are not supported');
    }

    const mode = (fields.get('Mode') || '').trim();
    if (mode) {
      assertSafeUnixMode(mode[0]);
    }

    const attributes = (fields.get('Attributes') || '').trim();
    let isFolder = fields.get('Folder') === '+' || mode.startsWith('d');
    if (attributes) {
      for (const token of attributes.split(/\s+/)) {
        if (UNIX_MODE_RE.test(token)) {
          assertSafeUnixMode(token[0]);
          if (token[0] === 'd') isFolder = true;
        } else if (WINDOWS_ATTR_RE.test(token)) {
          if (token.includes('L')) {
            throw new Error('Archive contains symbolic links, which are not supported');
          }
          if (token.includes('D')) isFolder = true;
        }
      }
    }

    if (isFolder) {
      folderCount++;
      continue;
    }

    const sizeRaw = (fields.get('Size') || '').trim();
    if (!/^\d+$/.test(sizeRaw)) {
      throw new Error('Failed to read archive: unable to determine uncompressed size');
    }
    const size = Number.parseInt(sizeRaw, 10);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('Failed to read archive: unable to determine uncompressed size');
    }
    totalListedSize += size;
    fileCount++;
    files.push({ entryPath, size });
  }

  return { files, totalListedSize, fileCount, folderCount };
}

export function createArchiveDumpExtractor({
  maxRawFileSize,
  maxExtractedSize,
  maxFileCount,
  maxCompressionRatio,
  run,
  spawnImpl = spawn,
  fsImpl = fs
} = {}) {
  const DUMP_EXTENSIONS = ['.dmp', '.mdmp', '.hdmp', '.kdmp'];
  const runner = run || execFileAsync;
  // Use streaming stdout extraction by default (or whenever a custom spawnImpl
  // is injected). Fall back to disk extraction + lstat walk only when a caller
  // injects a custom `run` mock (without a custom `spawnImpl`) to exercise
  // post-extraction disk guards.
  const useStreamingExtract = !run || spawnImpl !== spawn;

  function isDumpPath(entryPath) {
    const lower = String(entryPath || '').toLowerCase();
    return DUMP_EXTENSIONS.some(ext => lower.endsWith(ext));
  }

  async function listVia7z(archivePath) {
    let listOutput;
    try {
      listOutput = await runner('7z', ['l', '-slt', '-p', '-bb0', archivePath], {
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024
      });
    } catch (err) {
      if (err?.stderr && /Wrong password|Cannot open encrypted archive/i.test(err.stderr)) {
        throw new Error('Password-protected archives are not supported');
      }
      throw toolError(`Failed to read archive: ${err?.message || err}`, err);
    }
    return listOutput.stdout;
  }

  async function extractVia7z(archivePath, extractDir) {
    try {
      await runner('7z', ['x', `-o${extractDir}`, '-y', '-p', '-bb0', archivePath], { timeout: 30000 });
    } catch (err) {
      if (err?.stderr && /Wrong password|Cannot open encrypted archive/i.test(err.stderr)) {
        throw new Error('Password-protected archives are not supported');
      }
      throw toolError(`Failed to extract archive: ${err?.message || err}`, err);
    }
  }

  function streamEntryBytes(bin, args, { maxBytes, timeoutMs = 30000, overflowMessage, label = 'archive' }) {
    return new Promise((resolve, reject) => {
      const child = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      let totalBytes = 0;
      let stderr = '';
      let settled = false;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(value);
      };

      const abortChild = (err) => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        chunks.length = 0;
        child.stdout?.destroy?.();
        finish(err);
      };

      const timer = setTimeout(() => {
        abortChild(new Error(`Timed out extracting ${label}`));
      }, timeoutMs);

      child.stdout.on('data', chunk => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          abortChild(new Error(overflowMessage));
          return;
        }
        chunks.push(chunk);
      });

      child.stderr.on('data', chunk => {
        if (stderr.length < 4096) {
          stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
        }
      });

      child.on('error', err => {
        finish(toolError(`Failed to extract ${label}: ${err?.message || err}`, err));
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        if (code !== 0) {
          if (/Wrong password|password|encrypted/i.test(stderr)) {
            finish(new Error('Password-protected archives are not supported'));
            return;
          }
          finish(toolError(`Failed to extract ${label}: exited with ${signal || code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`, { code }));
          return;
        }
        finish(null, Buffer.concat(chunks, totalBytes));
      });
    });
  }

  // Folders do not count toward the file limit, but they are not free either.
  const maxFolderCount = maxFileCount * 10;

  function checkListedBounds(totalListedSize, fileCount, compressedSize, folderCount) {
    if (totalListedSize > maxExtractedSize) {
      throw new Error(`Archive too large when extracted (${(totalListedSize / 1024 / 1024).toFixed(1)}MB). Maximum is ${(maxExtractedSize / 1024 / 1024).toFixed(0)}MB.`);
    }
    if (fileCount > maxFileCount) {
      throw new Error(`Archive contains too many files (${fileCount}). Maximum is ${maxFileCount}.`);
    }
    if (folderCount > maxFolderCount) {
      throw new Error(`Archive contains too many folders (${folderCount}). Maximum is ${maxFolderCount}.`);
    }
    if (compressedSize > 0 && totalListedSize / compressedSize > maxCompressionRatio) {
      throw new Error('Archive compression ratio too high — possible archive bomb');
    }
  }

  async function streamMatchedDumps(entries, { bin, argsFor, label }) {
    const results = [];
    let dumpCount = 0;
    let dumpBytes = 0;

    for (const entry of entries) {
      if (!isDumpPath(entry.entryPath)) continue;
      if (dumpCount >= maxFileCount) {
        throw new Error(`Archive contains too many dump files. Maximum is ${maxFileCount}.`);
      }
      if (Number.isFinite(entry.size) && entry.size > maxRawFileSize) {
        throw new Error(`Extracted dump is too large (${(entry.size / 1024 / 1024).toFixed(1)}MB). Maximum is ${(maxRawFileSize / 1024 / 1024).toFixed(0)}MB.`);
      }
      if (Number.isFinite(entry.size) && dumpBytes + entry.size > maxExtractedSize) {
        throw new Error(`Extracted dumps exceed ${(maxExtractedSize / 1024 / 1024).toFixed(0)}MB.`);
      }

      const remainingBudget = maxExtractedSize - dumpBytes;
      const entryMaxBytes = Math.min(maxRawFileSize, remainingBudget);
      const overflowMessage = entryMaxBytes === maxRawFileSize
        ? `Extracted dump is too large. Maximum is ${(maxRawFileSize / 1024 / 1024).toFixed(0)}MB.`
        : `Extracted dumps exceed ${(maxExtractedSize / 1024 / 1024).toFixed(0)}MB.`;

      const content = await streamEntryBytes(bin, argsFor(entry.entryPath), {
        maxBytes: entryMaxBytes,
        overflowMessage,
        label
      });
      dumpCount++;
      dumpBytes += content.length;

      const sourcePath = entry.entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
      const fileName = sanitizeUploadFileName(path.posix.basename(sourcePath));
      // Keep 32-bit dumps for the browser's local parser; /api/analyze
      // re-validates the chosen dump against what WinDBG accepts.
      const validation = validateUploadedBuffer(content, fileName, { allowArchives: false, allow32BitKernelDumps: true });
      if (!validation.valid) {
        console.warn('[Archive] Invalid dump skipped:', validation.error);
        continue;
      }
      results.push({
        fileName,
        sourcePath,
        buffer: content
      });
    }

    return results;
  }

  async function listAndExtractWith7z(buffer, archivePath, extractDir) {
    const listing = await listVia7z(archivePath);
    const { files, totalListedSize, fileCount, folderCount } = parse7zEntryBlocks(listing, archivePath);
    checkListedBounds(totalListedSize, fileCount, buffer.length, folderCount);

    if (useStreamingExtract) {
      return streamMatchedDumps(files, {
        bin: '7z',
        argsFor: entryPath => ['e', '-so', '-p', '-bb0', '-spd', '--', archivePath, entryPath],
        label: 'archive'
      });
    }

    await extractVia7z(archivePath, extractDir);
    const results = [];
    await collectDumpFiles(extractDir, results);
    return results;
  }

  async function listAndExtractWithBsdtar(buffer, archivePath, extractDir) {
    // bsdtar for RAR (Alpine's 7zip lacks the RAR codec). The verbose listing
    // exposes each entry's uncompressed size, allowing bomb rejection before
    // any expanded data is streamed or written.
    let listOutput;
    try {
      listOutput = await runner('bsdtar', ['tvf', archivePath], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    } catch (err) {
      if (err?.stderr && /password|encrypted/i.test(err.stderr)) {
        throw new Error('Password-protected archives are not supported');
      }
      throw toolError(`Failed to read RAR archive: ${err?.stderr || err?.message || err}`, err);
    }

    let pathOutput;
    try {
      pathOutput = await runner('bsdtar', ['tf', archivePath], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    } catch (err) {
      throw toolError(`Failed to read RAR archive paths: ${err?.stderr || err?.message || err}`, err);
    }
    const listedPaths = pathOutput.stdout.split(/\r?\n/).filter(Boolean);
    for (const entryPath of listedPaths) {
      if (!validatePathEntry(entryPath)) {
        throw new Error('Archive contains an unsafe path');
      }
    }

    const fileList = listOutput.stdout.split(/\r?\n/).filter(f => f.length > 0);
    let totalListedSize = 0;
    let folderCount = 0;
    const files = [];
    for (let i = 0; i < fileList.length; i++) {
      const line = fileList[i];
      const trimmed = line.trimStart();
      if (trimmed) assertSafeUnixMode(trimmed[0]);
      const columns = trimmed.split(/\s+/);
      // Expected bsdtar -tvf shape: mode links owner group size date... name
      const sizeRaw = columns[4];
      if (!sizeRaw || !/^\d+$/.test(sizeRaw)) {
        throw new Error('Failed to read RAR archive: unable to determine uncompressed size');
      }
      const size = Number.parseInt(sizeRaw, 10);
      totalListedSize += size;
      if (trimmed.startsWith('d')) {
        folderCount++;
      } else if (listedPaths[i]) {
        files.push({ entryPath: listedPaths[i], size });
      }
    }

    checkListedBounds(totalListedSize, fileList.length - folderCount, buffer.length, folderCount);

    if (useStreamingExtract) {
      return streamMatchedDumps(files, {
        bin: 'bsdtar',
        argsFor: entryPath => ['-xOf', archivePath, '--', entryPath],
        label: 'RAR archive'
      });
    }

    try {
      await runner('bsdtar', ['xf', archivePath, '-C', extractDir], { timeout: 30000 });
    } catch (err) {
      if (err?.stderr && /password|encrypted/i.test(err.stderr)) {
        throw new Error('Password-protected archives are not supported');
      }
      throw toolError(`Failed to extract RAR archive: ${err?.stderr || err?.message || err}`, err);
    }
    const results = [];
    await collectDumpFiles(extractDir, results);
    return results;
  }

  // Post-extraction walk (disk path): verify what actually landed on disk.
  // lstat() avoids following symlinks and rejects FIFOs/devices, and realpath()
  // bounds every file to the extract dir. Uses fs.promises when available.
  async function collectDumpFiles(extractDir, results) {
    const fsp = fsImpl.promises;
    const realpath = p => (fsp?.realpath ? fsp.realpath(p) : Promise.resolve(fsImpl.realpathSync(p)));
    const readdir = (p, opts) => (fsp?.readdir ? fsp.readdir(p, opts) : Promise.resolve(fsImpl.readdirSync(p, opts)));
    const lstatFn = p => (fsp?.lstat ? fsp.lstat(p) : Promise.resolve(fsImpl.lstatSync(p)));
    const readFile = p => (fsp?.readFile ? fsp.readFile(p) : Promise.resolve(fsImpl.readFileSync(p)));

    const realExtractDir = await realpath(extractDir);
    let dumpCount = 0;
    let dumpBytes = 0;

    async function walk(dir) {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        const lstat = await lstatFn(fullPath);
        if (lstat.isSymbolicLink()) {
          console.warn('[Archive] Symlink entry rejected:', fullPath);
          continue;
        }
        // A hard link can name a file outside the extract dir, and realpath()
        // cannot tell. Directories always have more than one link.
        if (lstat.isFile() && lstat.nlink > 1) {
          console.warn('[Archive] Hard-linked entry rejected:', fullPath);
          continue;
        }

        const realPath = await realpath(fullPath);
        if (realPath !== realExtractDir && !realPath.startsWith(realExtractDir + path.sep)) {
          console.warn('[Archive] Path traversal detected, skipping:', fullPath);
          continue;
        }
        if (lstat.isDirectory()) {
          await walk(fullPath);
          continue;
        }
        if (!lstat.isFile()) {
          console.warn('[Archive] Non-regular entry rejected:', fullPath);
          continue;
        }
        if (DUMP_EXTENSIONS.some(ext => entry.name.toLowerCase().endsWith(ext))) {
          if (dumpCount >= maxFileCount) {
            throw new Error(`Archive contains too many dump files. Maximum is ${maxFileCount}.`);
          }
          if (lstat.size > maxRawFileSize) {
            throw new Error(`Extracted dump is too large (${(lstat.size / 1024 / 1024).toFixed(1)}MB). Maximum is ${(maxRawFileSize / 1024 / 1024).toFixed(0)}MB.`);
          }
          if (dumpBytes + lstat.size > maxExtractedSize) {
            throw new Error(`Extracted dumps exceed ${(maxExtractedSize / 1024 / 1024).toFixed(0)}MB.`);
          }
          const content = await readFile(fullPath);
          dumpCount++;
          dumpBytes += content.length;
          const sourcePath = path.relative(extractDir, fullPath).replace(/\\/g, '/');
          const fileName = sanitizeUploadFileName(entry.name);
          // Keep 32-bit dumps for the browser's local parser; /api/analyze
          // re-validates the chosen dump against what WinDBG accepts.
          const validation = validateUploadedBuffer(content, fileName, { allowArchives: false, allow32BitKernelDumps: true });
          if (!validation.valid) {
            console.warn('[Archive] Invalid dump skipped:', validation.error);
            continue;
          }
          results.push({
            fileName,
            sourcePath,
            buffer: content
          });
        }
      }
    }

    await walk(extractDir);
  }

  // archiveType: 'zip' and '7z' share the 7z tooling; 'rar' uses bsdtar.
  async function extractDumps(buffer, originalName, archiveType) {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bsod-extract-'));
    const archivePath = path.join(tmpDir, `archive.${archiveType}`);
    const extractDir = path.join(tmpDir, 'out');

    try {
      await fs.promises.writeFile(archivePath, buffer);
      if (!useStreamingExtract) {
        await fs.promises.mkdir(extractDir);
      }

      if (archiveType === 'rar') {
        return await listAndExtractWithBsdtar(buffer, archivePath, extractDir);
      }
      return await listAndExtractWith7z(buffer, archivePath, extractDir);
    } finally {
      try {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.error('[Archive] Cleanup error:', cleanupErr.message);
      }
    }
  }

  return { extractDumps };
}
