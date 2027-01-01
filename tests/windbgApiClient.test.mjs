import test from 'node:test';
import assert from 'node:assert/strict';
import { assertScalesLinearly } from './helpers/linearTime.mjs';
import {
  extractFullAnalyzeOutput,
  extractRelevantWinDbgSignal,
  extractRelevantWinDbgSignalText,
  extractWinDbgAnalysisText,
  extractWinDbgAnalysisPackage,
  getWinDbgJob,
  isTransientUpstreamStatus,
  mapWinDbgJobStatus,
  normalizeWinDbgApiBaseUrl,
  submitWinDbgJob,
  toLegacyWinDbgStatusResponse,
  WINDBG_JOB_ERROR_GENERIC_MESSAGE,
  WINDBG_JOB_ERROR_MESSAGES,
  winDbgJobErrorLogFields
} from '../shared/windbgApiClient.js';

// A minimal `!analyze -v` body with the fields the extractor cares about.
const ANALYZE_V = [
  'IRQL_NOT_LESS_OR_EQUAL (a)',
  'BUGCHECK_CODE:  a',
  'BUGCHECK_P1: 29c9a2',
  'SYMBOL_NAME:  nt!KiExecuteAllDpcs+8ca',
  'MODULE_NAME: nt',
  'IMAGE_NAME:  ntkrnlmp.exe',
  'FAILURE_BUCKET_ID:  AV_nt!KiExecuteAllDpcs'
].join('\n');

test('WinDBG API base URL normalizes to the new production host', () => {
  assert.equal(normalizeWinDbgApiBaseUrl(), 'https://windbg-api.stack-tech.net');
  assert.equal(normalizeWinDbgApiBaseUrl('https://windbg-api.stack-tech.net/'), 'https://windbg-api.stack-tech.net');
  assert.equal(normalizeWinDbgApiBaseUrl('windbg-api.stack-tech.net'), 'https://windbg-api.stack-tech.net');
  assert.equal(normalizeWinDbgApiBaseUrl('https://windbg-api.stack-tech.net/api/v1'), 'https://windbg-api.stack-tech.net');
});

test('WinDBG submit posts multipart upload to /api/v1/jobs with server-side key header', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ job_id: 'WF-test-123', status: 'queued' }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const result = await submitWinDbgJob({
    baseUrl: 'https://windbg-api.stack-tech.net/',
    apiKey: 'test-token',
    fileBuffer: Buffer.from('MDMP'),
    fileName: 'mini.dmp',
    fetchImpl
  });

  assert.equal(result.job_id, 'WF-test-123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://windbg-api.stack-tech.net/api/v1/jobs');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['X-API-Key'], 'test-token');
  assert.ok(calls[0].options.body instanceof Blob);
  assert.match(calls[0].options.headers['Content-Type'], /^multipart\/form-data; boundary=----windbg-/);
  assert.ok(Number(calls[0].options.headers['Content-Length']) > Buffer.byteLength('MDMP'));
});

function submitWith(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const next = responses[Math.min(calls.length, responses.length) - 1];
    if (next instanceof Error) throw next;
    return next();
  };
  const run = () => submitWinDbgJob({
    baseUrl: 'https://windbg-api.stack-tech.net/',
    apiKey: 'test-token',
    fileBuffer: Buffer.from('MDMP'),
    fileName: 'mini.dmp',
    fetchImpl
  });
  return { calls, run };
}

const accepted = () => new Response(JSON.stringify({ job_id: 'WF-retry-123', status: 'queued' }), {
  status: 202,
  headers: { 'Content-Type': 'application/json' }
});
const failing = (status, headers = {}) => () => new Response('<html>upstream</html>', {
  status,
  headers: { 'Content-Type': 'text/html', ...headers }
});
const connectionRefused = () => Object.assign(new TypeError('fetch failed'), {
  cause: Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:443'), { code: 'ECONNREFUSED' })
});

test('WinDBG submit retries only failures that guarantee no job was created', async () => {
  for (const first of [failing(429), failing(503, { 'Retry-After': '1' }), connectionRefused()]) {
    const { calls, run } = submitWith([first, accepted]);
    const result = await run();
    assert.equal(result.job_id, 'WF-retry-123');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].options.body instanceof Blob);
    assert.ok(calls[1].options.body instanceof Blob);
    assert.notEqual(calls[0].options.headers['Content-Type'], calls[1].options.headers['Content-Type']);
  }
});

test('WinDBG submit does not retry ambiguous gateway failures (issue #140)', async () => {
  // These can arrive after the origin accepted the upload; with no
  // idempotency key a retry would queue a second job for the same dump.
  for (const status of [502, 503, 504, 520, 522, 524, 530]) {
    const { calls, run } = submitWith([failing(status), accepted]);
    await assert.rejects(run(), error => error?.code === 'WINDBG_UPSTREAM_ERROR' && error?.upstreamStatus === status);
    assert.equal(calls.length, 1, `status ${status} must not be retried`);
  }
  const reset = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
  });
  const { calls, run } = submitWith([reset, accepted]);
  await assert.rejects(run());
  assert.equal(calls.length, 1, 'a reset mid-request is ambiguous too');
});

