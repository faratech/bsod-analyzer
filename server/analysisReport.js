// Pure AI-report parsing/validation shared by server.js and offline scripts
// (scripts/regenerate-ai-reports.mjs). No I/O.
import {
  WINDBG_OUTPUT_MARKER,
  WINDBG_PREFIX,
  WINDBG_RAW_NOTE,
  WINDBG_STRUCTURED_NOTE,
  wrapWithEvidence
} from '../shared/promptTemplates.js';
import { sanitizeWinDbgEvidence } from '../shared/promptRedaction.js';

// Server-built WinDBG prompts name the dump with this constant. The real name
// is client- or forum-supplied text, and a prompt whose report lands in the
// shared per-file cache entry or a job-linked corpus row must not carry any
// (issue #145); the WinDBG evidence already identifies the crash.
export const SERVER_PROMPT_FILE_NAME = 'crash.dmp';
const DUMP_TYPES = new Set(['minidump', 'kernel']);

// Charset-clamped so a caller-supplied name can never carry prose.
function promptFileName(value) {
  const name = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64);
  return /[A-Za-z0-9]/.test(name) ? name : SERVER_PROMPT_FILE_NAME;
}

// Per-dump tail of the WinDBG prompt (after the shared, cache-stable
// WINDBG_PREFIX): file info plus the sanitized/redacted structured signal or
// raw excerpt (#453).
export function buildWinDbgEvidence({ fileName, dumpType, fileSize, analysisForPrompt, structured }) {
  const size = /^\d{1,15}$/.test(String(fileSize ?? '')) ? `${fileSize} bytes` : 'unknown';
  const safeEvidence = sanitizeWinDbgEvidence(String(analysisForPrompt ?? ''));
  return `**File Information:**
- Filename: ${promptFileName(fileName)}
- Dump Type: ${DUMP_TYPES.has(dumpType) ? dumpType : 'unknown'}
- File Size: ${size}

${WINDBG_OUTPUT_MARKER}
${structured ? WINDBG_STRUCTURED_NOTE : WINDBG_RAW_NOTE}
\`\`\`${structured ? 'json' : ''}
${safeEvidence}
\`\`\``;
}

// The WinDBG prompt the server builds from a job's own structured signal
// (issues #145/#147). generateContent sends this instead of the browser's text
// whenever it can load the evidence of a job the session owns, so nothing the
// client wrote reaches the model, the shared per-file cache entry or a
// job-linked corpus row. When maxPromptChars is supplied (#452), the evidence
// body is trimmed to fit while keeping the closing fence intact.
export function buildServerWinDbgPrompt({ analysisSignalText, dumpType, fileSize, maxPromptChars }) {
  let signal = String(analysisSignalText ?? '').trim();
  const build = text => wrapWithEvidence(WINDBG_PREFIX, buildWinDbgEvidence({
    fileName: SERVER_PROMPT_FILE_NAME,
    dumpType,
    fileSize,
    analysisForPrompt: text,
    structured: true
  }));
  let prompt = build(signal);
  if (Number.isFinite(maxPromptChars) && maxPromptChars > 0 && prompt.length > maxPromptChars) {
    const overhead = prompt.length - sanitizeWinDbgEvidence(signal).length;
    const budget = Math.max(0, maxPromptChars - overhead);
    const trimmed = sanitizeWinDbgEvidence(signal).slice(0, budget);
    prompt = build(trimmed);
    if (prompt.length > maxPromptChars) prompt = prompt.slice(0, maxPromptChars);
  }
  return prompt;
}

// Dump type and size from a browser-built WinDBG prompt, accepted only in the
// builder's exact shapes (an enum and a number) for the server rebuild above.
export function winDbgPromptFileFacts(promptText) {
  const text = String(promptText || '');
  return {
    dumpType: /^- Dump Type: (minidump|kernel)$/m.exec(text)?.[1],
    fileSize: /^- File Size: (\d{1,15}) bytes$/m.exec(text)?.[1]
  };
}

