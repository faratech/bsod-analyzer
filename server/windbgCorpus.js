// Full WinDBG analysis corpus in BigQuery (training data for the BSOD AI).
//
// Every completed WinDbg-API job this server downloads is streamed, complete and
// unredacted, into <project>.bsod_corpus.windbg_analyses (schema:
// bigquery/windbg_analyses.schema.json). Only after BigQuery accepts the row is
// the job acknowledged to WinDbg-API (POST /api/v1/jobs/archived), which lets the
// WinDBG server prune its own copy of the raw output after its retention window.
// History from before this existed is loaded by scripts/windbg-corpus-export.py,
// which must emit the same row shape (see buildCorpusRow).
//
// Best-effort: failures are logged and never affect the analysis response; a job
// that is not acknowledged simply stays on the WinDBG server.
import { randomUUID } from 'node:crypto';
import { createGcpMetadataAuth } from './gcpMetadata.js';
import { mapWinDbgJobStatus } from '../shared/windbgApiClient.js';

const BIGQUERY = 'https://bigquery.googleapis.com/bigquery/v2';
const IDENTIFIER_RE = /^[A-Za-z0-9_-]+$/;
const INSERT_TIMEOUT_MS = 30_000;
// insertAll requests are capped at 10 MB; leave headroom for the envelope.
export const MAX_ROW_BYTES = 9 * 1024 * 1024;
const RECENT_LIMIT = 2000;

function text(value) {
  return value === undefined || value === null || value === '' ? null : String(value);
}

function isoOrNull(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function resultObject(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  if (typeof result === 'string' && result.trim()) {
    try {
      const parsed = JSON.parse(result);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* raw text result */ }
    return { stdout: result };
  }
  return null;
}

// One corpus row. `result` is the complete job result object; the extracted
// columns are conveniences for querying and clustering.
export function buildCorpusRow(job, { ingestSource = 'live', fileHash, fileSizeBytes, dataUseTerms, now = Date.now() } = {}) {
  const result = resultObject(job?.result);
  const signal = result?.ai_signal && typeof result.ai_signal === 'object' ? result.ai_signal : {};
  const bugcheck = signal.bugcheck || {};
  const crash = signal.crash || {};
  const target = signal.target || {};
  const size = Number(fileSizeBytes ?? job?.file_size_bytes);
  return {
    job_id: String(job.id),
    ingest_source: ingestSource,
    ingested_at: new Date(now).toISOString(),
    file_hash: text(fileHash),
    status: text(job.status),
    mode: text(job.mode),
    dump_type: text(job.dump_type),
    canonical_type: text(job.canonical_type),
    detected_profile: text(job.detected_profile),
    variant_key: text(job.variant_key),
    file_size_bytes: Number.isFinite(size) && size > 0 ? Math.trunc(size) : null,
    submitted_at: isoOrNull(job.submitted_at),
    started_at: isoOrNull(job.started_at),
    completed_at: isoOrNull(job.completed_at),
    error: text(job.error),
    error_category: text(job.error_category),
    failure_reason: text(job.failure_reason),
    bugcheck_code: text(bugcheck.code),
    bugcheck_name: text(bugcheck.name),
    failure_bucket: text(crash.failureBucketId),
    symbol_name: text(crash.symbolName),
    module_name: text(crash.moduleName),
    image_name: text(crash.imageName),
    image_version: text(crash.imageVersion),
    process_name: text(crash.processName),
    os_version: text(target.os_version),
    arch: text(target.arch),
    raw_output_pruned: result?.raw_output_pruned === true,
    data_use_terms: text(dataUseTerms),
    result
  };
}

// insertAll takes a JSON column as a string holding JSON, so the size that
// counts is the string's, escaped once more. `stdout` is the concatenation of
// the per-command `sections`, so it is the first field dropped (and flagged) if
// a rare giant result would exceed the request limit. If that is not enough the
// largest fields follow, named in `omitted_for_size` (issue #221); `lossy` then
// says the row no longer holds everything.
const FIT_METADATA_KEYS = new Set(['stdout_omitted_for_size', 'omitted_for_size']);

function fitResult(result) {
  if (result === null || typeof result !== 'object') return { json: result === null ? null : JSON.stringify(result), lossy: false };
  const sizeOf = value => Buffer.byteLength(JSON.stringify(JSON.stringify(value) ?? null));
  if (sizeOf(result) <= MAX_ROW_BYTES) return { json: JSON.stringify(result), lossy: false };
  const out = { ...result };
  if (typeof out.stdout === 'string') {
    out.stdout = null;
    out.stdout_omitted_for_size = true;
  }
  const omitted = [];
  if (sizeOf(out) > MAX_ROW_BYTES) {
    const bySize = Object.entries(out)
      .filter(([key, value]) => !FIT_METADATA_KEYS.has(key) && value !== null)
      .map(([key, value]) => [key, sizeOf(value)])
      .sort((a, b) => b[1] - a[1]);
    for (const [key] of bySize) {
      if (sizeOf(out) <= MAX_ROW_BYTES) break;
      out[key] = null;
      omitted.push(key);
      out.omitted_for_size = omitted;
    }
  }
  return { json: JSON.stringify(out), lossy: omitted.length > 0 };
}

export function toInsertAllRow(row) {
  return { ...row, result: fitResult(row.result).json };
}

function jsonValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return { text: value }; }
  }
  return value;
}