// Issue #340: a 429 for an exhausted per-key quota (or with a long
// Retry-After) cannot clear before the re-POST, so it is not re-sent.
const tooMany = (body, headers = {}) => () => new Response(
  typeof body === 'string' ? body : JSON.stringify(body),
  { status: 429, headers: { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', ...headers } }
);

test('WinDBG submit does not re-POST a 429 that cannot clear within seconds (#340)', async () => {
  const cases = [
    tooMany('Rate limit exceeded for this API key'),
    tooMany({ message: 'Rate limit exceeded for this API key' }),
    tooMany({ message: 'Too many requests', error_code: 'RATE_LIMITED' }),
    tooMany({ message: 'Queue full', code: 'QUEUE_FULL' }, { 'Retry-After': '60' }),
    tooMany('<html>upstream</html>', { 'Retry-After': '120' })
  ];
  for (const first of cases) {
    const { calls, run } = submitWith([first, accepted]);
    await assert.rejects(run(), error => error?.upstreamStatus === 429);
    assert.equal(calls.length, 1);
  }
  const { run } = submitWith([tooMany({ message: 'nope', error_code: 'RATE_LIMITED' })]);
  await assert.rejects(run(), error => error?.upstreamCode === 'RATE_LIMITED');
});

test('WinDBG submit re-POSTs a queue-full 429 and waits its short Retry-After (#340)', async () => {
  for (const first of [tooMany({ message: 'Queue full', code: 'QUEUE_FULL' }), tooMany({ message: 'Queue full' })]) {
    const { calls, run } = submitWith([first, accepted]);
    assert.equal((await run()).job_id, 'WF-retry-123');
    assert.equal(calls.length, 2);
  }
  const { calls, run } = submitWith([tooMany({ message: 'Queue full', error_code: 'QUEUE_FULL' }, { 'Retry-After': '2' }), accepted]);
  const started = Date.now();
  assert.equal((await run()).job_id, 'WF-retry-123');
  assert.equal(calls.length, 2);
  assert.ok(Date.now() - started >= 1900, `waited ${Date.now() - started} ms`);
});

// Issue #335: Cloudflare's 521/523/525/526 mean the request never reached
// WinDbg-API, so a re-POST cannot queue a second job.
test('WinDBG submit retries Cloudflare origin-not-reached statuses once (#335)', async () => {
  for (const status of [521, 523, 525, 526]) {
    const { calls, run } = submitWith([failing(status), accepted]);
    const result = await run();
    assert.equal(result.job_id, 'WF-retry-123', `status ${status}`);
    assert.equal(calls.length, 2, `status ${status}`);
  }
});

test('WinDBG status poll retries every Cloudflare origin-not-reached status (#335)', async () => {
  for (const status of [520, 521, 522, 523, 524, 525, 526]) {
    assert.equal(isTransientUpstreamStatus(status), true, `status ${status}`);
  }
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls < 3 ? failing(521)() : new Response(JSON.stringify({ job_id: 'WF-1', status: 'queued' }), { status: 200 });
  };
  const job = await getWinDbgJob({ baseUrl: 'https://x', apiKey: 'k', jobId: 'WF-1', fetchImpl });
  assert.equal(job.job_id, 'WF-1');
  assert.equal(calls, 3);
});

test('a status-only poll asks for the job without its result, on every attempt; other reads do not (#437)', async () => {
  const urls = [];
  const answers = [502, 200, 200];
  const fetchImpl = async url => {
    urls.push(String(url));
    return new Response(JSON.stringify({ job_id: 'WF-1', status: 'running' }), { status: answers.shift() });
  };
  const job = await getWinDbgJob({ baseUrl: 'https://x', apiKey: 'k', jobId: 'WF-1', statusOnly: true, fetchImpl });
  assert.equal(job.status, 'running');
  await getWinDbgJob({ baseUrl: 'https://x', apiKey: 'k', jobId: 'WF-1', fetchImpl });
  assert.deepEqual(urls, [
    'https://x/api/v1/jobs/WF-1?view=status',
    'https://x/api/v1/jobs/WF-1?view=status',
    'https://x/api/v1/jobs/WF-1'
  ]);
});

test('WinDBG submit can disable retries for a non-idempotent durable handoff', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response('<html>origin timeout</html>', {
      status: 524,
      headers: { 'Content-Type': 'text/html' }
    });
  };

  await assert.rejects(
    submitWinDbgJob({
      baseUrl: 'https://windbg-api.stack-tech.net/',
      apiKey: 'test-token',
      fileBuffer: Buffer.from('MDMP'),
      fileName: 'mini.dmp',
      maxAttempts: 1,
      fetchImpl
    }),
    error => error?.code === 'WINDBG_UPSTREAM_ERROR' && error?.upstreamStatus === 524
  );
  assert.equal(calls, 1);
});

test('WinDBG job status maps to the legacy browser contract', () => {
  assert.equal(mapWinDbgJobStatus('queued'), 'pending');
  assert.equal(mapWinDbgJobStatus('validating'), 'processing');
  assert.equal(mapWinDbgJobStatus('running'), 'processing');
  assert.equal(mapWinDbgJobStatus('complete'), 'completed');
  assert.equal(mapWinDbgJobStatus('timed_out'), 'failed');

  const response = toLegacyWinDbgStatusResponse({
    status: 'complete',
    submitted_at: '2026-06-19T20:00:00Z',
    started_at: '2026-06-19T20:00:05Z',
    completed_at: '2026-06-19T20:00:15Z'
  }, 'abc12345');

  assert.equal(response.success, true);
  assert.equal(response.data.uid, 'abc12345');
  assert.equal(response.data.status, 'completed');
  assert.equal(response.data.analysis_available, true);
  assert.equal(response.data.processing_time_seconds, 10);
});

test('WinDBG analysis extraction preserves stdout and command sections', () => {
  assert.equal(extractWinDbgAnalysisText({
    result: {
      stdout: 'raw cdb output',
      sections: { analyze: 'section output' }
    }
  }), 'raw cdb output\n\n===== analyze =====\nsection output');

  assert.equal(extractWinDbgAnalysisText({
    result: {
      stdout: 'raw cdb output',
      STEP_10_drivers: 'driver command output',
      STEP_11_vm: ['vm line 1', 'vm line 2']
    }
  }), 'raw cdb output\n\n===== STEP_10_drivers =====\ndriver command output\n\n===== STEP_11_vm =====\nvm line 1\nvm line 2');

  assert.equal(extractWinDbgAnalysisText({
    result: {
      sections: {
        analyze: '!analyze output',
        lm: 'module output'
      }
    }
  }), '===== analyze =====\n!analyze output\n\n===== lm =====\nmodule output');
});