// True when a browser-built prompt carries this WinDBG structured signal
// verbatim (the client forwards analysisSignalText unchanged). Only such a
// prompt's report may share the per-file cache entry: otherwise one uploader
// could plant a report written from invented evidence for everyone else.
//
// The check is structural, not a substring search. The tail after
// WINDBG_OUTPUT_MARKER must be exactly: one builder note line, then the fenced
// block that IS the signal, byte-for-byte, closing the prompt. Anything else —
// appended "debugger correction" prose after the block, a fabricated block
// with the real signal elsewhere, or steering prose between the marker and the
// fence — fails the gate and falls back to the attacker-private prompt-keyed
// entry (issue #113).
export function promptCarriesWinDbgSignal(promptText, analysisSignalText) {
  const signal = typeof analysisSignalText === 'string' ? analysisSignalText.trim() : '';
  if (!signal) return false;
  const text = String(promptText || '');
  const at = text.indexOf(WINDBG_OUTPUT_MARKER);
  if (at < 0) return false;
  const tail = text.slice(at + WINDBG_OUTPUT_MARKER.length);
  const notes = [WINDBG_STRUCTURED_NOTE, WINDBG_RAW_NOTE]
    .map(note => note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const shape = new RegExp(`^\\n(?:${notes})\\n\`\`\`(?:json)?[ \\t]*\\n([\\s\\S]*)\\n\`\`\`[ \\t]*$`);
  const block = tail.match(shape);
  if (!block) return false;
  const candidate = block[1].trim();
  return candidate === signal || candidate === sanitizeWinDbgEvidence(signal).trim();
}

// Weaker companion for callers that only need the prompt to be *consistent
// with* the upstream evidence rather than to prove cache provenance (crash-
// signal recording merges server-fetched evidence regardless): the signal text
// appears somewhere in the prompt. The strict check above remains the gate for
// sharing the per-file cache entry.
export function promptIncludesWinDbgSignal(promptText, analysisSignalText) {
  const signal = typeof analysisSignalText === 'string' ? analysisSignalText.trim() : '';
  if (!signal) return false;
  const text = String(promptText || '');
  if (text.includes(signal)) return true;
  const sanitized = sanitizeWinDbgEvidence(signal).trim();
  return Boolean(sanitized) && text.includes(sanitized);
}

export function extractJsonText(text) {
  let jsonText = String(text || '').trim();
  if (jsonText.startsWith('```json')) {
    jsonText = jsonText.replace(/^```json\s*/i, '').replace(/\s*```$/, '');
  } else if (jsonText.startsWith('```')) {
    jsonText = jsonText.replace(/^```\s*/, '').replace(/\s*```$/, '');
  }
  jsonText = jsonText.trim();
  if (!jsonText.startsWith('{')) {
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (jsonMatch) jsonText = jsonMatch[0];
  }
  return jsonText;
}

export function sanitizeString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

export function sanitizeStringArray(value, maxItems = 12, maxLength = 600) {
  if (!Array.isArray(value)) return null;
  const sanitized = value
    .map(item => sanitizeString(item, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
  return sanitized.length > 0 ? sanitized : null;
}

// A string, or a number the model did not quote; undefined for anything else.
function textField(value, maxLength) {
  return sanitizeString(Number.isFinite(value) ? String(value) : value, maxLength) ?? undefined;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// The named text fields of an object; undefined when none is usable.
function pickText(value, keys, maxLength) {
  if (!isPlainObject(value)) return undefined;
  const picked = {};
  for (const key of keys) {
    const text = textField(value[key], maxLength);
    if (text !== undefined) picked[key] = text;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

const REPORT_TEXT_FIELDS = [
  'bugCheckCode', 'failureBucketId', 'symbolName', 'imageName', 'imageVersion',
  'imageBuild', 'moduleName', 'faultAddress'
];
const SYSTEM_INFO_FIELDS = ['windowsVersion', 'kernelBuild', 'kernelImageVersion', 'systemUptime', 'processName'];

function normalizeBugCheck(value) {
  const bugCheck = pickText(value, ['code', 'name'], 256);
  if (!bugCheck) return undefined;
  // The prompt schema asks for plain values, the WinDBG merge writes { value, meaning }.
  if (Array.isArray(value.parameters)) {
    bugCheck.parameters = value.parameters
      .map(p => (isPlainObject(p) ? pickText(p, ['value', 'meaning'], 1000) : textField(p, 1000)))
      .filter(Boolean)
      .slice(0, 8);
  }
  return bugCheck;
}

function normalizeCallStack(value) {
  if (!Array.isArray(value)) return undefined;
  return value
    .map(frame => pickText(frame, ['address', 'module', 'function', 'offset'], 1000))
    .filter(Boolean)
    .slice(0, 64);
}

function normalizeLoadedModules(value) {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(m => isPlainObject(m) && textField(m.name, 256))
    .map(m => ({
      ...pickText(m, ['name', 'base', 'size', 'timestamp', 'version'], 256),
      isCulprit: m.isCulprit === true
    }))
    .slice(0, 64);
}

function normalizeRegisters(value) {
  if (!isPlainObject(value)) return undefined;
  return pickText(value, Object.keys(value).filter(key => /^[a-z][a-z0-9]{1,7}$/i.test(key)).slice(0, 40), 64);
}

function normalizeHardwareError(value) {
  if (!isPlainObject(value)) return undefined;
  // An explicit boolean wins: models answer "no hardware error" as
  // { isHardwareError: false, errorType: "None" } (issue #247). Infer from
  // errorType/type only when the flag is absent.
  const isHardwareError = typeof value.isHardwareError === 'boolean'
    ? value.isHardwareError
    : Boolean(value.errorType || value.type);
  if (!isHardwareError) return undefined;
  const details = typeof value.details === 'string' ? [value.details] : value.details;
  return {
    isHardwareError,
    errorType: textField(value.errorType, 256) || textField(value.type, 256) || 'Hardware error',
    component: textField(value.component, 256) || 'Unknown',
    severity: textField(value.severity, 128) || 'fatal',
    details: sanitizeStringArray(details, 12, 800) || [],
    recommendations: sanitizeStringArray(value.recommendations, 10, 800) || []
  };
}

// Keeps only the fields of AnalysisReportData (types.ts), typed and bounded: the
// result is cached and returned to browsers and API clients (issue #209).
// `serverMerged` marks a report this server assembled from WinDBG output; only
// then may it carry the raw output and the AI-availability marks, which a model
// could otherwise claim for itself.
export function normalizeAnalysisReport(report, { serverMerged = false } = {}) {
  if (!isPlainObject(report)) return null;

  const summary = sanitizeString(report.summary, 1000);
  const probableCause = sanitizeString(report.probableCause, 4000);
  const culprit = sanitizeString(report.culprit, 512);
  const recommendations = sanitizeStringArray(report.recommendations, 12, 800);

  if (!summary || !probableCause || !culprit || !recommendations) {
    return null;
  }

  const normalized = {
    summary,
    probableCause,
    culprit,
    recommendations,
    ...pickText(report, REPORT_TEXT_FIELDS, 1000)
  };
  const optional = {
    bugCheck: normalizeBugCheck(report.bugCheck),
    crashLocation: pickText(report.crashLocation, ['module', 'address', 'offset'], 256),
    registers: normalizeRegisters(report.registers),
    loadedModules: normalizeLoadedModules(report.loadedModules),
    hardwareError: normalizeHardwareError(report.hardwareError),
    systemInfo: pickText(report.systemInfo, SYSTEM_INFO_FIELDS, 512),
    callStack: normalizeCallStack(report.callStack)
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) normalized[key] = value;
  }

  if (Array.isArray(report.driverWarnings)) {
    // Filter out malformed driver warnings (AI sometimes returns entries with empty fields)
    normalized.driverWarnings = report.driverWarnings
      .filter(isPlainObject)
      .map(w => ({
        driverName: sanitizeString(w.driverName || w.name, 256),
        displayName: sanitizeString(w.displayName || w.name || w.driverName, 512),
        manufacturer: sanitizeString(w.manufacturer, 256) || 'Unknown',
        category: sanitizeString(w.category, 128) || 'other',
        issues: sanitizeStringArray(w.issues, 10, 500) ||
          (sanitizeString(w.description, 500) ? [sanitizeString(w.description, 500)] : []),
        recommendations: sanitizeStringArray(w.recommendations, 10, 500) || [],
        isAssociatedWithBugCheck: !!w.isAssociatedWithBugCheck
      }))
      .filter(w => w.driverName && w.displayName && w.manufacturer)
      .slice(0, 20);
  }
  if (Array.isArray(report.parameterAnalysis)) {
    // Filter out malformed parameter analysis entries
    normalized.parameterAnalysis = report.parameterAnalysis
      .map(p => pickText(p, ['parameter', 'rawValue', 'decoded', 'significance'], 1000))
      .filter(p => p?.rawValue && p.decoded)
      .slice(0, 12);
  }

  if (serverMerged) {
    if (typeof report.rawWinDbgOutput === 'string') normalized.rawWinDbgOutput = report.rawWinDbgOutput;
    if (typeof report.aiAvailable === 'boolean') normalized.aiAvailable = report.aiAvailable;
    const aiError = textField(report.aiError, 512);
    if (aiError) normalized.aiError = aiError;
  }

  return normalized;
}

export function parseAndValidateAnalysisReport(text) {
  const jsonText = extractJsonText(text);
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { valid: false, reason: 'AI response was not valid JSON' };
  }

  // Any unexpected shape must fail validation (refundable INVALID_AI_RESPONSE),
  // never throw out of the route after the quota commit (issue #254).
  let report;
  try {
    report = normalizeAnalysisReport(parsed);
  } catch {
    report = null;
  }
  if (!report) {
    return { valid: false, reason: 'AI response did not match the analysis report schema' };
  }

  return { valid: true, report, text: JSON.stringify(report) };
}
