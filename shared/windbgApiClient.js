const DEFAULT_WINDBG_API_BASE_URL = 'https://windbg-api.stack-tech.net';

function normalizeWinDbgApiBaseUrl(value) {
  const raw = String(value || DEFAULT_WINDBG_API_BASE_URL).trim();
  if (!raw) return DEFAULT_WINDBG_API_BASE_URL;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme
    .replace(/\/+$/, '')
    .replace(/\/api\/v1$/i, '')
    .replace(/\/api$/i, '');
}

function winDbgApiUrl(baseUrl, path) {
  return `${normalizeWinDbgApiBaseUrl(baseUrl)}/api/v1${path}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Cloudflare edge answers that mean the request never reached WinDbg-API
// (issue #335): 521 origin refused the connection, 523 origin unreachable,
// 525 TLS handshake with the origin failed, 526 invalid origin certificate.
// 522 is not among them: Cloudflare also sends it when the connection was
// established and the origin did not acknowledge the (already sent) request
// within 90 s. 520 (empty/invalid origin answer) and 524 (origin took the
// request and did not answer within 100 s) follow a delivered request.
const ORIGIN_NOT_REACHED_STATUS = new Set([521, 523, 525, 526]);

// Transient upstream failures: Cloudflare 52x edge errors plus origin
// overload/limiting statuses that resolve on their own within seconds.
function isTransientUpstreamStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504
    || (status >= 520 && status <= 526);
}

// The submit API has no idempotency key, so a submit is retried only when the
// failure guarantees no job was created (issue #140): a 429, a 503 that says
// when to come back, a connection that was never established, or a Cloudflare
// answer that says the request never reached the origin (521/523/525/526,
// issue #335). A 502, 504 or Cloudflare 520/522/524 can arrive after the
// origin already accepted the upload, and retrying those queued a second
// WinDBG job for the same dump.
const PRE_SEND_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

const SUBMIT_RETRY_DELAY_MS = 750;
// The longest upstream Retry-After the submit helper waits out before its one
// re-POST of the dump; a longer one is passed on to the caller (issue #340).
const MAX_SUBMIT_RETRY_WAIT_SECONDS = 5;

// Retry-After as delta-seconds or an HTTP date; null when absent or invalid.
function parseRetryAfterSeconds(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

// WinDbg-API's 429 means either "queue full" (clears in seconds) or "this API
// key's hourly/daily submission quota is used up" (issue #340). The quota one
// says so in its text ("Rate limit exceeded for this API key", JobEndpoints.cs
// and RateLimitMiddleware.cs) or, once WinDbg-API sends one, with the JSON
// code RATE_LIMITED (QUEUE_FULL for the other).
const PER_KEY_LIMIT_TEXT = /rate limit exceeded for this api key|quota/i;

function isQuotaRateLimit(error) {
  if (Number(error?.upstreamStatus) !== 429) return false;
  if (error?.upstreamCode === 'RATE_LIMITED') return true;
  if (error?.upstreamCode === 'QUEUE_FULL') return false;
  return PER_KEY_LIMIT_TEXT.test(error?.message || '');
}

// Milliseconds to wait before re-POSTing a failed submit, or null when it must
// not be re-POSTed.
function submitRetryDelayMs(error) {
  if (error?.code === 'WINDBG_UPSTREAM_ERROR') {
    const status = Number(error.upstreamStatus);
    if (ORIGIN_NOT_REACHED_STATUS.has(status)) return SUBMIT_RETRY_DELAY_MS;
    if (status !== 429 && !(status === 503 && error.retryAfter)) return null;
    if (isQuotaRateLimit(error)) return null;
    const seconds = parseRetryAfterSeconds(error.retryAfter);
    if (seconds == null) return SUBMIT_RETRY_DELAY_MS;
    return seconds > MAX_SUBMIT_RETRY_WAIT_SECONDS ? null : Math.max(SUBMIT_RETRY_DELAY_MS, seconds * 1000);
  }
  return error?.name !== 'AbortError' && PRE_SEND_NETWORK_CODES.has(error?.cause?.code ?? error?.code)
    ? SUBMIT_RETRY_DELAY_MS
    : null;
}

function escapeMultipartValue(value) {
  return String(value || '').replace(/["\r\n]/g, '_');
}

function buildMultipartSubmitBody({ fileBuffer, fileName, priority }) {
  const boundary = `----windbg-${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
  const filePartHeader = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${escapeMultipartValue(fileName || 'upload.dmp')}"`,
    'Content-Type: application/octet-stream',
    '',
    ''
  ].join('\r\n');
  const parts = [filePartHeader, fileBuffer, '\r\n'];

  if (priority !== undefined && priority !== null) {
    parts.push(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="priority"',
        '',
        String(priority),
        ''
      ].join('\r\n')
    );
  }

  parts.push(`--${boundary}--\r\n`);
  const body = new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` });
  return {
    body,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.size)
    }
  };
}

const MAX_WINDBG_RESPONSE_BYTES = 24 * 1024 * 1024;

async function readBoundedResponseText(response, context, maxBytes = MAX_WINDBG_RESPONSE_BYTES) {
  const lengthHeader = response.headers?.get?.('content-length');
  const declared = lengthHeader ? Number.parseInt(lengthHeader, 10) : NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    const err = new Error(`${context} response exceeded ${maxBytes} bytes`);
    err.code = 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE';
    err.upstreamStatus = response.status;
    throw err;
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            const err = new Error(`${context} response exceeded ${maxBytes} bytes`);
            err.code = 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE';
            err.upstreamStatus = response.status;
            throw err;
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock?.();
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const err = new Error(`${context} response exceeded ${maxBytes} bytes`);
    err.code = 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE';
    err.upstreamStatus = response.status;
    throw err;
  }
  return text;
}

async function readJsonResponse(response, context) {
  const text = await readBoundedResponseText(response, context);
  let body = null;
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      if (response.ok) {
        // A 2xx with a non-JSON / HTML body (e.g. a proxy error page). Surface a
        // coded soft-error so the API proxy can map it to a clean 502 instead
        // of leaking a raw parse failure as a 500.
        const err = new Error(`${context} returned invalid JSON: ${text.slice(0, 200)}`);
        err.code = 'WINDBG_UPSTREAM_INVALID_JSON';
        err.upstreamStatus = response.status;
        throw err;
      }
    }
  }

  if (!response.ok) {
    const message = body?.message || body?.error || text || response.statusText || 'request failed';
    const err = new Error(`${context} failed with status ${response.status}: ${message}`);
    err.code = 'WINDBG_UPSTREAM_ERROR';
    err.upstreamStatus = response.status;
    err.retryAfter = response.headers?.get?.('retry-after') || null;
    const upstreamCode = body?.error_code ?? body?.code;
    err.upstreamCode = typeof upstreamCode === 'string' && upstreamCode.trim() ? upstreamCode.trim().toUpperCase() : null;
    throw err;
  }

  return body || {};
}

async function submitWinDbgJob({
  baseUrl,
  apiKey,
  fileBuffer,
  fileName,
  priority,
  maxAttempts = 2,
  fetchImpl = fetch,
  signal
}) {
  if (!apiKey) {
    throw new Error('WINDBG_API_KEY is required');
  }

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
    throw new TypeError('maxAttempts must be an integer between 1 and 3');
  }
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const multipart = buildMultipartSubmitBody({ fileBuffer, fileName, priority });

    try {
      const response = await fetchImpl(winDbgApiUrl(baseUrl, '/jobs'), {
        method: 'POST',
        headers: {
          'X-API-Key': apiKey,
          ...multipart.headers
        },
        body: multipart.body,
        signal
      });

      const body = await readJsonResponse(response, 'WinDBG job submit');
      const jobId = body.job_id || body.id;
      if (!jobId || typeof jobId !== 'string') {
        // A 2xx without a job id: the upload may have been accepted (#328).
        throw Object.assign(new Error('WinDBG job submit response did not include job_id'), {
          code: 'WINDBG_UPSTREAM_NO_JOB_ID',
          upstreamStatus: response.status
        });
      }

      return { ...body, job_id: jobId };
    } catch (error) {
      lastError = error;
      const delayMs = attempt < maxAttempts ? submitRetryDelayMs(error) : null;
      if (delayMs == null) {
        throw error;
      }
      await sleep(delayMs);
    }
  }

  throw lastError;
}

function isRetryablePollError(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return false;
  if (error?.code === 'WINDBG_UPSTREAM_RESPONSE_TOO_LARGE') return false;
  if (error?.code === 'WINDBG_UPSTREAM_ERROR') {
    return isTransientUpstreamStatus(Number(error.upstreamStatus));
  }
  // Network-level failures (fetch rejection) and non-JSON 2xx proxy pages are
  // worth another attempt; anything else is permanent.
  return true;
}

// statusOnly leaves the (large) result out of the answer. An older WinDbg-API
// ignores it and sends the full job, so callers must not rely on its absence.
async function getWinDbgJob({
  baseUrl,
  apiKey,
  jobId,
  statusOnly = false,
  fetchImpl = fetch,
  signal
}) {
  if (!jobId || typeof jobId !== 'string') {
    throw new Error('jobId is required');
  }

  const headers = {
    'Cache-Control': 'no-cache, no-store',
    'Pragma': 'no-cache'
  };
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  // A single transient failure during a multi-minute poll window must not
  // abort an otherwise healthy analysis, so tolerate brief upstream blips.
  const maxAttempts = 3;
  const url = winDbgApiUrl(baseUrl, `/jobs/${encodeURIComponent(jobId)}`) + (statusOnly ? '?view=status' : '');
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers,
        signal
      });
      return await readJsonResponse(response, 'WinDBG job status');
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryablePollError(error, signal)) {
        throw error;
      }
      await sleep(400 * attempt);
    }
  }

  throw lastError;
}

// Tells WinDbg-API these jobs' full results are archived elsewhere, so its
// retention pass may prune the raw output later. Returns
// { marked, already_archived, unknown }.
async function markWinDbgJobsArchived({
  baseUrl,
  apiKey,
  ids,
  fetchImpl = fetch,
  signal
}) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('ids is required');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  const response = await fetchImpl(winDbgApiUrl(baseUrl, '/jobs/archived'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ ids }),
    signal
  });
  return readJsonResponse(response, 'WinDBG archive acknowledgement');
}

function mapWinDbgJobStatus(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized === 'complete' || normalized === 'completed') return 'completed';
  if (normalized === 'running' || normalized === 'validating' || normalized === 'processing' || normalized === 'analyzing') {
    return 'processing';
  }
  if (normalized === 'failed' || normalized === 'timed_out' || normalized === 'timed-out'
      || normalized === 'cancelled' || normalized === 'canceled') {
    return 'failed';
  }
  return 'pending';
}

function toUnixSeconds(value) {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function processingSeconds(job) {
  const started = Date.parse(job?.started_at || '');
  const completed = Date.parse(job?.completed_at || '');
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) {
    return undefined;
  }
  return Math.round((completed - started) / 1000);
}

// ── Defensive coercion (robust JSON handling for all possibilities) ───────────
// The upstream is strongly typed today, but a proxy, a config change, or an older
// server build can hand us strings where we expect bools/ints, or vice-versa.
function coerceBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === '1' || v === 'yes') return true;
    if (v === 'false' || v === '0' || v === 'no' || v === '') return false;
  }
  return undefined;
}

function coerceInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const n = parseInt(value.trim(), 10);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

// Resolve a cdb section by the *sanitized command suffix* instead of a hardcoded
// STEP_NN_ index. Section keys are generated server-side as
// `STEP_{i+1:D2}_{sanitize(cmd)}` from the configured command chain, so the index
// of e.g. `!analyze -v` differs between the kernel (STEP_04), user (STEP_02), and
// dotnet (STEP_03) chains. Matching on the suffix keeps extraction correct across
// every chain and survives any reordering of config.json.
function findSection(sections, suffixRe) {
  if (!sections || typeof sections !== 'object') return undefined;
  for (const key of Object.keys(sections)) {
    const match = /^STEP_\d+_(.+)$/.exec(key);
    if (match && suffixRe.test(match[1])) {
      const value = sections[key];
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.join('\n');
    }
  }
  return undefined;
}

// Fixed user-facing text per upstream `error_category`. The upstream `error`
// column holds raw cdb stderr or storage-check text (host paths, symbol and
// extension paths, engine internals), so it is never sent to the browser:
// the status response carries one of these messages instead, and the server
// logs the raw text bounded (winDbgJobErrorLogFields).
const WINDBG_JOB_ERROR_GENERIC_MESSAGE = 'The analysis server could not analyze this dump. Please try again later.';
const WINDBG_JOB_ERROR_MESSAGES = Object.freeze({
  cdb: 'The debugger could not analyze this dump.',
  storage: 'The analysis server is temporarily out of capacity. Please try again later.',
  worker: 'The analysis server hit an internal error. Please try again later.',
  timeout: 'The analysis took too long and was stopped.',
  upload: 'The analysis server had trouble receiving the upload. Please try again later.',
  watchdog: 'The analysis was interrupted on the server. Please try again later.'
});

function winDbgJobErrorMessage(category) {
  return (typeof category === 'string' && Object.hasOwn(WINDBG_JOB_ERROR_MESSAGES, category))
    ? WINDBG_JOB_ERROR_MESSAGES[category]
    : WINDBG_JOB_ERROR_GENERIC_MESSAGE;
}

// Bounded log fields for a job that carries upstream error text, or null when
// there is nothing to log. Server-side only.
function winDbgJobErrorLogFields(job) {
  if (!job || (typeof job.error !== 'string' && !job.error_category)) return null;
  return {
    jobId: typeof (job.job_id || job.id) === 'string' ? String(job.job_id || job.id).slice(0, 100) : undefined,
    status: typeof job.status === 'string' ? job.status.slice(0, 40) : undefined,
    errorCategory: typeof job.error_category === 'string' ? job.error_category.slice(0, 40) : undefined,
    error: typeof job.error === 'string' ? job.error.slice(0, 500) : undefined
  };
}

function toLegacyWinDbgStatusResponse(job, uid) {
  const status = mapWinDbgJobStatus(job?.status);
  const hasError = status === 'failed' || Boolean(job?.error);
  return {
    success: true,
    data: {
      uid,
      status,
      created_at: toUnixSeconds(job?.submitted_at),
      started_at: toUnixSeconds(job?.started_at),
      completed_at: toUnixSeconds(job?.completed_at),
      analysis_available: status === 'completed',
      output_file_size: undefined,
      processing_time_seconds: processingSeconds(job),
      error_message: hasError ? winDbgJobErrorMessage(job?.error_category) : undefined,
      error_category: job?.error_category || undefined,
      // Pass the raw upstream status through so the proxy/UI can see an unmapped
      // value rather than silently treating an unknown status as 'pending'.
      raw_status: typeof job?.status === 'string' ? job.status : undefined,
      queue_position: job?.queue_position ?? (status === 'pending' ? 1 : 0)
    }
  };
}

function compactText(value, maxLength = 1600) {
  if (typeof value !== 'string') return undefined;
  const text = value
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim();
  if (!text) return undefined;
  if (text.length <= maxLength) return text;
  const head = Math.floor(maxLength * 0.75);
  // Guard the head/tail split: with a small maxLength the 40-byte reserve
  // would make the tail negative and slice() would duplicate the head.
  const tail = Math.max(0, maxLength - head - 40);
  if (tail === 0) {
    return `${text.slice(0, head)}\n\n[... ${text.length - head} bytes omitted ...]`;
  }
  return `${text.slice(0, head)}\n\n[... ${text.length - head - tail} bytes omitted ...]\n\n${text.slice(-tail)}`;
}

function extractFullAnalyzeOutput(output) {
  if (typeof output !== 'string') return '';
  const text = output.replace(/\r\n/g, '\n');
  const sectionRe = /(?:^|\n)===== ([^\n]+) =====\n([\s\S]*?)(?=\n\n===== [^\n]+ =====\n|$)/g;

  for (const match of text.matchAll(sectionRe)) {
    const header = match[1]?.trim() || '';
    if (!/(^|_)analyze(?:_v)?$/i.test(header)) continue;
    const body = match[2]?.trim();
    if (body) return body;
  }

  // Plain stdout has no section headers: !analyze -v runs from its banner to
  // the Followup line (and the rule under it).
  const titleIdx = text.search(/(?:Bugcheck|Exception) Analysis/);
  if (titleIdx < 0) return '';
  const bannerStart = text.lastIndexOf('\n***', titleIdx);
  const start = bannerStart >= 0 ? bannerStart + 1 : titleIdx;
  const followup = /\nFollowup:.*(?:\n-+(?=\n|$))?/.exec(text.slice(titleIdx));
  const endCandidates = [
    followup ? titleIdx + followup.index + followup[0].length : -1,
    text.indexOf('\nquit:', titleIdx),
    text.indexOf('\n===== ', titleIdx)
  ].filter(index => index > start);
  const end = endCandidates.length > 0 ? Math.min(...endCandidates) : text.length;
  return text.slice(start, end).trim();
}

function compactObject(value, allowedKeys) {
  if (!value || typeof value !== 'object') return undefined;
  const result = {};
  for (const key of allowedKeys) {
    const item = value[key];
    if (item !== undefined && item !== null && item !== '') {
      result[key] = item;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractField(text, regex) {
  if (typeof text !== 'string') return undefined;
  const match = text.match(regex);
  return match?.[1]?.trim();
}

function extractRepeatedFields(text, regex) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(regex)]
    .map(match => match[1]?.trim())
    .filter(Boolean);
}

function normalizeBugCheckCode(code) {
  if (!code) return undefined;
  const raw = String(code).trim();
  const hex = raw.replace(/^0x/i, '').replace(/^0+/, '') || '0';
  return `0x${hex.toUpperCase()}`;
}

function parseKeyValues(analyzeText) {
  if (typeof analyzeText !== 'string') return undefined;
  const wanted = /^(Analysis\.|Bugcheck\.|Dump\.Attributes\.|Failure\.|Stack\.Pointer$|WER\.System\.BIOSRevision$|Hypervisor\.Flags\.AnyHypervisorPresent$|Hypervisor\.RootFlags\.IsHyperV$)/;
  const entries = {};
  // Linear time: a capture starts at a non-space character, so the whitespace
  // before it is never split two ways, and only the first `Key :` of a line is
  // tried. (?![\s\S]) is the end of the text; $ is a line end under the m flag.
  const matches = [...analyzeText.matchAll(/^(?:(?!Key\s+:).)*Key\s+:\s+(\S.*)\n\s+Value:\s+(\S.*)(?=\n\s*\n|\n\s*Key\s+:|(?![\s\S]))/gm)];
  for (const match of matches) {
    const key = match[1]?.trim();
    const value = match[2]?.trim();
    if (key && value && wanted.test(key)) {
      entries[key] = value;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

function parseBugCheckDescription(analyzeText) {
  if (typeof analyzeText !== 'string') return {};
  const normalized = analyzeText.replace(/\r\n/g, '\n');
  const titleMatch = normalized.match(/(?:^|\n)([A-Z0-9_]+)\s+\(([0-9a-fA-F]+)\)\n([\s\S]*?)(?=\nArguments:|\nDebugging Details:|\nBUGCHECK_CODE:|$)/);
  if (!titleMatch) return {};
  return {
    name: titleMatch[1],
    code: normalizeBugCheckCode(titleMatch[2]),
    description: compactText(titleMatch[3], 700)
  };
}

function parseBugCheckSection(sectionText) {
  if (typeof sectionText !== 'string') return {};
  const code = extractField(sectionText, /Bugcheck code\s+([0-9a-fA-F]+)/i);
  const args = extractField(sectionText, /Arguments\s+(.+)/i);
  return {
    code: normalizeBugCheckCode(code),
    parameters: args ? args.split(/\s+/).filter(Boolean) : undefined
  };
}

// READ_ADDRESS / WRITE_ADDRESS. On minidumps cdb first prints what it could not
// read, then the address alone on the last line of the block:
//   READ_ADDRESS: fffff8008dbc54d8: Unable to get MiVisibleState
//   Unable to get NonPagedPoolStart
//    0000000000000010
// Scans forward with indexOf('\n') instead of splitting the whole output (#466).
function extractFaultAddress(text, label) {
  if (typeof text !== 'string') return undefined;
  const match = label.exec(text);
  if (!match) return undefined;
  let pos = match.index + match[0].length;
  let nl = text.indexOf('\n', pos);
  const first = (nl < 0 ? text.slice(pos) : text.slice(pos, nl)).trim();
  if (/^[0-9a-f`]{1,17}$/i.test(first)) return first;
  if (nl < 0) return undefined;

  let candidate;
  pos = nl + 1;
  while (pos <= text.length) {
    nl = text.indexOf('\n', pos);
    const line = (nl < 0 ? text.slice(pos) : text.slice(pos, nl)).trim();
    if (!line) break;
    if (/^[0-9a-f`]{8,17}$/i.test(line)) candidate = line;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return candidate;
}

function parseAnalyzeFields(analyzeText) {
  const normalized = typeof analyzeText === 'string' ? analyzeText.replace(/\r\n/g, '\n') : '';
  const description = parseBugCheckDescription(normalized);
  const code = extractField(normalized, /BUGCHECK_CODE:\s*([0-9a-fA-F]+)/i);
  const p = [1, 2, 3, 4].map(index => extractField(normalized, new RegExp(`BUGCHECK_P${index}:\\s*([^\\n]+)`, 'i'))).filter(Boolean);
  return {
    bugcheck: {
      ...description,
      code: description.code || normalizeBugCheckCode(code),
      parameters: p.length > 0 ? p : undefined,
      keyValues: parseKeyValues(normalized)
    },
    crash: {
      failureBucketId: extractField(normalized, /FAILURE_BUCKET_ID:\s*(.+)/i),
      failureHash: extractField(normalized, /FAILURE_ID_HASH:\s*(.+)/i) || extractField(normalized, /Failure\.Hash[^\S\n]*\n\s*Value:\s*(.+)/i),
      symbolName: extractField(normalized, /SYMBOL_NAME:\s*(.+)/i),
      moduleName: extractField(normalized, /MODULE_NAME:\s*(\S+)/i),
      imageName: extractField(normalized, /IMAGE_NAME:[ \t]*(\S[^\n]*)/i),
      imageVersion: extractField(normalized, /IMAGE_VERSION:\s*(.+)/i),
      processName: extractField(normalized, /PROCESS_NAME:[ \t]*(\S[^\n]*)/i),
      faultingThread: extractField(normalized, /FAULTING_THREAD:\s*(\S+)/i),
      readAddress: extractFaultAddress(normalized, /READ_ADDRESS:/i),
      writeAddress: extractFaultAddress(normalized, /WRITE_ADDRESS:/i),
      stackCommand: extractField(normalized, /STACK_COMMAND:\s*(.+)/i),
      followup: extractField(normalized, /Followup:\s*(.+)/i)
    },
    blackboxes: extractRepeatedFields(normalized, /\n(BLACKBOX[A-Z0-9_]+):\s*1\b/g)
  };
}

// `kv` and `!analyze -v` STACK_TEXT lines are
// `Child-SP RetAddr : Args to Child : Call Site`; parsers that keep everything
// after RetAddr leave the argument columns in the symbol. The call site is the
// text after the last ' : ' (or the whole text when there is no separator).
function stackCallSite(text) {
  if (typeof text !== 'string') return undefined;
  const separator = text.lastIndexOf(' : ');
  const site = (separator >= 0 ? text.slice(separator + 3) : text)
    .replace(/^\s*:\s*/, '')
    .trim();
  return site || undefined;
}

function cleanParsedStackFrame(frame) {
  if (!frame || typeof frame !== 'object') return undefined;
  const symbol = stackCallSite(frame.symbol);
  return compactObject({
    frame: frame.frame,
    sp: frame.sp,
    ret_addr: frame.ret_addr,
    symbol: compactText(symbol, 280),
    inline: frame.inline === true ? true : undefined
  }, ['frame', 'sp', 'ret_addr', 'symbol', 'inline']);
}

function stackModuleNames(stackFrames) {
  const names = new Set();
  for (const frame of stackFrames || []) {
    const symbol = frame?.symbol || '';
    const site = stackCallSite(symbol) || '';
    // `module!function+0xoff`, or `module+0xoff` for modules without symbols.
    const match = site.match(/^([A-Za-z0-9_.$-]+)(?:!|\+0x[0-9a-fA-F]+\b)/);
    if (match) names.add(match[1].toLowerCase());
  }
  return names;
}

const THIRD_PARTY_MODULE_HINT = /^(nv|ati|amd|igdk|rtk|rtc|netwtw|e1|ath|killer|bcm|qca|asw|avg|sym|kl|avp|vm|vbox|tap|wintun|ndisimplatform|rz|corsair|logi|steel|asus|msi|gigabyte|aorus|evga|elam|edev|epf)/i;

function moduleNameFromImage(imageName) {
  if (!imageName || typeof imageName !== 'string') return undefined;
  return imageName.replace(/\.(sys|dll|exe)$/i, '').toLowerCase();
}

function parseModuleDetails(lmvText, wantedNames) {
  if (typeof lmvText !== 'string' || wantedNames.size === 0) return new Map();
  const details = new Map();
  let activeName = null;
  let active = null;

  const finish = () => {
    if (activeName && active && Object.keys(active).length > 0) {
      details.set(activeName, active);
    }
    activeName = null;
    active = null;
  };

  for (const line of lmvText.split('\n')) {
    const header = line.match(/^[0-9a-fA-F`]+\s+[0-9a-fA-F`]+\s+([A-Za-z0-9_.$-]+)\s+/);
    if (header) {
      finish();
      const name = header[1].toLowerCase();
      if (wantedNames.has(name)) {
        activeName = name;
        active = {};
      }
      continue;
    }
    if (!active) continue;

    const field = line.match(/^\s*(Image name|Image path|File version|Product version|CompanyName|ProductName|FileDescription|Timestamp):\s*(\S.*)/);
    if (field) {
      const key = field[1]
        .toLowerCase()
        .replace(/\s+([a-z])/g, (_, c) => c.toUpperCase());
      active[key] = compactText(field[2], 220);
    }
  }
  finish();
  return details;
}

function selectRelevantModules(parsedModules, crash, stackFrames, lmvText) {
  if (!Array.isArray(parsedModules)) return undefined;
  const wanted = stackModuleNames(stackFrames);
  for (const value of [crash?.moduleName, moduleNameFromImage(crash?.imageName)]) {
    if (value) wanted.add(String(value).toLowerCase());
  }
  for (const mod of parsedModules) {
    const name = String(mod?.name || '');
    if (THIRD_PARTY_MODULE_HINT.test(name)) {
      wanted.add(name.toLowerCase());
    }
  }

  const details = parseModuleDetails(lmvText, wanted);
  const selected = [];
  for (const mod of parsedModules) {
    const name = String(mod?.name || '');
    if (!name || !wanted.has(name.toLowerCase())) continue;
    selected.push({
      ...compactObject(mod, ['name', 'status', 'pdb_path', 'source']),
      details: details.get(name.toLowerCase())
    });
    if (selected.length >= 30) break;
  }
  return selected.length > 0 ? selected : undefined;
}

function selectDebuggerWarnings(result, parsed, sections) {
  const warnings = new Set();
  if (typeof result?.stderr === 'string' && result.stderr.trim()) {
    warnings.add(`stderr: ${compactText(result.stderr, 300)}`);
  }
  for (const err of parsed?.errors || []) {
    if (typeof err === 'string' && err.trim()) warnings.add(compactText(err, 300));
  }

  const warningPattern = /(ERROR:|Unable to|unable to|could not|Cannot get|not supported|No export|failed|Invalid)/;
  const benignWarningPattern = /sysinfo:\s*could not find necessary interfaces/i;
  for (const [name, value] of Object.entries(sections || {})) {
    const text = typeof value === 'string'
      ? value
      : Array.isArray(value) ? value.join('\n') : '';
    if (!text) continue;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && warningPattern.test(trimmed) && !benignWarningPattern.test(trimmed)) {
        warnings.add(`${name}: ${compactText(trimmed, 260)}`);
        if (warnings.size >= 25) return [...warnings];
      }
    }
  }
  return warnings.size > 0 ? [...warnings] : undefined;
}

// Coerce the job `result` into a plain object regardless of how it arrives:
// object · JSON-encoded string (double-encoded blobs) · plain cdb text · array · null.
function coerceResultObject(result) {
  if (result == null) return {};
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed) return {};
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* not JSON — treat as raw stdout text below */ }
    }
    return { stdout: result };
  }
  if (Array.isArray(result)) return {};
  if (typeof result === 'object') return result;
  return {};
}

function getResultObject(job) {
  return coerceResultObject(job?.result);
}

function getSectionsObject(result) {
  const sections = result?.sections && typeof result.sections === 'object' && !Array.isArray(result.sections)
    ? { ...result.sections }
    : {};
  for (const [key, value] of Object.entries(result || {})) {
    if (/^STEP_\d+_/.test(key) && sections[key] === undefined) {
      sections[key] = value;
    }
  }
  return sections;
}

function removeEmpty(value) {
  if (Array.isArray(value)) {
    const arr = value.map(removeEmpty).filter(item => item !== undefined);
    return arr.length > 0 ? arr : undefined;
  }
  if (value && typeof value === 'object') {
    const obj = {};
    for (const [key, item] of Object.entries(value)) {
      const cleaned = removeEmpty(item);
      if (cleaned !== undefined) obj[key] = cleaned;
    }
    return Object.keys(obj).length > 0 ? obj : undefined;
  }
  if (value === undefined || value === null || value === '') return undefined;
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const ALLOWED_SIGNAL_KEYS = Object.freeze([
  'schema', 'execution', 'bugcheck', 'crash', 'target', 'process',
  'stackFrames', 'registers', 'notableModules', 'threads',
  'blackboxes', 'debuggerWarnings', 'sectionExcerpts', 'rawStdoutOmitted'
]);
const SUBSTANTIVE_SIGNAL_KEYS = Object.freeze([
  'bugcheck', 'crash', 'stackFrames', 'target', 'process',
  'notableModules', 'threads', 'registers', 'blackboxes', 'sectionExcerpts'
]);
const MAX_SIGNAL_JSON_BYTES = 48 * 1024;
const SIGNAL_ARRAY_CAPS = Object.freeze({
  stackFrames: 32,
  notableModules: 40,
  threads: 16,
  blackboxes: 16,
  debuggerWarnings: 25
});

function boundSignalValue(value, { maxString = 1200, maxArray = 40, maxKeys = 64, depth = 0 } = {}) {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    return value.length > maxString ? value.slice(0, maxString) : value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, maxArray)
      .map(item => boundSignalValue(item, { maxString, maxArray, maxKeys, depth: depth + 1 }))
      .filter(item => item !== undefined);
  }
  if (isPlainObject(value)) {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= maxKeys) break;
      const bounded = boundSignalValue(v, { maxString, maxArray, maxKeys, depth: depth + 1 });
      if (bounded !== undefined) {
        out[k] = bounded;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function capSignalJsonBudget(signal, maxBytes = MAX_SIGNAL_JSON_BYTES) {
  if (!signal || typeof signal !== 'object') return {};
  const byteSize = obj => Buffer.byteLength(JSON.stringify(obj, null, 2), 'utf8');
  if (byteSize(signal) <= maxBytes) return signal;
  const out = { ...signal };
  const trimSteps = [
    () => { delete out.sectionExcerpts; },
    () => { delete out.debuggerWarnings; },
    () => { delete out.threads; },
    () => { if (Array.isArray(out.notableModules) && out.notableModules.length > 10) out.notableModules = out.notableModules.slice(0, 10); },
    () => { delete out.notableModules; },
    () => { if (Array.isArray(out.stackFrames) && out.stackFrames.length > 16) out.stackFrames = out.stackFrames.slice(0, 16); },
    () => { if (Array.isArray(out.stackFrames) && out.stackFrames.length > 8) out.stackFrames = out.stackFrames.slice(0, 8); },
    () => { if (isPlainObject(out.bugcheck)) { out.bugcheck = { ...out.bugcheck }; delete out.bugcheck.keyValues; } },
    () => { if (isPlainObject(out.bugcheck) && typeof out.bugcheck.description === 'string') { out.bugcheck = { ...out.bugcheck, description: out.bugcheck.description.slice(0, 400) }; } },
    () => { delete out.blackboxes; delete out.process; }
  ];
  for (const step of trimSteps) {
    if (byteSize(out) <= maxBytes) break;
    step();
  }
  return removeEmpty(out) || {};
}

function hasSubstantiveSignal(signal) {
  return SUBSTANTIVE_SIGNAL_KEYS.some(key => signal[key] !== undefined);
}

function extractRelevantWinDbgSignal(job) {
  const result = getResultObject(job);

  // A well-formed server-side signal is used alone: the server builds every
  // key the local extraction does, so a key it leaves out means it found no
  // valid value, and the local extraction could only put a wrong one back.
  // Results without one (older servers, malformed payloads, or signals with
  // only schema/execution/rawStdoutOmitted) fall back to local extraction
  // (#452, #455).
  const serverSignal = result.ai_signal;
  if (isPlainObject(serverSignal) && serverSignal.schema === 'windbg_crash_signal_v1') {
    const allowed = {};
    for (const key of ALLOWED_SIGNAL_KEYS) {
      if (!Object.hasOwn(serverSignal, key)) continue;
      if (key === 'stackFrames' && Array.isArray(serverSignal.stackFrames)) {
        allowed.stackFrames = serverSignal.stackFrames
          .slice(0, SIGNAL_ARRAY_CAPS.stackFrames)
          .map(cleanParsedStackFrame)
          .filter(Boolean);
      } else if (key === 'sectionExcerpts') {
        allowed.sectionExcerpts = boundSignalValue(serverSignal.sectionExcerpts, { maxString: 2000, maxKeys: 12 });
      } else if (Array.isArray(serverSignal[key])) {
        allowed[key] = boundSignalValue(serverSignal[key], {
          maxArray: SIGNAL_ARRAY_CAPS[key] ?? 32,
          maxString: 1000
        });
      } else {
        allowed[key] = boundSignalValue(serverSignal[key], { maxString: 1200 });
      }
    }
    const cleanedServer = capSignalJsonBudget(removeEmpty(allowed) || {});
    if (hasSubstantiveSignal(cleanedServer)) return cleanedServer;
  }
  return extractLocalWinDbgSignal(result);
}

function extractLocalWinDbgSignal(result) {
  const parsed = result.parsed && typeof result.parsed === 'object' ? result.parsed : {};
  const sections = getSectionsObject(result);
  const pruned = result.raw_output_pruned === true;

  // Resolve sections by command suffix, not hardcoded index — works for the
  // kernel, user, and dotnet command chains alike (see findSection).
  const analyzeSection = findSection(sections, /^analyze_v$/);
  const bugcheckSectionText = findSection(sections, /^bugcheck$/);
  const vertargetSection = findSection(sections, /^vertarget$/);
  const threadSection = findSection(sections, /^thread$/);
  const irqlSection = findSection(sections, /^irql$/);
  const lmvSection = findSection(sections, /^lmv$/);

  const analyzeText = analyzeSection || (!pruned && typeof result.stdout === 'string' ? result.stdout : '') || '';
  const analyzeFields = parseAnalyzeFields(analyzeText);
  const bugcheckSection = parseBugCheckSection(bugcheckSectionText);
  const stackFrames = Array.isArray(parsed.stack_frames)
    ? parsed.stack_frames.map(cleanParsedStackFrame).filter(Boolean).slice(0, 16)
    : undefined;

  const signal = {
    schema: 'windbg_crash_signal_v1',
    execution: {
      timedOut: coerceBool(result.timed_out),
      exitCode: coerceInt(result.exit_code)
    },
    target: parsed.target_info || undefined,
    bugcheck: {
      ...analyzeFields.bugcheck,
      code: analyzeFields.bugcheck.code || bugcheckSection.code,
      parameters: analyzeFields.bugcheck.parameters || bugcheckSection.parameters
    },
    crash: analyzeFields.crash,
    blackboxes: analyzeFields.blackboxes,
    process: parsed.process_info,
    stackFrames,
    registers: compactObject(parsed.registers, ['rip', 'rsp', 'rbp', 'rcx', 'rdx', 'r8', 'r9', 'r10']),
    threads: Array.isArray(parsed.threads) ? parsed.threads.slice(0, 8) : undefined,
    notableModules: selectRelevantModules(parsed.modules, analyzeFields.crash, stackFrames, lmvSection),
    debuggerWarnings: selectDebuggerWarnings(result, parsed, sections),
    sectionExcerpts: {
      target: compactText(vertargetSection, 900),
      bugcheck: compactText(bugcheckSectionText, 700),
      thread: compactText(threadSection, 1200),
      irql: compactText(irqlSection, 300)
    },
    rawStdoutOmitted: (pruned || (typeof result.stdout === 'string' && result.stdout.length > 0)) ? true : undefined
  };

  const cleaned = capSignalJsonBudget(removeEmpty(signal) || {});
  return Object.keys(cleaned).length > 1 ? cleaned : {};
}

function extractRelevantWinDbgSignalText(job) {
  const signal = extractRelevantWinDbgSignal(job);
  return Object.keys(signal).length > 0 ? JSON.stringify(signal, null, 2) : '';
}

function extractWinDbgAnalysisPackage(job) {
  const analysisText = extractWinDbgAnalysisText(job);
  const structured = extractRelevantWinDbgSignal(job);
  return {
    analysisText,
    analysisSignalText: Object.keys(structured).length > 0 ? JSON.stringify(structured, null, 2) : '',
    structured
  };
}

// null when there is no text, or when `stdout` already contains it.
function formattedOutputBlock(name, value, stdout = '') {
  const text = typeof value === 'string'
    ? value
    : Array.isArray(value) ? value.join('\n') : '';
  const trimmed = text.trim();
  if (!trimmed || stdout.includes(trimmed.replace(/\r\n/g, '\n'))) return null;
  return `===== ${name} =====\n${trimmed}`;
}

function stepSortOrder(key) {
  const match = /^STEP_(\d+)_/.exec(key);
  return match ? Number.parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
}

function collectSectionOutputBlocks(sections, stdout) {
  if (!sections || typeof sections !== 'object') return [];
  return Object.entries(sections)
    .sort(([a], [b]) => stepSortOrder(a) - stepSortOrder(b) || a.localeCompare(b))
    .map(([name, value]) => formattedOutputBlock(name, value, stdout))
    .filter(Boolean);
}

function extractWinDbgAnalysisText(job) {
  const raw = job?.result;

  // A raw string that is not JSON is the cdb text itself — return it verbatim.
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed[0] !== '{' && trimmed[0] !== '[') return raw;
  }

  const result = coerceResultObject(raw);
  const pruned = result.raw_output_pruned === true;
  const blocks = [];
  let stdout = '';

  // The server cuts the sections from stdout, so normally none is added below;
  // they are when stdout is missing, truncated or pruned (#438). When the
  // server explicitly flagged raw_output_pruned, skip its placeholder stdout so
  // it is never cached as raw WinDbg output (#466).
  if (!pruned && typeof result.stdout === 'string' && result.stdout.trim()) {
    blocks.push(result.stdout);
    stdout = result.stdout.replace(/\r\n/g, '\n');
  }

  if (typeof result.stderr === 'string' && result.stderr.trim()) {
    blocks.push(formattedOutputBlock('stderr', result.stderr));
  }

  const sectionKeys = new Set(
    result.sections && typeof result.sections === 'object' && !Array.isArray(result.sections)
      ? Object.keys(result.sections)
      : []
  );
  blocks.push(...collectSectionOutputBlocks(result.sections, stdout));

  const topLevelStepBlocks = Object.entries(result)
    .filter(([name]) => /^STEP_\d+_/.test(name) && !sectionKeys.has(name))
    .sort(([a], [b]) => stepSortOrder(a) - stepSortOrder(b) || a.localeCompare(b))
    .map(([name, value]) => formattedOutputBlock(name, value, stdout))
    .filter(Boolean);
  blocks.push(...topLevelStepBlocks);

  const output = blocks.filter(Boolean).join('\n\n');
  if (output) return output;

  if (!pruned && Object.keys(result).length > 0) {
    return JSON.stringify(result, null, 2);
  }

  return '';
}

export {
  DEFAULT_WINDBG_API_BASE_URL,
  extractFullAnalyzeOutput,
  extractRelevantWinDbgSignal,
  extractRelevantWinDbgSignalText,
  extractFaultAddress,
  extractWinDbgAnalysisPackage,
  extractWinDbgAnalysisText,
  getWinDbgJob,
  isQuotaRateLimit,
  isTransientUpstreamStatus,
  ORIGIN_NOT_REACHED_STATUS,
  parseRetryAfterSeconds,
  PRE_SEND_NETWORK_CODES,
  mapWinDbgJobStatus,
  markWinDbgJobsArchived,
  normalizeWinDbgApiBaseUrl,
  stackCallSite,
  submitWinDbgJob,
  toLegacyWinDbgStatusResponse,
  WINDBG_JOB_ERROR_GENERIC_MESSAGE,
  WINDBG_JOB_ERROR_MESSAGES,
  winDbgJobErrorLogFields
};