// A kernel and a user-mode result as the server stores them: stdout is the
// whole debugger output and the sections are cut from it, without headers.
const BANNER = title => [
  '*'.repeat(79), `*${' '.repeat(77)}*`, `*                        ${title.padEnd(53)}*`, `*${' '.repeat(77)}*`, '*'.repeat(79)
].join('\n');
const resultFromSections = sections => ({
  stdout: `Loading Dump File [mini.dmp]\n${Object.values(sections).map(text => `${text}\n\n`).join('')}quit:\n`,
  stderr: '',
  sections
});
const fullResult = title => resultFromSections({
  STEP_01_vertarget: 'Windows 10 Kernel Version 26100 MP (16 procs) Free x64',
  STEP_02_analyze_v: `${BANNER(title)}\n\n${ANALYZE_V}\n\nFAILURE_ID_HASH:  {9a3c1f2e}\n\nFollowup:     MachineOwner\n---------`,
  STEP_03_kv: 'Child-SP          RetAddr\nffff8a0c`5c2f6f48 nt!KeBugCheckEx',
  STEP_04_lmv: 'start             end                 module name\nfffff800`9f800000 fffff800`a0800000   nt'
});

test('sections that stdout already contains are not repeated in the analysis text (#438)', () => {
  const result = fullResult('Bugcheck Analysis');
  assert.equal(extractWinDbgAnalysisText({ result }), result.stdout);
  // CRLF on one side only is still the same text.
  const crlf = { ...result, sections: { STEP_03_kv: result.sections.STEP_03_kv.replace(/\n/g, '\r\n') } };
  assert.equal(extractWinDbgAnalysisText({ result: crlf }), result.stdout);
});

test('a section that stdout lacks is still appended: truncated, pruned or missing stdout (#438)', () => {
  const result = fullResult('Bugcheck Analysis');
  const { STEP_03_kv: kv, STEP_04_lmv: lmv } = result.sections;
  const cut = result.stdout.slice(0, result.stdout.indexOf(kv) + 20);
  assert.equal(extractWinDbgAnalysisText({ result: { ...result, stdout: cut } }),
    `${cut}\n\n===== STEP_03_kv =====\n${kv}\n\n===== STEP_04_lmv =====\n${lmv}`);
  const all = Object.entries(result.sections).map(([name, text]) => `===== ${name} =====\n${text}`).join('\n\n');
  assert.equal(extractWinDbgAnalysisText({ result: { ...result, stdout: '[raw output removed]' } }), `[raw output removed]\n\n${all}`);
  assert.equal(extractWinDbgAnalysisText({ result: { ...result, stdout: '' } }), all);
});

test('the report still shows only the !analyze -v output when the sections are not repeated (#438)', () => {
  for (const title of ['Bugcheck Analysis', 'Exception Analysis']) {
    const result = fullResult(title);
    assert.equal(extractFullAnalyzeOutput(extractWinDbgAnalysisText({ result })), result.sections.STEP_02_analyze_v, title);
  }
});

test('WinDBG full analyze output extracts complete !analyze -v section', () => {
  const output = [
    'banner text',
    '',
    '===== STEP_04_analyze_v =====',
    'KMODE_EXCEPTION_NOT_HANDLED (1e)',
    'Arguments:',
    'Arg1: ffffffff`c0000005',
    'STACK_TEXT:',
    'fffff807`12345678 nt!KiDispatchException+0x123',
    '',
    '===== STEP_05_kv =====',
    'stack command output'
  ].join('\n');

  assert.equal(extractFullAnalyzeOutput(output), [
    'KMODE_EXCEPTION_NOT_HANDLED (1e)',
    'Arguments:',
    'Arg1: ffffffff`c0000005',
    'STACK_TEXT:',
    'fffff807`12345678 nt!KiDispatchException+0x123'
  ].join('\n'));
});

test('WinDBG full analyze output falls back to raw Bugcheck Analysis block', () => {
  const output = [
    'setup noise',
    '************* Bugcheck Analysis **************',
    'IRQL_NOT_LESS_OR_EQUAL (a)',
    'BUGCHECK_CODE: a',
    'IMAGE_NAME: ntkrnlmp.exe',
    'quit:',
    'teardown noise'
  ].join('\n');

  assert.equal(extractFullAnalyzeOutput(output), [
    '************* Bugcheck Analysis **************',
    'IRQL_NOT_LESS_OR_EQUAL (a)',
    'BUGCHECK_CODE: a',
    'IMAGE_NAME: ntkrnlmp.exe'
  ].join('\n'));
});