export function buildAiReportRow(entry, { now = Date.now(), reportId } = {}) {
  return {
    report_id: reportId,
    created_at: new Date(now).toISOString(),
    origin: text(entry.origin) || 'web',
    source: text(entry.source),
    prompt_type: text(entry.promptType),
    job_id: text(entry.jobId),
    file_hash: text(entry.fileHash),
    provider: text(entry.provider),
    model: text(entry.model),
    model_version: text(entry.modelVersion),
    service_tier: text(entry.serviceTier),
    route: text(entry.route),
    prompt_text: typeof entry.promptText === 'string' ? entry.promptText : entry.promptText == null ? null : JSON.stringify(entry.promptText),
    response_text: text(entry.responseText),
    report: jsonValue(entry.report),
    final_report: jsonValue(entry.finalReport),
    usage: jsonValue(entry.usage),
    prompt_omitted_for_size: false,
    data_use_terms: text(entry.dataUseTerms),
    // True only for prompts the server built from the job's own evidence
    // (issue #147); only these may become a job's AI facts.
    prompt_verified: entry.promptVerified === true
  };
}

// JSON columns travel as strings in insertAll. If a row would exceed the request
// limit the prompt is dropped (and flagged), then the raw response and the
// reports, until it fits (issue #221).
export function toAiInsertAllRow(row) {
  const out = { ...row };
  for (const key of ['report', 'final_report', 'usage']) {
    out[key] = row[key] === null ? null : JSON.stringify(row[key]);
  }
  for (const key of ['prompt_text', 'response_text', 'report', 'final_report']) {
    if (Buffer.byteLength(JSON.stringify(out)) <= MAX_ROW_BYTES) break;
    if (key === 'prompt_text') out.prompt_omitted_for_size = true;
    out[key] = null;
  }
  return out;
}

export function createWinDbgCorpusRecorder({
  dataset = 'bsod_corpus',
  table = 'windbg_analyses',
  aiTable = 'ai_reports',
  projectId,
  getAccessToken,
  fetchImpl = globalThis.fetch,
  markArchived = async () => {},
  isEnabled = () => true,
  logger = console,
  now = () => Date.now()
} = {}) {
  if (![dataset, table, aiTable].every(name => IDENTIFIER_RE.test(name))) {
    throw new TypeError('BigQuery dataset/table names must be plain identifiers');
  }
  const { accessToken, projectIdentifier } = createGcpMetadataAuth({ projectId, getAccessToken, fetchImpl });
  const recent = new Map(); // job id -> settled? for jobs this instance stored (false: still to acknowledge)
  const inFlight = new Map(); // job id -> the record() running for it

  async function insert(targetTable, insertId, json) {
    const projectName = await projectIdentifier();
    const res = await fetchImpl(
      `${BIGQUERY}/projects/${projectName}/datasets/${dataset}/tables/${targetTable}/insertAll`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: [{ insertId, json }] }),
        signal: AbortSignal.timeout(INSERT_TIMEOUT_MS)
      }
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `BigQuery insertAll HTTP ${res.status}`);
    if (body.insertErrors?.length) {
      const first = body.insertErrors[0]?.errors?.[0];
      throw new Error(`BigQuery rejected row: ${first?.location || ''} ${first?.message || 'unknown error'}`.trim());
    }
  }

  function remember(jobId, settled) {
    recent.set(jobId, settled);
    if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value);
  }

  async function acknowledge(jobId) {
    try {
      await markArchived([jobId]);
      remember(jobId, true);
    } catch (error) {
      logger.warn?.('corpus.ack_failed', { jobId, error: error?.message || String(error) });
    }
  }

  // Returns true once the row is stored (and acknowledged, best-effort), false
  // when nothing was stored by this call. Ids are compared as strings, polls that
  // arrive while a job is being stored share that work (issue #203), and a failed
  // acknowledgement is tried again on the next poll (issue #220).
  async function record(job, meta = {}) {
    if (!isEnabled() || !job?.id || mapWinDbgJobStatus(job.status) !== 'completed') return false;
    const id = String(job.id);
    if (inFlight.has(id)) {
      await inFlight.get(id);
      return false;
    }
    const work = recent.has(id)
      ? (recent.get(id) ? Promise.resolve(false) : acknowledge(id).then(() => false))
      : store(job, meta);
    inFlight.set(id, work);
    try {
      return await work;
    } finally {
      inFlight.delete(id);
    }
  }

  async function store(job, meta) {
    const row = buildCorpusRow(job, { ...meta, ingestSource: 'live', now: now() });
    const { json, lossy } = fitResult(row.result);
    try {
      await insert(table, row.job_id, { ...row, result: json });
    } catch (error) {
      logger.warn?.('corpus.insert_failed', { jobId: row.job_id, error: error?.message || String(error) });
      return false;
    }
    // WinDbg-API prunes the raw output of acknowledged jobs: keep its copy when
    // this row had to leave evidence out.
    remember(row.job_id, lossy);
    if (lossy) logger.warn?.('corpus.row_trimmed', { jobId: row.job_id });
    else await acknowledge(row.job_id);
    return true;
  }

  // One freshly generated AI report, joinable to windbg_analyses by job_id / file_hash.
  async function recordAiReport(entry = {}) {
    if (!isEnabled() || !entry.report) return false;
    const row = buildAiReportRow(entry, { now: now(), reportId: randomUUID() });
    try {
      await insert(aiTable, row.report_id, toAiInsertAllRow(row));
      return true;
    } catch (error) {
      logger.warn?.('corpus.ai_insert_failed', { jobId: row.job_id, error: error?.message || String(error) });
      return false;
    }
  }

  return { record, recordAiReport };
}