test('WinDBG signal extraction keeps crash facts and omits full stdout noise', () => {
  const noisyStdout = [
    '************* Preparing the environment for Debugger Extensions Gallery repositories **************',
    'ProductVersion:   103.4.3.103947305-official',
    'NatVis script successfully loaded from C:\\Debuggers\\Visualizers\\windows.natvis',
    'IRQL_NOT_LESS_OR_EQUAL (a)',
    'MODULE_NAME: nt',
    'IMAGE_NAME:  ntkrnlmp.exe'
  ].join('\n');

  const job = {
    result: {
      timed_out: false,
      exit_code: 0,
      stdout: noisyStdout,
      sections: {
        STEP_01_vertarget: 'Windows 10 Kernel Version 26100 MP (16 procs) Free x64\nSystem Uptime: 0 days 2:02:06.259',
        STEP_02_bugcheck: 'Bugcheck code 0000000A\nArguments 000000000029c9a2 0000000000000002 0000000000000000 fffff8009fa62f2a',
        STEP_04_analyze_v: [
          'IRQL_NOT_LESS_OR_EQUAL (a)',
          'An attempt was made to access a pageable address at a high IRQL.',
          'BUGCHECK_CODE:  a',
          'BUGCHECK_P1: 29c9a2',
          'BUGCHECK_P2: 2',
          'BUGCHECK_P3: 0',
          'BUGCHECK_P4: fffff8009fa62f2a',
          'PROCESS_NAME:  System',
          'SYMBOL_NAME:  nt!KiExecuteAllDpcs+8ca',
          'MODULE_NAME: nt',
          'IMAGE_NAME:  ntkrnlmp.exe',
          'IMAGE_VERSION:  10.0.26100.4061',
          'FAILURE_BUCKET_ID:  AV_nt!KiExecuteAllDpcs'
        ].join('\n'),
        STEP_09_lmv: [
          'fffff800`9f800000 fffff800`a0800000   nt       (pdb symbols)          c:\\symbols\\ntkrnlmp.pdb',
          '    Loaded symbol image file: ntkrnlmp.exe',
          '    Image path: ntkrnlmp.exe',
          '    Image name: ntkrnlmp.exe',
          '    File version:     10.0.26100.8246',
          '    Product version:  10.0.26100.8246'
        ].join('\n'),
        STEP_14_irql: 'Debugger saved IRQL for processor 0x0 -- 2 (DISPATCH_LEVEL)'
      },
      parsed: {
        target_info: {
          os_version: 'Windows 10 Kernel Version 26100',
          processor_count: 16,
          arch: 'x64',
          system_uptime: '0 days 2:02:06.259'
        },
        stack_frames: [
          {
            sp: 'fffff8003231e760',
            ret_addr: 'fffff8009fb6d956',
            symbol: ': nt!KiExecuteAllDpcs+0x8ca'
          }
        ],
        modules: [
          { name: 'nt', status: 'pdb symbols', pdb_path: 'c:\\symbols\\ntkrnlmp.pdb' },
          { name: 'nvlddmkm', status: 'deferred' },
          { name: 'symcryptk', status: 'deferred' }
        ],
        registers: {
          rip: 'fffff8009fd01c40',
          rsp: 'fffff8003231e488',
          rcx: '000000000000000a'
        },
        errors: ['ERROR: reading list head at 0xfffff800a06fa020']
      }
    }
  };

  const signal = extractRelevantWinDbgSignal(job);
  assert.equal(signal.schema, 'windbg_crash_signal_v1');
  assert.equal(signal.target.os_version, 'Windows 10 Kernel Version 26100');
  assert.equal(signal.bugcheck.code, '0xA');
  assert.deepEqual(signal.bugcheck.parameters, ['29c9a2', '2', '0', 'fffff8009fa62f2a']);
  assert.equal(signal.bugcheck.name, 'IRQL_NOT_LESS_OR_EQUAL');
  assert.equal(signal.crash.failureBucketId, 'AV_nt!KiExecuteAllDpcs');
  assert.equal(signal.crash.imageName, 'ntkrnlmp.exe');
  assert.equal(signal.crash.imageVersion, '10.0.26100.4061');
  assert.equal(signal.stackFrames.length, 1);
  assert.equal(signal.notableModules.find(module => module.name === 'nt')?.details.fileVersion, '10.0.26100.8246');
  assert.ok(signal.notableModules.some(module => module.name === 'nvlddmkm'));

  const signalText = extractRelevantWinDbgSignalText(job);
  assert.match(signalText, /IRQL_NOT_LESS_OR_EQUAL/);
  assert.doesNotMatch(signalText, /Preparing the environment/);
  assert.doesNotMatch(signalText, /103\.4\.3\.103947305/);
});

// ── Robust JSON handling: section resolution across command chains ────────────

test('signal extraction resolves !analyze -v in the USER chain (STEP_02)', () => {
  const signal = extractRelevantWinDbgSignal({
    result: { sections: { STEP_01_vertarget: 'x64', STEP_02_analyze_v: ANALYZE_V } }
  });
  assert.equal(signal.bugcheck.code, '0xA');
  assert.equal(signal.crash.failureBucketId, 'AV_nt!KiExecuteAllDpcs');
  assert.equal(signal.crash.imageName, 'ntkrnlmp.exe');
});

test('signal extraction resolves !analyze -v in the DOTNET chain (STEP_03)', () => {
  const signal = extractRelevantWinDbgSignal({
    result: { sections: { STEP_01_loadby_sos_clr: '', STEP_02_vertarget: 'x64', STEP_03_analyze_v: ANALYZE_V } }
  });
  assert.equal(signal.bugcheck.code, '0xA');
  assert.equal(signal.crash.symbolName, 'nt!KiExecuteAllDpcs+8ca');
});

test('signal extraction tolerates an array-valued section', () => {
  const signal = extractRelevantWinDbgSignal({
    result: { sections: { STEP_04_analyze_v: ANALYZE_V.split('\n') } }
  });
  assert.equal(signal.bugcheck.code, '0xA');
});

test('signal extraction treats top-level STEP outputs as command sections', () => {
  const signal = extractRelevantWinDbgSignal({
    result: {
      STEP_04_analyze_v: ANALYZE_V,
      STEP_14_irql: 'Debugger saved IRQL for processor 0x0 -- 2 (DISPATCH_LEVEL)',
      STEP_20_dpc: 'dpc is not extension gallery command\nNo export dpc found'
    }
  });
  assert.equal(signal.bugcheck.code, '0xA');
  assert.match(signal.sectionExcerpts.irql, /DISPATCH_LEVEL/);
  assert.ok(signal.debuggerWarnings.some(warning => warning.includes('STEP_20_dpc')));
});

// ── Robust JSON handling: every `result` shape ────────────────────────────────

test('result coercion handles object, JSON-string, plain text, array, and null', () => {
  // JSON-encoded string (double-encoded blob)
  const jsonString = extractRelevantWinDbgSignal({
    result: JSON.stringify({ sections: { STEP_04_analyze_v: ANALYZE_V } })
  });
  assert.equal(jsonString.bugcheck.code, '0xA');

  // plain cdb text → used as analyze text
  const plainText = extractRelevantWinDbgSignal({ result: ANALYZE_V });
  assert.equal(plainText.bugcheck.code, '0xA');

  // null / array / number never throw and yield no signal
  assert.deepEqual(extractRelevantWinDbgSignal({ result: null }), {});
  assert.deepEqual(extractRelevantWinDbgSignal({ result: [1, 2, 3] }), {});
  assert.deepEqual(extractRelevantWinDbgSignal({}), {});

  // analysis text falls back across shapes
  assert.equal(extractWinDbgAnalysisText({ result: 'raw text' }), 'raw text');
  assert.equal(extractWinDbgAnalysisText({ result: JSON.stringify({ stdout: 'hi' }) }), 'hi');
  assert.equal(extractWinDbgAnalysisText({ result: null }), '');
});

test('timed_out / exit_code are coerced from strings', () => {
  const signal = extractRelevantWinDbgSignal({
    result: { timed_out: 'true', exit_code: '-1', sections: { STEP_04_analyze_v: ANALYZE_V } }
  });
  assert.equal(signal.execution.timedOut, true);
  assert.equal(signal.execution.exitCode, -1);
});

test('malformed parsed/sections never throw', () => {
  assert.doesNotThrow(() => extractRelevantWinDbgSignal({
    result: { parsed: 'not-an-object', sections: 42, stdout: ANALYZE_V }
  }));
  const signal = extractRelevantWinDbgSignal({
    result: { parsed: 'not-an-object', sections: 42, stdout: ANALYZE_V }
  });
  assert.equal(signal.bugcheck.code, '0xA');
});

// ── Robust JSON handling: server-authoritative ai_signal (Phase 3) ────────────

test('server-provided ai_signal is preferred over local extraction', () => {
  const signal = extractRelevantWinDbgSignal({
    result: {
      ai_signal: { schema: 'windbg_crash_signal_v1', bugcheck: { code: '0xDEAD' } },
      sections: { STEP_04_analyze_v: ANALYZE_V }   // would yield 0xA locally
    }
  });
  assert.equal(signal.bugcheck.code, '0xDEAD');
});

test('malformed ai_signal falls back to local extraction', () => {
  const signal = extractRelevantWinDbgSignal({
    result: {
      ai_signal: { schema: 'something_else', junk: true },
      sections: { STEP_04_analyze_v: ANALYZE_V }
    }
  });
  assert.equal(signal.bugcheck.code, '0xA');
});

test('analysis package passes through a valid server signal', () => {
  const pkg = extractWinDbgAnalysisPackage({
    result: {
      stdout: 'raw',
      ai_signal: { schema: 'windbg_crash_signal_v1', bugcheck: { code: '0xBEEF' } }
    }
  });
  assert.equal(pkg.structured.bugcheck.code, '0xBEEF');
  assert.match(pkg.analysisSignalText, /0xBEEF/);
  assert.equal(pkg.analysisText, 'raw');
});

// ── Robust JSON handling: status + error surfacing ────────────────────────────

test('unknown upstream status maps to pending but exposes raw_status', () => {
  assert.equal(mapWinDbgJobStatus('some_new_state'), 'pending');
  const res = toLegacyWinDbgStatusResponse({ status: 'some_new_state' }, 'abc12345');
  assert.equal(res.data.status, 'pending');
  assert.equal(res.data.raw_status, 'some_new_state');
});

test('cancelled status maps to failed and surfaces a fixed message + category', () => {
  assert.equal(mapWinDbgJobStatus('cancelled'), 'failed');
  const res = toLegacyWinDbgStatusResponse(
    { status: 'failed', error: 'cdb.exe exited with code 1', error_category: 'cdb' },
    'abc12345'
  );
  assert.equal(res.data.status, 'failed');
  assert.equal(res.data.error_message, WINDBG_JOB_ERROR_MESSAGES.cdb);
  assert.equal(res.data.error_category, 'cdb');
});

test('failed job status never forwards the raw upstream job.error text (#293)', () => {
  const raw = 'C:\\symbols\\ntkrnlmp.pdb\\ABC\\ntkrnlmp.pdb: E_FAIL loading D:\\WinDbgApi\\ext\\foo.dll';
  for (const category of ['cdb', 'storage', 'worker', 'timeout', 'upload', 'watchdog', 'something_new', undefined]) {
    const res = toLegacyWinDbgStatusResponse(
      { status: 'failed', error: raw, error_category: category },
      'abc12345'
    );
    const body = JSON.stringify(res);
    assert.ok(!body.includes('ntkrnlmp'), `raw error leaked for category ${category}`);
    assert.ok(!body.includes('WinDbgApi'), `raw error leaked for category ${category}`);
    assert.equal(typeof res.data.error_message, 'string');
    assert.ok(res.data.error_message.length > 0);
    assert.equal(res.data.error_category, category);
  }
  assert.equal(
    toLegacyWinDbgStatusResponse({ status: 'failed', error: raw, error_category: 'storage' }, 'abc12345').data.error_message,
    WINDBG_JOB_ERROR_MESSAGES.storage
  );
  assert.equal(
    toLegacyWinDbgStatusResponse({ status: 'failed', error: raw, error_category: 'nope' }, 'abc12345').data.error_message,
    WINDBG_JOB_ERROR_GENERIC_MESSAGE
  );
  // A failed job with no upstream error text still gets the fixed message;
  // a running job without an error carries none.
  assert.equal(
    toLegacyWinDbgStatusResponse({ status: 'timed_out', error_category: 'timeout' }, 'abc12345').data.error_message,
    WINDBG_JOB_ERROR_MESSAGES.timeout
  );
  assert.equal(toLegacyWinDbgStatusResponse({ status: 'running' }, 'abc12345').data.error_message, undefined);
});

test('winDbgJobErrorLogFields bounds the raw upstream job error for server logs', () => {
  const fields = winDbgJobErrorLogFields({ id: 'job-1', status: 'failed', error: 'x'.repeat(5000), error_category: 'cdb' });
  assert.equal(fields.jobId, 'job-1');
  assert.equal(fields.errorCategory, 'cdb');
  assert.equal(fields.error.length, 500);
  assert.equal(winDbgJobErrorLogFields({ status: 'complete' }), null);
});

test('local signal keeps only the kv call site and selects module+offset stack modules', () => {
  const signal = extractRelevantWinDbgSignal({
    result: {
      sections: { STEP_03_analyze_v: ANALYZE_V },
      parsed: {
        stack_frames: [
          { sp: 'ffff8a0c`5c2f6f48', ret_addr: 'fffff803`63a2b5a9', symbol: ': 00000000`0000000a 00000000`00000010 00000000`00000002 00000000`00000000 : nt!KeBugCheckEx' },
          { sp: 'ffff8a0c`5c2f7090', ret_addr: 'fffff803`6b1a1234', symbol: ': 00000000`00000000 00000000`00000000 00000000`00000000 00000000`00000000 : xyzfilt+0x1a1234' }
        ],
        modules: [
          { name: 'nt', status: 'pdb symbols' },
          { name: 'xyzfilt', status: 'deferred' },
          { name: 'unrelated', status: 'deferred' }
        ]
      }
    }
  });
  assert.deepEqual(signal.stackFrames.map(frame => frame.symbol), ['nt!KeBugCheckEx', 'xyzfilt+0x1a1234']);
  assert.ok(signal.notableModules.some(module => module.name === 'xyzfilt'));
  assert.ok(!signal.notableModules.some(module => module.name === 'unrelated'));
});

test('server ai_signal kv-style stack frames are normalised to the call site', () => {
  const signal = extractRelevantWinDbgSignal({
    result: {
      ai_signal: {
        schema: 'windbg_crash_signal_v1',
        bugcheck: { code: '0xD1' },
        stackFrames: [
          { sp: 'ffff8a0c`5c2f6f50', ret_addr: 'fffff803`63a26f83', symbol: ': ffffcb00`00000000 00000000`00000000 00000000`00000000 00000000`00000000 : nt!KiBugCheckDispatch+0x69' }
        ]
      }
    }
  });
  assert.deepEqual(signal.stackFrames, [
    { sp: 'ffff8a0c`5c2f6f50', ret_addr: 'fffff803`63a26f83', symbol: 'nt!KiBugCheckDispatch+0x69' }
  ]);
});

test('a well-formed server ai_signal is used alone: a key it leaves out is not filled in locally', async () => {
  const { readFile } = await import('node:fs/promises');
  const result = JSON.parse(await readFile(new URL('./fixtures/windbgJobResultD1.json', import.meta.url), 'utf8'));
  result.sections.STEP_03_analyze_v += '\n\nFAILURE_ID_HASH:  {9a3c1f2e-0000-4d2b-8c6a-1234567890ab}';
  result.ai_signal.bugcheck.name = 'SERVER_NAME_WINS';

  const signal = extractRelevantWinDbgSignal({ result });
  const { stackFrames: serverFrames, ...server } = result.ai_signal;
  const { stackFrames, ...rest } = signal;
  assert.deepEqual(rest, server);
  assert.equal(stackFrames.length, serverFrames.length);

  // Without the server's signal the local extraction still builds those keys.
  delete result.ai_signal;
  const local = extractRelevantWinDbgSignal({ result });
  assert.equal(local.crash.failureHash, '{9a3c1f2e-0000-4d2b-8c6a-1234567890ab}');
  assert.equal(local.crash.readAddress, '0000000000000010');
  assert.match(local.bugcheck.description, /pageable \(or completely invalid\) address/);
  assert.deepEqual(local.blackboxes, ['BLACKBOXNTFS']);
  assert.equal(local.notableModules.find(module => module.name === 'nvlddmkm')?.details?.fileVersion, '31.0.15.5222');
});

test('a server ai_signal that holds nothing but its schema falls back to the local extraction', () => {
  const signal = extractRelevantWinDbgSignal({
    result: { ai_signal: { schema: 'windbg_crash_signal_v1', crash: {} }, sections: { STEP_04_analyze_v: ANALYZE_V } }
  });
  assert.equal(signal.bugcheck.code, '0xA');
});

test('inline frames stay marked in the server signal and in the local extraction', () => {
  const frames = [{ symbol: 'drv!Inlined+0x1', inline: true }, { sp: 'ffff8a0c`5c2f6f48', symbol: 'drv!Caller+0x2', inline: false }];
  const expected = [{ symbol: 'drv!Inlined+0x1', inline: true }, { sp: 'ffff8a0c`5c2f6f48', symbol: 'drv!Caller+0x2' }];
  const server = { schema: 'windbg_crash_signal_v1', bugcheck: { code: '0xD1' }, stackFrames: frames };
  assert.deepEqual(extractRelevantWinDbgSignal({ result: { ai_signal: server } }).stackFrames, expected);
  assert.deepEqual(extractRelevantWinDbgSignal({ result: { parsed: { stack_frames: frames } } }).stackFrames, expected);
});

test('the local read/write address skips what the debugger printed before it', () => {
  // On minidumps cdb first says what it could not read, then prints the
  // address alone on the last line of the block.
  const noise = 'Unable to get NonPagedPoolStart\nUnable to get PagedPoolEnd\nunable to get nt!MmSpecialPagesInUse\n';
  for (const [block, expected] of [
    [`fffff8008dbc54d8: Unable to get MiVisibleState\n${noise} 0000000000000010 \n`, '0000000000000010'],
    ['Unable to get MmSystemRangeStart\nGetUlongPtrFromAddress: unable to read from fffff80002f0a300\n 0000000000000028 \n', '0000000000000028'],
    [' 0000000000000010 \r\n', '0000000000000010'],
    ['\n 0000000000000010\n', '0000000000000010'],
    [' fffff8a0`00001000\n', 'fffff8a0`00001000'],
    [' fffff8a0`00001000 Paged pool\n', undefined],
    [' deadbeef Unable to get MiVisibleState\n 0000000000000042\n', '0000000000000042'],
    [`fffff8008dbc54d8: Unable to get MiVisibleState\n${noise}`, undefined]
  ]) {
    for (const [label, key] of [['READ_ADDRESS', 'readAddress'], ['WRITE_ADDRESS', 'writeAddress']]) {
      const { crash } = analyzeSignal(`BUGCHECK_CODE:  a\n\n${label}: ${block}\nPROCESS_NAME:  System\n\n0000000000000999\n`);
      assert.equal(crash[key], expected, `${label}: ${block}`);
    }
  }
});

test('the WinDBG signal keeps a process name with spaces', () => {
  const signal = extractRelevantWinDbgSignal({ result: { stdout: '', sections: { STEP_04_analyze_v: 'BUGCHECK_CODE:  a\nPROCESS_NAME:  Rainbow Six.exe\nMODULE_NAME: nt' } } });
  assert.equal(signal.crash.processName, 'Rainbow Six.exe');
});

// ── Key/value and lmv field patterns: linear time, same captures ──────────────

const analyzeSignal = analyze => extractRelevantWinDbgSignal({ result: { sections: { STEP_04_analyze_v: analyze } } });
const moduleSignal = fieldLines => extractRelevantWinDbgSignal({
  result: {
    sections: { STEP_04_analyze_v: 'MODULE_NAME: nt\n', STEP_09_lmv: `fffff800\`9f800000 fffff800\`a0800000   nt       (pdb symbols)\n${fieldLines}` },
    parsed: { modules: [{ name: 'nt' }] }
  }
});

test('key/value and lmv field parsing stays linear on long whitespace runs and repeated keys', () => {
  const run = (scale, char = ' ') => char.repeat(8_000 * scale);
  for (const [label, makeInput] of [
    ['whitespace after Key', scale => `Key  : ${run(scale)}x`],
    ['whitespace inside a key', scale => `Key  : Analysis.A${run(scale)}x`],
    ['line breaks after a key', scale => `Key  : Analysis.A\n${run(scale, '\n')}x`],
    ['whitespace after Value', scale => `Key  : Analysis.A\n    Value: ${run(scale)}x\nrest`],
    ['line breaks after a value', scale => `Key  : Analysis.A\n    Value: 1\n${run(scale)}x`],
    ['many keys on one line', scale => 'Key : '.repeat(4_000 * scale)],
    ['line breaks after Failure.Hash', scale => `Failure.Hash${run(scale, '\n')}x`]
  ]) assertScalesLinearly(label, analyzeSignal, makeInput);
  assertScalesLinearly('whitespace inside an lmv field', moduleSignal, scale => `    Image name: a${run(scale)}b`);
});

test('key/value parsing captures what the previous pattern captured', () => {
  const previous = text => {
    const entries = {};
    for (const [, key, value] of text.matchAll(/Key\s+:\s+(.+?)\n\s+Value:\s+(.+?)(?=\n\s*\n|\n\s*Key\s+:|$)/g)) {
      if (/^(Analysis|Bugcheck|Dump\.Attributes|Failure)\./.test(key.trim()) && value.trim()) entries[key.trim()] = value.trim();
    }
    return Object.keys(entries).length > 0 ? entries : undefined;
  };
  const key = ['    Key  : Analysis.CPU.mSec', 'Key: Analysis.NoSpace', '    Key  : Failure.Bucket   ', '  Key :\n    Analysis.NextLine', 'note Key  : Dump.Attributes.AsUlong', '    Key  : Bugcheck.Code.KiBugCheckData'];
  const value = ['\n    Value: 1234', '\n    Value: AV_nt!Foo bar   ', '\n\n    Value: 0x1', '\n    Value: ', '\n    Value:   ', '\nValue: unindented', '\n    Value:\n    0xd1', '\n    other: 1', ''];
  const end = ['\n\n', '\n', '\n   \n', '\nBUGCHECK_CODE:  d1\n'];
  let matched = 0;
  for (const k1 of key) for (const v1 of value) for (const e1 of end) for (const k2 of key) for (const v2 of value) for (const e2 of ['', '\n\nrest\n']) {
    const text = `${k1}${v1}${e1}${k2}${v2}${e2}`;
    const expected = previous(text);
    if (expected) matched++;
    assert.deepEqual(analyzeSignal(text).bugcheck?.keyValues, expected, JSON.stringify(text));
  }
  assert.ok(matched > 1000, `${matched} inputs with entries`);
});

test('lmv fields and the failure hash keep their captures', () => {
  const details = moduleSignal([
    '    Image path: \\SystemRoot\\system32\\ntkrnlmp.exe  ',
    '    Image name:   ntkrnlmp.exe\r',
    '    File version:     10.0.26100.8246',
    '    CompanyName:      Microsoft   Corporation\t',
    '    ProductName:     ',
    '    Timestamp:        Tue Oct  6 01:02:03 2026 (ABCDEF01)',
    '    Unknown:          x'
  ].join('\n')).notableModules[0].details;
  assert.deepEqual(details, {
    imagePath: '\\SystemRoot\\system32\\ntkrnlmp.exe',
    imageName: 'ntkrnlmp.exe',
    fileVersion: '10.0.26100.8246',
    companyname: 'Microsoft   Corporation',
    timestamp: 'Tue Oct  6 01:02:03 2026 (ABCDEF01)'
  });
  for (const gap of ['\n    ', '  \n\n  ', '\n']) {
    assert.equal(analyzeSignal(`    Key  : Failure.Hash${gap}Value: {9a3c1f2e}\n`).crash.failureHash, '{9a3c1f2e}', JSON.stringify(gap));
  }
});

test('WINDBG_JOB_ERROR_MESSAGES.upload describes a retryable upload error (#451)', async () => {
  const { WINDBG_JOB_ERROR_MESSAGES } = await import('../shared/windbgApiClient.js');
  assert.match(WINDBG_JOB_ERROR_MESSAGES.upload, /try again later/i);
  assert.doesNotMatch(WINDBG_JOB_ERROR_MESSAGES.upload, /could not read the uploaded dump/i);
});

test('readJsonResponse enforces the 24 MB body cap on content-length and streams (#452)', async () => {
  const { getWinDbgJob } = await import('../shared/windbgApiClient.js');
  // Declared Content-Length > 24 MB rejects without buffering.
  await assert.rejects(
    () => getWinDbgJob({
      baseUrl: 'https://windbg.example',
      apiKey: 'secret',
      jobId: 'job-big',
      fetchImpl: async () => new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-length': String(25 * 1024 * 1024) }
      })
    }),
    err => err.code === 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE'
  );

  // Streaming body exceeding 24 MB without Content-Length rejects mid-stream.
  const chunk = new Uint8Array(2 * 1024 * 1024).fill(0x20);
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= 13) { controller.close(); return; }
      sent += 1;
      controller.enqueue(chunk);
    }
  });
  await assert.rejects(
    () => getWinDbgJob({
      baseUrl: 'https://windbg.example',
      apiKey: 'secret',
      jobId: 'job-stream-big',
      fetchImpl: async () => new Response(stream, { status: 200 })
    }),
    err => err.code === 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE'
  );
});

test('extractRelevantWinDbgSignal allow-lists top-level keys, caps JSON at 48 KB, and falls back when ai_signal lacks crash facts (#452, #455)', () => {
  // Unknown keys are dropped; huge sectionExcerpts are trimmed to fit 48 KB.
  const oversized = extractRelevantWinDbgSignal({
    result: {
      ai_signal: {
        schema: 'windbg_crash_signal_v1',
        execution: { timedOut: false },
        bugcheck: { code: '0xD1', name: 'DRIVER_IRQL_NOT_LESS_OR_EQUAL' },
        evilExtra: 'should be stripped',
        sectionExcerpts: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`STEP_${i}`, 'x'.repeat(10_000)])),
        notableModules: Array.from({ length: 50 }, (_, i) => ({ name: `mod${i}`, imageName: `mod${i}.sys` }))
      }
    }
  });
  assert.equal(oversized.evilExtra, undefined);
  assert.equal(oversized.bugcheck.code, '0xD1');
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') <= 48 * 1024);

  // Schema + execution + rawStdoutOmitted only has no substantive facts -> fall back to local extraction (#455).
  const fallback = extractRelevantWinDbgSignal({
    result: {
      ai_signal: { schema: 'windbg_crash_signal_v1', execution: { exitCode: 0 }, rawStdoutOmitted: true },
      sections: { STEP_03_analyze_v: 'BUGCHECK_CODE:  3b\nMODULE_NAME: nvlddmkm\nIMAGE_NAME:  My Driver.sys\n' }
    }
  });
  assert.equal(fallback.bugcheck.code, '0x3B');
  assert.equal(fallback.crash.imageName, 'My Driver.sys');
});

test('raw_output_pruned placeholder is not cached as raw WinDBG output, CRLF and sysinfo warnings are normalized (#466)', async () => {
  const { extractWinDbgAnalysisText } = await import('../shared/windbgApiClient.js');
  // Placeholder stdout alone returns empty so it is never cached for 7 days.
  assert.equal(extractWinDbgAnalysisText({
    result: { raw_output_pruned: true, stdout: '[raw output pruned]' }
  }), '');
  // With non-pruned sections present, the placeholder stdout is skipped while sections survive.
  const prunedWithSections = extractWinDbgAnalysisText({
    result: {
      raw_output_pruned: true,
      stdout: '[raw output pruned]',
      sections: { STEP_03_analyze_v: 'BUGCHECK_CODE:  a\r\nIMAGE_NAME:  My Space Driver.sys\r\n' }
    }
  });
  assert.ok(!prunedWithSections.includes('[raw output pruned]'));
  assert.match(prunedWithSections, /BUGCHECK_CODE/);

  const local = extractRelevantWinDbgSignal({
    result: {
      sections: {
        STEP_03_analyze_v: 'IRQL_NOT_LESS_OR_EQUAL (a)\r\nDescription line.\r\nBUGCHECK_CODE:  a\r\nIMAGE_NAME:  My Space Driver.sys\r\n',
        STEP_09_warnings: 'sysinfo: could not find necessary interfaces\n*** ERROR: Module load completed but symbols could not be loaded for bad.sys\n'
      },
      stdout: 'sysinfo: could not find necessary interfaces\n*** ERROR: Module load completed but symbols could not be loaded for bad.sys\n'
    }
  });
  assert.equal(local.bugcheck.name, 'IRQL_NOT_LESS_OR_EQUAL');
  assert.equal(local.crash.imageName, 'My Space Driver.sys');
  assert.ok(!local.debuggerWarnings?.some(w => /sysinfo: could not find necessary interfaces/i.test(w)));
});
