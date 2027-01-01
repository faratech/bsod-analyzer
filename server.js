import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { GoogleGenAI } from '@google/genai';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import crypto from 'crypto';
import { SECURITY_CONFIG } from './serverConfig.js';
import { PROMPT_SHAPES, SYSTEM_INSTRUCTION_ANALYSIS, WINDBG_PREFIX, wrapWithEvidence } from './shared/promptTemplates.js';
import fs from 'fs';
import os from 'os';
import JSZip from 'jszip';
import {
  ALLOWED_EXTENSIONS,
  DUMP_EXTENSIONS,
  FILE_LIMITS,
  detectArchiveType,
  getFileExtension,
  sanitizeUploadFileName,
  validatePathEntry,
  validateUploadedBuffer
} from './shared/ingestPolicy.js';
import {
  DEFAULT_WINDBG_API_BASE_URL,
  extractWinDbgAnalysisPackage,
  getWinDbgJob,
  markWinDbgJobsArchived,
  mapWinDbgJobStatus,
  normalizeWinDbgApiBaseUrl,
  submitWinDbgJob,
  toLegacyWinDbgStatusResponse,
  winDbgJobErrorLogFields
} from './shared/windbgApiClient.js';
import {
  mapStructuredSignalToReport,
  mergeReportWithWinDbgFields,
  parseWinDbgOutput
} from './shared/windbgReportFields.js';
import { isForumIdentityEnabled, resolveForumIdentityFromCookies } from './services/forumIdentity.js';
import { winDbgUpstreamFailureCode, winDbgUpstreamHttpStatus, windbgUploadFailureResponse } from './server/windbgUploadFailure.js';
import { isUnconfirmedSubmitFailure } from './server/windbgSubmitFailure.js';
import { classifyRequestError } from './server/requestErrors.js';
import { analyzeHeldSubmissionResponse, analyzeSubmitFailureResponse, createExternalJobCodec, createExternalJobResolver, createExternalSubmissionReuse, isExternalJobUid } from './server/externalJobs.js';
import {
  createFastifyCompatApp,
  jsonParser,
  staticMiddleware
} from './server/fastifyCompat.js';
import { createMaintenanceMiddleware } from './server/maintenance.js';
import { createShutdownCoordinator } from './server/shutdown.js';
import { createPathShapeMiddleware } from './server/requestPath.js';
import {
  createRateLimiterFactory,
  jsonRateLimitHandler,
  normalizeRateLimitIp
} from './server/rateLimit.js';
import { createUploadHandler } from './server/uploadHandler.js';
import {
  CSP_EMBED_HEADER,
  CSP_HEADER,
  CSP_MODE,
  EMBEDDABLE_PATHS,
  computeInlineScriptSources,
  createSecurityHeadersMiddleware
} from './server/securityHeaders.js';
import { createCspReportCollector, registerCspReportRoute } from './server/cspReport.js';
import {
  DEFAULT_DAILY_WINDOW_DAYS,
  DEFAULT_SNAPSHOT_TTL_SECONDS,
  createStatsStore
} from './server/statsStore.js';
import { extractStatsFacts } from './server/stats.js';
import { createGcsJsonReader } from './server/gcsJson.js';
import { createGcsStatsSource } from './server/statsGcsSource.js';
import { createWinDbgCorpusRecorder } from './server/windbgCorpus.js';
import { windbgFailureLogFields } from './server/windbgFailureLog.js';
import {
  createExternalWinDbgSubmit,
  createExternalWinDbgSubmitter,
  createWinDbgUploadCapGate,
  createWinDbgUploadSubmitter,
  DEFAULT_WINDBG_UPLOAD_RESPONSE_BUDGET_MS,
  resolveUploadResponseBudgetMs
} from './server/windbgUploadSubmit.js';
import { createCrashPriors, extractPromptSignal } from './server/crashPriors.js';
import { createCrashSignalRecorder } from './server/crashSignal.js';
import { createConcurrencyLimiter } from './server/concurrency.js';
import { classifyRequestPath } from './server/blockedPaths.js';
import { MIME_TYPES as STATIC_MIME_TYPES, staticHeadersFor, createStaticRedirectMiddleware } from './server/staticPolicy.js';
import { createCorsOriginCheck } from './server/corsPolicy.js';
import { ALL_SESSION_COOKIES, LEGACY_SESSION_COOKIES, presentedSessionCookies } from './server/sessionCookies.js';
import {
  DEFAULT_FORUM_MCP_URL,
  createForumMcpClient,
  createForumRelatedService,
  registerForumRelatedRoute
} from './server/forumRelated.js';
import { requireDataUseTerms } from './server/dataUseTerms.js';
import { registerBsodAiRoutes } from './server/bsodAiRoute.js';
import { redactPublicReportText } from './shared/reportFacts.js';
import { createPassCodec, createStrikeTracker } from './server/bsodAi.js';
import { createHtmlDocuments, normalizeRoutePath, prerenderedRouteKey } from './server/htmlDocuments.js';
import { DATA_USE_TERMS_VERSION } from './shared/dataUseTerms.js';
import {
  SERVER_PROMPT_FILE_NAME,
  buildServerWinDbgPrompt,
  buildWinDbgEvidence,
  normalizeAnalysisReport,
  parseAndValidateAnalysisReport,
  promptCarriesWinDbgSignal,
  winDbgPromptFileFacts
} from './server/analysisReport.js';
import { registerStatsRoute } from './server/statsRoute.js';
import { createPeerIpResolver } from './server/peerIp.js';
import { createTurnstileReplayGuard } from './server/turnstile.js';
import { createFileHandleCodec, createSessionCodec } from './server/sessionToken.js';
import { exchangeSession } from './server/ssoSession.js';
import {
  createProviderQuotaStore,
  createSessionQuotaStore,
  providerBackoffFor,
  settleFailedProviderReservation,
  settleProviderTokenReservation
} from './server/quotaStore.js';
import { createQuotaLedger, createSharedCounterStoreFromEnv } from './server/sharedCounters.js';
import { createOpenAIFreeBudget } from './server/openaiFreeTier.js';
import { createAIDeadline, aiRequestDeadlineMs } from './server/aiDeadline.js';
import { parsePositiveIntEnv, parseTrustProxyHops, readEnvSwitches, warnRetiredEnv } from './server/envConfig.js';
import { createArchiveDumpExtractor, selectAnalyzableDump } from './server/archiveExtract.js';
import { shouldRefund, refundCapFor, classifyQuotaFailure } from './server/quotaPolicy.js';
import {
  createStatsInsightService,
  registerStatsInsightRoute
} from './server/statsInsight.js';
import {
  AIProviderError,
  DEFAULT_DEEPSEEK_API_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  generateDeepSeekContent,
  generateOpenRouterContent,
  generateOpenAIContent,
  generateExperientialContent,
  conservativeChatInputTokenReservation,
  isOpenAIFreeTier,
  DEFAULT_OPENROUTER_BASE_URL,
  DEFAULT_OPENROUTER_FREE_MODEL,
  DEFAULT_OPENAI_FREE_MODEL,
  DEFAULT_EXPERIENTIAL_MODEL,
  getAIProviderForModel,
  getCachedAIReportForModel,
  isSupportedAIModel
} from './services/aiProvider.js';

import {
  initCache,
  initCacheCompression,
  hashContent,
  getPromptCacheKey,
  getCachedAnalysis,
  setCachedAnalysis,
  isAnalysisCached,
  isCacheEnabled,
  disableRedis,
  getRedisDisabledReason,
  checkCacheConnection
} from './services/cache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function readPackageManager() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
    return typeof pkg.packageManager === 'string' ? pkg.packageManager : null;
  } catch {
    return null;
  }
}

const PACKAGE_MANAGER = readPackageManager();
const NPM_VERSION = PACKAGE_MANAGER?.startsWith('npm@') ? PACKAGE_MANAGER.slice(4) : null;

// ---------------------------------------------------------------------------
// Structured logging
// Cloud Run auto-parses any JSON line on stdout into Cloud Logging's jsonPayload
// and reads `severity` as the log level. Querying `jsonPayload.event="..."`
// then lets us chart metrics (cache hit rate, token spend, WinDBG failures)
// directly from the log stream — no separate metrics pipeline needed.
// ---------------------------------------------------------------------------
function emitJsonLog(severity, event, fields) {
  try {
    process.stdout.write(JSON.stringify({ severity, event, ...fields }) + '\n');
  } catch {
    // Fallback if a field contains a cycle or BigInt.
    process.stdout.write(JSON.stringify({ severity, event, message: 'log serialization failed' }) + '\n');
  }
}
const log = {
  info:  (event, fields = {}) => emitJsonLog('INFO',    event, fields),
  warn:  (event, fields = {}) => emitJsonLog('WARNING', event, fields),
  error: (event, fields = {}) => emitJsonLog('ERROR',   event, fields),
};

const envWarn = ({ event, ...fields }) => log.warn(event, fields);
// On/off switches, parsed once (1/true/yes/on, 0/false/no/off; unknown values
// warn and keep the safe side).
const ENV_SWITCHES = readEnvSwitches(process.env, { warn: envWarn });
// Leftover variables of retired provider legs (issue #323) are ignored; one
// `env.ignored` warning names them.
warnRetiredEnv(process.env, { warn: envWarn });

const PORT = process.env.PORT || 8080;
const ENABLE_H2C = String(process.env.ENABLE_H2C || 'false').toLowerCase() === 'true';
const HTTP2_SESSION_TIMEOUT_MS = readPositiveInt('HTTP2_SESSION_TIMEOUT_MS', 72_000);

// Trust proxy headers (required for Cloud Run). With Cloudflare in front of
// Cloud Run, the X-Forwarded-For chain is [user-ip, cloudflare-edge-ip] as the
// platform appends its view of the connecting peer. TRUST_PROXY_HOPS defaults
// to 2 to walk past both hops.
// Validated once (integer >= 1) and the same value goes to Fastify and the
// peer resolver (issue #292).
const TRUST_PROXY_HOPS = parseTrustProxyHops(process.env, { warn: envWarn });
const TRUST_PROXY_VALUE = TRUST_PROXY_HOPS;
const app = createFastifyCompatApp({
  // External API job ids are signed tokens carrying the job metadata (~300-500 chars).
  maxParamLength: 1024,
  http2: ENABLE_H2C,
  http2SessionTimeout: HTTP2_SESSION_TIMEOUT_MS,
  trustProxy: TRUST_PROXY_VALUE,
  // Small global limit; only the multipart upload routes accept the upload
  // cap (issue #288). No body is buffered before the middleware stack anyway.
  bodyLimit: SECURITY_CONFIG.api.maxRequestSize,
  routeBodyLimits: {
    '/api/windbg/upload': SECURITY_CONFIG.api.maxUploadRequestSize,
    '/api/extract-archive': SECURITY_CONFIG.api.maxUploadRequestSize,
    '/api/analyze': SECURITY_CONFIG.api.maxUploadRequestSize
  },
  compression: {
    enabled: true,
    threshold: 1024,
    forceThreshold: 512,
    forceEncoding: req => isFromCloudflare(req) ? 'zstd' : null
  }
});
app.set('trust proxy', TRUST_PROXY_VALUE);

const MAX_RAW_FILE_SIZE = SECURITY_CONFIG.api.maxRawFileSize;
const MAX_UPLOAD_REQUEST_SIZE = SECURITY_CONFIG.api.maxUploadRequestSize;
const MAX_EXTRACTED_ARCHIVE_SIZE = SECURITY_CONFIG.api.maxExtractedArchiveSize;
const MAX_ARCHIVE_FILE_COUNT = FILE_LIMITS.maxArchiveFileCount;
const MAX_ARCHIVE_COMPRESSION_RATIO = FILE_LIMITS.maxCompressionRatio;
// SHA-256 file identity (shared/hash.js, issue #146).
const HASH_RE = /^[a-f0-9]{64}$/i;
const TURNSTILE_ACTION = process.env.TURNSTILE_ACTION || 'file-upload';
const AI_MAX_PROMPT_CHARS = readPositiveInt('AI_MAX_PROMPT_CHARS', 250_000);
// Output budget for an analysis response. On a reasoning model the reasoning trace
// is charged against the same budget as the answer, so a cap sized for the JSON
// alone gets consumed by the reasoning and the object is cut off mid-string —
// surfacing as finishReason "LENGTH" and "AI response was not valid JSON". This is
// a ceiling, not a target: a model that finishes early is billed for what it used.
const AI_MAX_OUTPUT_TOKENS = readPositiveInt('AI_MAX_OUTPUT_TOKENS', 16_384);
const GEMINI_TIMEOUT_MS = readPositiveInt('GEMINI_TIMEOUT_MS', 60_000);
// DeepSeek runs with a reasoning trace, so it is materially slower than a
// straight completion and gets its own budget rather than inheriting Gemini's.
// AI_REQUEST_DEADLINE_MS below caps it, and the chain, per request.
const DEEPSEEK_TIMEOUT_MS = readPositiveInt('DEEPSEEK_TIMEOUT_MS', 120_000);
// Budget for the whole provider chain of one request (default 90 s, under
// Cloudflare's 100 s origin timeout): every leg above is capped by what
// remains of it (server/aiDeadline.js, issue #255).
const AI_REQUEST_DEADLINE_MS = aiRequestDeadlineMs(process.env, { warn: envWarn });
const DEEPSEEK_API_BASE_URL = process.env.DEEPSEEK_API_BASE_URL || DEFAULT_DEEPSEEK_API_BASE_URL;
// OpenRouter free-tier failover: used when the DeepSeek account cannot serve
// requests (out of credits, auth revoked). Unset key = failover disabled.
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL;
const OPENROUTER_FREE_MODEL = process.env.OPENROUTER_FREE_MODEL || DEFAULT_OPENROUTER_FREE_MODEL;
// OpenAI data-sharing incentive (complimentary tokens): gpt-6-luna is used
// FIRST each UTC day while the free quota lasts, then the chain falls back to
// DeepSeek -> OpenRouter. OPENAI_ADMIN_KEY enables an org-wide usage cross-check.
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_ADMIN_KEY = process.env.OPENAI_ADMIN_KEY;
const OPENAI_FREE_MODEL = process.env.OPENAI_FREE_MODEL || DEFAULT_OPENAI_FREE_MODEL;
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const OPENAI_FREE_DAILY_TOKEN_CAP = readPositiveInt('OPENAI_FREE_DAILY_TOKEN_CAP', 10_000_000);
const OPENAI_FREE_SAFETY_BUFFER = readPositiveInt('OPENAI_FREE_SAFETY_BUFFER', 250_000);
// Experiential Cloud is used only for the BSOD analyzer's OpenAI-compatible
// Luna leg. It is enabled when the Secret Manager key is present; the token
// budget is tracked per instance (server/quotaStore.js).
const EXPERIENTIAL_API_KEY = process.env.EXPLABS_API_KEY;
const EXPERIENTIAL_BASE_URL = process.env.EXPLABS_BASE_URL || 'https://api.experientiallabs.ai/v1';
const EXPERIENTIAL_MODEL = process.env.EXPLABS_MODEL || DEFAULT_EXPERIENTIAL_MODEL;
const EXPERIENTIAL_DAILY_INPUT_LIMIT = readPositiveInt('EXPLABS_DAILY_INPUT_LIMIT', 15_000_000);
const EXPERIENTIAL_DAILY_OUTPUT_LIMIT = readPositiveInt('EXPLABS_DAILY_OUTPUT_LIMIT', 3_000_000);
const EXPERIENTIAL_HOURLY_INPUT_LIMIT = readPositiveInt('EXPLABS_HOURLY_INPUT_LIMIT', 3_000_000);
const EXPERIENTIAL_HOURLY_OUTPUT_LIMIT = readPositiveInt('EXPLABS_HOURLY_OUTPUT_LIMIT', 750_000);
const EXPERIENTIAL_DAILY_INPUT_BUFFER = readPositiveInt('EXPLABS_DAILY_INPUT_BUFFER', 250_000);
const EXPERIENTIAL_DAILY_OUTPUT_BUFFER = readPositiveInt('EXPLABS_DAILY_OUTPUT_BUFFER', 50_000);
const EXPERIENTIAL_HOURLY_INPUT_BUFFER = readPositiveInt('EXPLABS_HOURLY_INPUT_BUFFER', 50_000);
const EXPERIENTIAL_HOURLY_OUTPUT_BUFFER = readPositiveInt('EXPLABS_HOURLY_OUTPUT_BUFFER', 12_500);

// BSOD AI chat (server/bsodAiRoute.js). Off unless BSOD_AI_CHAT_ENABLED is set.
// The chat may use only this share of each free-provider budget (scans included),
// so a busy hour of questions cannot starve an analysis.
const BSOD_AI_CHAT_ENABLED = ENV_SWITCHES.bsodAiChatEnabled;
const BSOD_AI_CHAT_BUDGET_FRACTION = Math.min(1, Math.max(0.05, Number(process.env.BSOD_AI_CHAT_BUDGET_FRACTION) || 0.4));
const BSOD_AI_GLOBAL_DAILY_LIMIT = readPositiveInt('BSOD_AI_GLOBAL_DAILY_LIMIT', 3000);
// A chat answer is short; waiting longer than this is worse than resting.
const BSOD_AI_DEADLINE_MS = readPositiveInt('BSOD_AI_DEADLINE_MS', 30_000);
const BSOD_AI_TIER_LIMITS = {
  anon: { requests: readPositiveInt('BSOD_AI_ANON_LIMIT', 8), tokens: 60_000 },
  forum: { requests: readPositiveInt('BSOD_AI_FORUM_LIMIT', 20), tokens: 150_000 },
  premium: { requests: readPositiveInt('BSOD_AI_PREMIUM_LIMIT', 40), tokens: 300_000 }
};
// Cloud Run --max-instances. deploy-with-secret.sh and cloudbuild.yaml pass the
// value they deploy with (the GitHub trigger's inline build does not, so the
// default must match the service's --max-instances).
const MAX_INSTANCES = readPositiveInt('MAX_INSTANCES', 10);
// Free-tier budgets are split into this many per-instance shares; each
// provider's own quota errors still latch its route off (402 / quota 429).
// The default stays 2 until the provider budget itself counts in the shared
// quota store (issue #134 follow-up): binding that store does not share these
// budgets, and 1/MAX_INSTANCES shares would cut the free tier each running
// instance can use five-fold and push peak traffic to the paid legs. Set
// PROVIDER_QUOTA_SHARDS=<max instances> to opt into the hard per-instance bound.
const PROVIDER_QUOTA_SHARDS = readPositiveInt('PROVIDER_QUOTA_SHARDS', 2);
// Effort below 'high' is selectable now, but the default is unchanged: the vendor's
// accepted values are not verified here beyond 'high'/'max', which is all this code
// has ever sent, so a lower setting is opt-in and instantly revertible via env
// rather than something a deploy silently changes underneath the analysis quality.
const DEEPSEEK_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'max'];
const DEEPSEEK_REASONING_EFFORT = DEEPSEEK_REASONING_EFFORTS.includes(process.env.DEEPSEEK_REASONING_EFFORT)
  ? process.env.DEEPSEEK_REASONING_EFFORT
  : 'high';
const DEEPSEEK_THINKING_ENABLED = !['0', 'false', 'disabled'].includes(
  String(process.env.DEEPSEEK_THINKING || 'enabled').toLowerCase()
);
const TURNSTILE_TIMEOUT_MS = readPositiveInt('TURNSTILE_TIMEOUT_MS', 10_000);
// Upstream submit cap. On the browser upload route the response is answered
// within WINDBG_UPLOAD_RESPONSE_BUDGET_MS (default 90 s, clamped below
// Cloudflare's 100 s origin timeout) while the submit itself may run on to
// this cap so a retry can adopt the job it creates (issue #276).
const WINDBG_UPLOAD_TIMEOUT_MS = readPositiveInt('WINDBG_UPLOAD_TIMEOUT_MS', 240_000);
// Parsed strictly like every other integer env (issue #292), then clamped.
const WINDBG_UPLOAD_RESPONSE_BUDGET_MS = resolveUploadResponseBudgetMs(
  readPositiveInt('WINDBG_UPLOAD_RESPONSE_BUDGET_MS', DEFAULT_WINDBG_UPLOAD_RESPONSE_BUDGET_MS)
);
const WINDBG_POLL_TIMEOUT_MS = readPositiveInt('WINDBG_POLL_TIMEOUT_MS', 20_000);
const WINDBG_DOWNLOAD_TIMEOUT_MS = readPositiveInt('WINDBG_DOWNLOAD_TIMEOUT_MS', 60_000);
// The JSON output contract is now part of the cache-stable prefixes in
// shared/promptTemplates.js (LOCAL_DUMP_PREFIX / WINDBG_PREFIX), so it no
// longer needs to be appended after the dynamic evidence.

// Strict: digits (optional underscores) only; a malformed value logs
// env.invalid and keeps the default (server/envConfig.js, issue #292).
function readPositiveInt(name, fallback) {
  return parsePositiveIntEnv(process.env, name, fallback, { warn: envWarn });
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms).unref?.();
  return controller.signal;
}

async function withTimeout(operation, ms, message) {
  let timeoutHandle;
  const operationPromise = Promise.resolve().then(operation);
  operationPromise.catch(() => {});
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(message)), ms);
  });

  try {
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

// Cloudflare-published IP ranges live in server/peerIp.js alongside the
// proxy-chain trust rule: the immediate peer is read from the rightmost
// X-Forwarded-For entry ONLY when the chain carries at least TRUST_PROXY_HOPS
// entries (Cloudflare + Cloud Run append one each in production). A shorter
// chain means a proxy was skipped or the header was replaced, so the socket
// address is used instead — no header can spoof that. The ingress gate below
// and every IP-keyed rate limiter hang off these resolvers.
const {
  getImmediatePeerIp,
  hasTrustedXffChain,
  isFromCloudflare,
  getClientIp
} = createPeerIpResolver({ trustProxyHops: TRUST_PROXY_HOPS });

// Global security headers middleware (CSP strings + embeddable-path handling
// live in server/securityHeaders.js). The instance handle is kept so startup
// can hand over the inline-script hashes computed from the served HTML.
// Registered first so the ingress 403 and maintenance 503 carry them too.
const securityHeadersMiddleware = createSecurityHeadersMiddleware({
  cspHeader: CSP_HEADER,
  cspEmbedHeader: CSP_EMBED_HEADER,
  embeddablePaths: EMBEDDABLE_PATHS
});
app.use(securityHeadersMiddleware);

// Reject any request whose immediate peer is not a Cloudflare edge IP.
// Combined with --no-default-url on the Cloud Run service, this closes both
// the default *.run.app URL and any direct-Cloud-Run path. /health is exempt
// so Cloud Run's own probes (which arrive without X-Forwarded-For) still pass.
const CLOUDFLARE_ONLY_INGRESS = ENV_SWITCHES.cloudflareOnlyIngress;
if (CLOUDFLARE_ONLY_INGRESS) {
  console.log(`Ingress gate: requiring a Cloudflare edge peer and an XFF chain of >= ${TRUST_PROXY_HOPS} entries`);
  app.use((req, res, next) => {
    if (req.path === '/health') return next();
    if (isFromCloudflare(req)) return next();
    // chainTrusted=false means the XFF chain was shorter than TRUST_PROXY_HOPS —
    // if that shows up for legitimate traffic, production hop count has drifted
    // from the configured value (rollback: CLOUDFLARE_ONLY_INGRESS=false and
    // retune TRUST_PROXY_HOPS; no redeploy needed).
    log.warn('non_cloudflare_request_rejected', {
      path: req.path,
      peer: getImmediatePeerIp(req),
      xff: req.headers['x-forwarded-for'] || null,
      xffHops: (String(req.headers['x-forwarded-for'] || '')).split(',').filter(Boolean).length,
      chainTrusted: hasTrustedXffChain(req)
    });
    return res.status(403).send('Forbidden');
  });
}

// Maintenance gate: MAINTENANCE_MODE=true serves a 503 page for everything
// except /health. Flip it without a redeploy via
//   gcloud run services update bsod-analyzer --region=us-east1 \
//     --update-env-vars MAINTENANCE_MODE=true|false
app.use(createMaintenanceMiddleware());

// Path shape (issue #350): req.path is the raw request target, so "//about"
// is not the home page and "..\\health" is not /health. Duplicate slashes
// redirect to the collapsed path; backslashes and dot segments are rejected.
// Registered before every route so their stacks include it.
app.use(createPathShapeMiddleware());

function rateLimitKey(req) {
  return normalizeRateLimitIp(getClientIp(req));
}

const makeLimiter = createRateLimiterFactory({
  defaultKeyGenerator: rateLimitKey,
  defaultHandler: jsonRateLimitHandler
});

function rejectLargeBody(limitBytes) {
  return (req, res, next) => {
    const contentLength = Number.parseInt(req.headers['content-length'] || '0', 10);
    if (Number.isFinite(contentLength) && contentLength > limitBytes) {
      return res.status(413).json({
        success: false,
        error: `Request too large. Maximum size is ${(limitBytes / 1024 / 1024).toFixed(0)}MB`,
        code: 'REQUEST_TOO_LARGE'
      });
    }
    next();
  };
}

function safeToken(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

function timingSafeEqualString(a, b) {
  const aHash = crypto.createHash('sha256').update(String(a || '')).digest();
  const bHash = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

// Initialize Upstash Redis cache
initCache();

// Secret for session validation
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: SESSION_SECRET must be configured in production.');
    process.exit(1);
  }
}
// Use the secret (either from env or temporary)
const ACTUAL_SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// Sessions are stateless HMAC-signed cookies (server/sessionToken.js), valid on
// every Cloud Run instance with no shared store.
const SESSION_EXPIRY = 60 * 60 * 1000; // 1 hour idle
// Absolute cap: the idle window slides on re-issue, so without a hard ceiling
// an actively-used session would never expire.
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
// requireSession re-issues the cookie once it is this old, sliding the idle
// window for tabs whose periodic /api/auth/session refresh is paused (hidden).
const SESSION_REISSUE_AFTER_MS = 30 * 60 * 1000;
const sessionCodec = createSessionCodec({
  secret: ACTUAL_SESSION_SECRET,
  previousSecret: process.env.SESSION_SECRET_PREVIOUS,
  idleMs: SESSION_EXPIRY,
  maxAgeMs: SESSION_MAX_AGE_MS
});
// Signed per-upload proof of file ownership + upstream WinDBG job id, so poll,
// download and cache reads work on an instance that never saw the upload.
const fileHandleCodec = createFileHandleCodec({
  secret: ACTUAL_SESSION_SECRET,
  previousSecret: process.env.SESSION_SECRET_PREVIOUS,
  ttlMs: SESSION_MAX_AGE_MS
});
// BSOD AI chat: a Turnstile-backed pass bound to the session, and strikes for
// prompt-injection / off-topic attempts (server/bsodAi.js).
const bsodAiPassCodec = createPassCodec({ secret: ACTUAL_SESSION_SECRET, previousSecret: process.env.SESSION_SECRET_PREVIOUS });
const bsodAiStrikes = createStrikeTracker({ maxStrikes: key => (key.startsWith('ip:') ? 12 : 4) });
setInterval(() => bsodAiStrikes.prune(), 60 * 1000).unref?.();

// Per-key counters that must hold across Cloud Run instances (issue #134): the
// AI quota and the cost-bearing limiters. Shared through a dedicated Upstash
// database when QUOTA_REDIS_REST_URL/TOKEN are bound (server/sharedCounters.js),
// per instance otherwise or while that store is failing.
const sharedCounters = createSharedCounterStoreFromEnv(process.env, {
  onError: error => log.warn('quota.shared_store_error', { message: error.message?.slice(0, 160) })
});
const quotaLedger = createQuotaLedger({ shared: sharedCounters, local: createSessionQuotaStore() });
const REQUEST_LIMIT_PER_SESSION = 50; // Legacy flat cap; superseded by TIER_LIMITS below.
const TOKEN_LIMIT_PER_SESSION = 500000;

// Tier-based hourly quotas. Anonymous (Turnstile only) gets a functional but
// limited allowance; a logged-in WindowsForum member gets more; a Premium
// Supporter (forum user group 312, established via the SSO bridge) gets the
// most. Enforced at the AI chokepoint. For logged-in users the quota is keyed
// on the stable forum userId (not the ephemeral sessionId) so it cannot be
// reset by re-doing Turnstile or minting a new session.
const TIER_LIMITS = {
  anon: { requests: 10, tokens: 100_000 },
  forum: { requests: 25, tokens: 250_000 },
  premium: { requests: 100, tokens: 1_000_000 },
};
function tierLimits(tier) {
  return TIER_LIMITS[tier] || TIER_LIMITS.anon;
}

// Master switch for the WindowsForum SSO + premium-tier upgrade. Default OFF: the
// whole feature stays dormant and the server behaves exactly as before the upgrade
// (flat 50/500K limits, no premium WinDBG gate, no tier in the session response),
// so nothing about the running site reveals it. Flip WF_SSO_ENABLED=true to launch.
const WF_SSO_ENABLED = process.env.WF_SSO_ENABLED === 'true';

// Gated-preview mode: only allow-listed forum users are recognized, and the
// client hides all anonymous UI — so a deployed-but-gated rollout reveals nothing
// to the public. Injected into the served HTML for the client to read.
const WF_SSO_PREVIEW = process.env.WF_SSO_PREVIEW === 'true';

// Optional allow-list of forum user IDs permitted to establish an SSO session
// (defense-in-depth; the forum /sso/whoami also gates token minting). Empty =
// no restriction. e.g. WF_SSO_ALLOWED_UIDS=1 limits SSO to user id 1.
const WF_SSO_ALLOWED_UIDS = (process.env.WF_SSO_ALLOWED_UIDS || '')
  .split(',')
  .map((s) => s.trim())
  // Strict decimal digits only: bare Number() would accept '0x10'/'1e3'/'0b101'
  // as UIDs, silently allowlisting ids the operator never typed.
  .filter((s) => /^\d+$/.test(s))
  .map((s) => Number(s))
  .filter((n) => Number.isInteger(n) && n > 0);

// Deny-by-default gate. An unset/blank/typo'd allow-list parses to [] and must NOT
// silently mean "allow everyone" while the feature is gated. With an allow-list
// set, only those UIDs pass; with none set, forum members pass ONLY once preview
// mode is off (i.e. an intentional public launch), never as a side effect of a typo.
function isUidAllowed(uid) {
  if (!Number.isInteger(uid) || uid <= 0) return false;
  return WF_SSO_ALLOWED_UIDS.length ? WF_SSO_ALLOWED_UIDS.includes(uid) : !WF_SSO_PREVIEW;
}
if (WF_SSO_ENABLED && (process.env.WF_SSO_ALLOWED_UIDS || '').trim() !== '' && WF_SSO_ALLOWED_UIDS.length === 0) {
  console.error('[SSO] WF_SSO_ALLOWED_UIDS is set but parsed to ZERO valid UIDs — likely a typo; SSO will deny everyone while preview is on.');
}

// Rewrite the runtime SSO flag defaults in the served HTML so the client reads
// the current env values (window.__WF_SSO_ENABLED__/__WF_SSO_PREVIEW__). Applied
// to both the cached production HTML and the dev dynamic-disk path.
function injectSsoFlags(html) {
  return html
    .replace('window.__WF_SSO_ENABLED__ = false;', `window.__WF_SSO_ENABLED__ = ${WF_SSO_ENABLED};`)
    .replace('window.__WF_SSO_PREVIEW__ = false;', `window.__WF_SSO_PREVIEW__ = ${WF_SSO_PREVIEW};`);
}

// Shared HMAC secret with the WindowsForum /sso/whoami bridge (XenForo
// $config['wfSsoSecret']). Optional: when unset, SSO is disabled and the app
// behaves exactly as before (anonymous Turnstile sessions only).
const WF_SSO_SECRET = process.env.WF_SSO_SECRET || '';
const WF_SSO_ISSUER = 'windowsforum.com';
const WF_SSO_AUDIENCE = 'bsod';
const WF_SSO_MAX_AGE_MS = 5 * 60 * 1000; // reject tokens older than this regardless of exp
const WF_SSO_NONCE_TTL_SECONDS = 10 * 60; // single-use window for a token's jti
const usedSsoNonces = new Map(); // jti -> expiresAt (pruned by the periodic sweep)
// An elevated tier (forum/premium) is only honored for this long after the SSO
// exchange that established it. The session itself may live up to SESSION_EXPIRY,
// but premium privileges expire independently so a cancelled/refunded/expired
// forum membership cannot retain premium indefinitely on a long-open tab. The
// client silently re-verifies (whoami+exchange) on an interval below this.
const PREMIUM_REVERIFY_MS = 30 * 60 * 1000; // 30 minutes
if (process.env.NODE_ENV === 'production' && !WF_SSO_SECRET) {
  console.warn('[SSO] WF_SSO_SECRET not configured — WindowsForum single sign-on is disabled.');
}

// Track which hashes/jobs were proven by a session uploading the corresponding file.
const sessionHashOwnership = new Map(); // sessionId -> Map(hash -> timestamp)
const winDbgJobOwnership = new Map(); // uid -> { sessionId, fileHash, timestamp }
const OWNERSHIP_EXPIRY = SESSION_EXPIRY;

// External API jobs are stateless signed tokens (server/externalJobs.js): any
// instance answers a status poll by asking the upstream WinDBG service.
const EXTERNAL_JOB_TTL_MS = readPositiveInt('EXTERNAL_JOB_TTL_SECONDS', 2 * 60 * 60) * 1000;
const EXTERNAL_JOB_DEADLINE_SECONDS = readPositiveInt('EXTERNAL_JOB_DEADLINE_SECONDS',
  15 * 60
);
// A uid answers polls for as long as its result is memoized, and never for
// less than the processing deadline (issue #136).
const EXTERNAL_JOB_UID_LIFETIME_MS = Math.max(EXTERNAL_JOB_TTL_MS, EXTERNAL_JOB_DEADLINE_SECONDS * 1000);
// A forum worker that loses the 202 and resubmits the same dump gets the same
// uid back (per instance; a resubmission landing elsewhere starts another run).
const recentExternalSubmissions = new Map(); // fileHash -> { uid, expiresAt }

async function cacheExternalWinDbgAnalysis(fileHash, analysis) {
  return await setCachedAnalysis(fileHash, {
    windbgOutput: analysis.analysisText,
    analysisSignalText: analysis.analysisSignalText,
    structured: analysis.structured,
    timestamp: Date.now()
  });
}

// File ownership ("this session uploaded bytes hashing to X") gates cached
// analysis reads (issue #40). The proof is the signed file handle the upload
// returned; the per-instance map only serves clients that predate handles.
function markSessionHash(sessionId, hash) {
  if (!sessionId || !hash || !HASH_RE.test(hash)) return;
  let hashes = sessionHashOwnership.get(sessionId);
  if (!hashes) {
    hashes = new Map();
    sessionHashOwnership.set(sessionId, hashes);
  }
  hashes.set(hash, Date.now());
}

function sessionOwnsHash(sessionId, hash, handle) {
  if (handle && fileHandleCodec.verify(handle, { fileHash: hash, sessionId })) return true;
  const timestamp = sessionHashOwnership.get(sessionId)?.get(hash);
  return timestamp !== undefined && Date.now() - timestamp <= OWNERSHIP_EXPIRY;
}

function markWinDbgJob(sessionId, uid, upstreamJobId, dumpType, fileSizeBytes) {
  if (!sessionId || !uid) return;
  const existing = winDbgJobOwnership.get(uid);
  const sessions = new Set(existing?.sessions || []);
  sessions.add(sessionId);
  winDbgJobOwnership.set(uid, { sessions: [...sessions], upstreamJobId, dumpType, fileSizeBytes, timestamp: Date.now() });
  markSessionHash(sessionId, uid);
}

// Browser upload submits answer within the response budget (issue #276).
// Submits still running after their 504 hold the dump in memory, so they
// count against the same per-instance cap as the route slots (issue #314).
const WINDBG_UPLOAD_MAX_CONCURRENT = 2;
const sharedUploadSubmitKv = sharedCounters.configured ? sharedCounters.kvStore('upload-submit') : null;
const sharedExternalSubmitKv = sharedCounters.configured ? sharedCounters.kvStore('ext-submit') : null;
const sharedExternalReuseKv = sharedCounters.configured ? sharedCounters.kvStore('ext-reuse') : null;
const sharedExternalJobKv = sharedCounters.configured ? sharedCounters.kvStore('ext-job') : null;

const windbgUploadSubmitter = createWinDbgUploadSubmitter({
  responseBudgetMs: WINDBG_UPLOAD_RESPONSE_BUDGET_MS,
  retainMs: OWNERSHIP_EXPIRY,
  maxInFlight: WINDBG_UPLOAD_MAX_CONCURRENT,
  // An ambiguous submit failure holds the dump for the window (issue #328).
  isUnconfirmedFailure: isUnconfirmedSubmitFailure,
  shared: sharedUploadSubmitKv,
  onLateResult: (uid, result) => log.warn('windbg.upload.late_job', {
    uid: uid.substring(0, 12),
    jobId: String(result?.job_id || '').slice(0, 100)
  }),
  onLateError: (uid, error) => log.warn('windbg.upload.late_fail', {
    uid: uid.substring(0, 12),
    ...windbgFailureLogFields(error)
  })
});

// Refuses a new dump at the submit cap before its body is read or a limiter
// slot is spent; a retry joining its own submit passes (issue #338).
const windbgUploadCapGate = createWinDbgUploadCapGate({ submitter: windbgUploadSubmitter });

// /api/analyze submits answer within the same budget; the reuse entry is
// written when the submit settles, even after the timeout answer (issue #315).
const EXTERNAL_ANALYZE_MAX_CONCURRENT = 2;
// An ambiguous submit failure holds the dump for 10 minutes (issue #336).
const externalDumpSubmitter = createExternalWinDbgSubmitter({
  responseBudgetMs: WINDBG_UPLOAD_RESPONSE_BUDGET_MS,
  maxInFlight: EXTERNAL_ANALYZE_MAX_CONCURRENT,
  shared: sharedExternalSubmitKv,
  onLateResult: (fileHash, result) => log.warn('analyze.late_job', {
    fileHash: fileHash.substring(0, 12),
    upstreamJobId: String(result?.upstreamJobId || '').slice(0, 100)
  }),
  onLateError: (fileHash, error) => log.warn('analyze.late_fail', {
    fileHash: fileHash.substring(0, 12),
    ...windbgFailureLogFields(error)
  })
});
const submitExternalDump = createExternalWinDbgSubmit({
  submitter: externalDumpSubmitter,
  recent: recentExternalSubmissions,
  ttlMs: EXTERNAL_JOB_UID_LIFETIME_MS,
  shared: sharedExternalReuseKv
});

// Resolves the upstream WinDBG job for a poll/download: from the signed handle
// on any instance, else from this instance's upload record.
function getOwnedWinDbgJob(sessionId, uid, handle) {
  const claims = handle ? fileHandleCodec.verify(handle, { fileHash: uid, sessionId }) : null;
  if (claims?.jid) return { upstreamJobId: claims.jid, dumpType: claims.dt, fileSizeBytes: claims.sz };
  const job = winDbgJobOwnership.get(uid);
  if (!job?.sessions.includes(sessionId) || Date.now() - job.timestamp > OWNERSHIP_EXPIRY) return null;
  return job;
}

// ============================================================
// External API Key Authentication
// ============================================================
const BSOD_API_KEY = process.env.BSOD_API_KEY;
if (!BSOD_API_KEY) {
  console.warn('WARNING: BSOD_API_KEY not configured - external API access disabled');
}

// Fastify multipart upload compatibility for existing handlers.
const upload = createUploadHandler({
  limits: {
    fileSize: MAX_RAW_FILE_SIZE,
    files: 1
  },
  fileFilter: (_req, file, cb) => {
    // Accept dump files and archives
    const ext = getFileExtension(file.originalname);
    if (ALLOWED_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`Invalid file type. Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`));
    }
  }
});

// Bound the per-instance maps periodically
setInterval(() => {
  const now = Date.now();
  for (const [jti, expiresAt] of usedSsoNonces.entries()) {
    if (expiresAt <= now) usedSsoNonces.delete(jti);
  }
  quotaLedger.prune(now);
  providerQuota.prune(now);
  for (const [fileHash, entry] of recentExternalSubmissions.entries()) {
    if (entry.expiresAt <= now) recentExternalSubmissions.delete(fileHash);
  }
  externalJobResolver.prune(now);
  forumRelated.prune(now);
  for (const [sessionId, hashes] of sessionHashOwnership.entries()) {
    for (const [hash, timestamp] of hashes.entries()) {
      if (now - timestamp > OWNERSHIP_EXPIRY) hashes.delete(hash);
    }
    if (hashes.size === 0) sessionHashOwnership.delete(sessionId);
  }
  for (const [uid, data] of winDbgJobOwnership.entries()) {
    if (now - data.timestamp > OWNERSHIP_EXPIRY) winDbgJobOwnership.delete(uid);
  }
}, 10 * 60 * 1000); // Clean every 10 minutes

// Server-owned AI model selection.
// - getPrimaryModel() re-reads model.cfg per call with a 30s cache so the model can
//   be swapped without a redeploy (edit model.cfg in the running container / overlay).
// - FALLBACK_MODEL is a prior-generation stable flash-lite kept as a safety net in case
//   a Gemini primary model 404s or is throttled. Provider selection never comes from
//   the browser, and DeepSeek never silently crosses over to Gemini.
const FALLBACK_MODEL = 'gemini-2.5-flash-lite';
const MODEL_CFG_PATH = path.join(__dirname, 'model.cfg');
const MODEL_CFG_TTL_MS = 30_000;

function readInitialModel() {
  try {
    const configured = fs.readFileSync(MODEL_CFG_PATH, 'utf8').trim();
    return isSupportedAIModel(configured) ? configured : DEFAULT_GEMINI_MODEL;
  } catch {
    return DEFAULT_GEMINI_MODEL;
  }
}

let _modelCfgCache = { value: readInitialModel(), readAt: 0 };

function getPrimaryModel() {
  const now = Date.now();
  if (now - _modelCfgCache.readAt >= MODEL_CFG_TTL_MS) {
    // Trigger background read so we do not block the Node event loop
    _modelCfgCache.readAt = now;
    fs.promises.readFile(MODEL_CFG_PATH, 'utf8')
      .then(modelConfig => {
        const cleaned = modelConfig.trim();
        if (isSupportedAIModel(cleaned)) {
          _modelCfgCache.value = cleaned;
        } else if (cleaned) {
          log.warn('ai.model.invalid', { model: cleaned.slice(0, 100) });
        }
      })
      .catch(() => {
        // Keep last-good value on error
      });
  }
  return _modelCfgCache.value;
}

// Prime once at startup so the existing startup log is meaningful.
const DEFAULT_MODEL_NAME = getPrimaryModel();
log.info('ai.startup', {
  primary: DEFAULT_MODEL_NAME,
  provider: getAIProviderForModel(DEFAULT_MODEL_NAME),
  geminiFallback: FALLBACK_MODEL
});

// Recognise the error shapes Gemini returns when a model is missing / preview-pulled.
function isModelUnavailableError(err) {
  const msg = (err?.message || '') + ' ' + (err?.status || '');
  return /\bNOT_FOUND\b|\b404\b|is not found for API version|UNIMPLEMENTED/i.test(msg);
}

function normalizeAIResponse(response, cacheModel) {
  return {
    text: response?.text ?? '',
    usageMetadata: response?.usageMetadata,
    modelVersion: response?.modelVersion || cacheModel,
    serviceTier: response?.serviceTier ?? null,
    candidates: response?.candidates,
    cacheModel
  };
}

// Dispatch through the provider selected by model.cfg and normalize each provider
// to the response shape already consumed by the rest of the application.
// ---------------------------------------------------------------------------
// OpenAI complimentary-token (free tier) routing helpers.
// Three layers of quota detection: (1) per-response service_tier, (2) the
// org-wide Usage API, (3) this instance's UTC-day token tally when the Usage
// API is unavailable (checked against its share of the daily budget).
// ---------------------------------------------------------------------------

const providerQuota = createProviderQuotaStore({ shards: PROVIDER_QUOTA_SHARDS });
// Local tally, in-flight estimates and the last Usage API read (issue #291).
const openAIFreeBudget = createOpenAIFreeBudget({
  dailyCap: OPENAI_FREE_DAILY_TOKEN_CAP,
  safetyBuffer: OPENAI_FREE_SAFETY_BUFFER,
  shards: PROVIDER_QUOTA_SHARDS
});

// Latch the free route off until UTC midnight.
function markOpenAIExhausted() {
  providerQuota.markExhausted('openai-free', 'day');
}

// Tally an OpenAI free-tier attempt (returned response or thrown error) and,
// when billed-tier traffic was served, latch the route off: the org quota was
// consumed elsewhere today.
function recordOpenAIFreeAttempt(responseOrError) {
  const usage = openAIFreeBudget.recordAttempt(responseOrError);
  if (usage.billed) {
    markOpenAIExhausted();
    log.warn('ai.openai.free.billed', { serviceTier: usage.serviceTier });
  } else if (!usage.free && usage.used > 0) {
    log.warn('ai.openai.free.tier_missing', { used: usage.used });
  }
  return usage;
}

let openaiUsageApi = { attemptedAt: 0, day: '', used: null };

// Org-wide incentive-tier tokens used today via the Usage API. Returns null
// when unavailable (no admin key, API error, throttled) so callers fall back
// to the local tally. Errors are retried at most once per 5 minutes.
async function fetchOpenAIIncentiveTokensUsed() {
  if (!OPENAI_ADMIN_KEY) return null;
  const now = Date.now();
  const refreshStart = new Date(now);
  const refreshDay = refreshStart.toISOString().slice(0, 10);
  if (now - openaiUsageApi.attemptedAt < 5 * 60 * 1000 && openaiUsageApi.day === refreshDay) {
    return openaiUsageApi.used;
  }
  openaiUsageApi.attemptedAt = now;
  openaiUsageApi.day = refreshDay;
  // Local spend from here on is not in the total this read returns.
  const localAtRefresh = openAIFreeBudget.localUsed();

  try {
    const startSeconds = Math.floor(Date.UTC(
      refreshStart.getUTCFullYear(), refreshStart.getUTCMonth(), refreshStart.getUTCDate()
    ) / 1000);
    const url = `${OPENAI_BASE_URL.replace(/\/+$/, '')}/organization/usage/completions`
      + `?start_time=${startSeconds}&bucket_width=1d&group_by[]=service_tier`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let payload;
    try {
      const response = await fetch(url, {
        headers: { 'Authorization': `Bearer ${OPENAI_ADMIN_KEY}` },
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      payload = await response.json();
    } finally {
      clearTimeout(timer);
    }
    let used = 0;
    for (const bucket of payload?.data ?? []) {
      if (isOpenAIFreeTier(bucket?.service_tier)) {
        used += Number(bucket?.input_tokens ?? 0) + Number(bucket?.output_tokens ?? 0);
      }
    }
    const total = Number.isFinite(used) ? used : null;
    openaiUsageApi = { attemptedAt: now, day: refreshDay, used: total };
    openAIFreeBudget.setOrgUsage(total, localAtRefresh, refreshDay);
    return total;
  } catch (error) {
    log.warn('ai.openai.free.usage_api_failed', { message: error.message?.slice(0, 120) });
    openaiUsageApi.used = null;
    openAIFreeBudget.setOrgUsage(null);
    return null;
  }
}

// Returns a reservation (release it with openAIFreeBudget.release once the
// attempt's usage is recorded) when the free-tier path should be attempted for
// a request with the given projected token usage, else null. The projection
// adds local spend since the last Usage API read and in-flight estimates to
// the cached org total (issue #291).
async function openAIFreeGate(estimatedTokens, fraction = 1) {
  if (!OPENAI_API_KEY || providerQuota.isExhausted('openai-free')) return null;
  await fetchOpenAIIncentiveTokensUsed();
  return openAIFreeBudget.tryReserve(estimatedTokens, { fraction });
}

// Latch the Experiential route off until the end of the UTC hour or day.
function markExperientialExhausted(scope = 'hour') {
  providerQuota.markExhausted('experiential-luna', scope);
}

// `fraction` < 1 is how a lower-priority caller yields: the limits are scaled
// down, so it is admitted only while total usage (scans included) is below that
// share of the budget. The scans themselves reserve at 1.
function reserveExperientialQuota(inputTokens, outputTokens, fraction = 1) {
  if (!EXPERIENTIAL_API_KEY || EXPERIENTIAL_MODEL !== DEFAULT_EXPERIENTIAL_MODEL) {
    return null;
  }
  const scale = limit => Math.max(1, Math.floor(limit * fraction));
  return providerQuota.reserve('experiential-luna', {
    inputCost: inputTokens,
    outputCost: outputTokens,
    dailyInputLimit: scale(EXPERIENTIAL_DAILY_INPUT_LIMIT - EXPERIENTIAL_DAILY_INPUT_BUFFER),
    dailyOutputLimit: scale(EXPERIENTIAL_DAILY_OUTPUT_LIMIT - EXPERIENTIAL_DAILY_OUTPUT_BUFFER),
    hourlyInputLimit: scale(EXPERIENTIAL_HOURLY_INPUT_LIMIT - EXPERIENTIAL_HOURLY_INPUT_BUFFER),
    hourlyOutputLimit: scale(EXPERIENTIAL_HOURLY_OUTPUT_LIMIT - EXPERIENTIAL_HOURLY_OUTPUT_BUFFER)
  });
}

function requestTokenEstimate(request) {
  const config = request.config || {};
  const system = String(config.systemInstruction || '');
  const contents = typeof request.contents === 'string'
    ? request.contents
    : JSON.stringify(request.contents ?? '');
  const inputTokens = Math.max(1, Math.ceil((system.length + contents.length) / 4));
  const configuredMaxOutput = Number(config.maxOutputTokens);
  const outputTokens = Number.isFinite(configuredMaxOutput) && configuredMaxOutput > 0
    ? Math.ceil(configuredMaxOutput)
    : AI_MAX_OUTPUT_TOKENS;
  return {
    inputTokens,
    outputTokens,
    experientialInputReservation: conservativeChatInputTokenReservation(
      config.systemInstruction,
      request.contents
    )
  };
}

// BSOD AI chat (server/bsodAiRoute.js): free providers only. Experiential
// gpt-6-luna first, then the OpenAI free-incentive route; when neither has room
// the chat rests (BSOD_AI_NO_FREE_CAPACITY). It never falls through to the billed
// DeepSeek or OpenRouter legs, and it yields to scans: both legs are admitted
// only while total usage is under BSOD_AI_CHAT_BUDGET_FRACTION of the budget.
// The two legs mirror generateAIContent's; they are kept separate so a change
// here cannot touch the analysis path.
//
// With `onDelta` the answer streams (both providers speak OpenAI-style SSE):
// pieces are passed on as they arrive, `signal` lets the caller stop the
// provider early, and once any text has been delivered a failure ends the call
// instead of falling through to the other provider (its answer would not
// continue the text already on the visitor's screen).
async function generateFreeChat(request, {
  deadline = createAIDeadline({ budgetMs: AI_REQUEST_DEADLINE_MS }),
  signal: callerSignal,
  onDelta
} = {}) {
  let delivered = false;
  const stream = typeof onDelta === 'function'
    ? piece => { delivered = true; onDelta(piece); }
    : undefined;
  const legSignal = signal => (callerSignal ? AbortSignal.any([signal, callerSignal]) : signal);
  const estimate = requestTokenEstimate(request);
  const experientialReservation = deadline.canStart({ nonFinal: true })
    ? reserveExperientialQuota(estimate.experientialInputReservation, estimate.outputTokens, BSOD_AI_CHAT_BUDGET_FRACTION)
    : null;
  if (experientialReservation?.allowed) {
    try {
      const response = await deadline.runLeg(
        DEEPSEEK_TIMEOUT_MS,
        signal => generateExperientialContent(request, {
          apiKey: EXPERIENTIAL_API_KEY,
          baseUrl: EXPERIENTIAL_BASE_URL,
          model: EXPERIENTIAL_MODEL,
          signal: legSignal(signal),
          onDelta: stream
        }),
        'Experiential request timed out',
        { nonFinal: true }
      );
      const settlement = settleProviderTokenReservation(experientialReservation, {
        inputTokens: response.usageMetadata?.promptTokenCount,
        outputTokens: response.usageMetadata?.candidatesTokenCount,
        unmeteredAttempts: response.unmeteredAttempts
      });
      providerQuota.adjust(experientialReservation, {
        inputDelta: settlement.inputDelta,
        outputDelta: settlement.outputDelta
      });
      return normalizeAIResponse(response, `experiential:${EXPERIENTIAL_MODEL}`);
    } catch (error) {
      const settlement = settleFailedProviderReservation(experientialReservation, error);
      providerQuota.adjust(experientialReservation, settlement);
      const backoff = error instanceof AIProviderError ? providerBackoffFor(error) : null;
      if (backoff?.latch) markExperientialExhausted(backoff.latch);
      if (backoff?.pauseMs) providerQuota.pause('experiential-luna', backoff.pauseMs);
      log.warn('bsod_ai.experiential_error', { code: error.code, message: error.message?.slice(0, 140) });
      if (delivered || callerSignal?.aborted) throw error;
    }
  }

  // The chat's last leg, so it may use the final reserve: after a stalled
  // Experiential call that reserve is all that is left.
  const openAIReservation = deadline.canStart()
    ? await openAIFreeGate(estimate.inputTokens + estimate.outputTokens, BSOD_AI_CHAT_BUDGET_FRACTION)
    : null;
  if (openAIReservation) {
    try {
      const response = await deadline.runLeg(
        DEEPSEEK_TIMEOUT_MS,
        signal => generateOpenAIContent(request, {
          apiKey: OPENAI_API_KEY,
          baseUrl: OPENAI_BASE_URL,
          model: OPENAI_FREE_MODEL,
          signal: legSignal(signal),
          onDelta: stream
        }),
        'OpenAI free request timed out'
      );
      recordOpenAIFreeAttempt(response);
      return normalizeAIResponse(response, `openai:${OPENAI_FREE_MODEL}`);
    } catch (error) {
      recordOpenAIFreeAttempt(error);
      const exhausted = error instanceof AIProviderError
        && (error.code === 'AI_QUOTA_EXHAUSTED' || error.code === 'AI_AUTH_FAILED');
      if (exhausted) markOpenAIExhausted();
      log.warn('bsod_ai.openai_error', { message: error.message?.slice(0, 140) });
      if (delivered || callerSignal?.aborted) throw error;
    } finally {
      openAIFreeBudget.release(openAIReservation);
    }
  }

  throw new AIProviderError('No free AI capacity for BSOD AI chat', { code: 'BSOD_AI_NO_FREE_CAPACITY', status: 503 });
}

// `deadline` bounds the whole chain (server/aiDeadline.js, issue #255): each
// leg runs for min(its own timeout, the remaining budget), legs are skipped
// once too little remains, and running out throws a refundable AI_TIMEOUT.
// The legs before DeepSeek are non-final (#272): they never use the reserve
// kept for the final leg, so a stalled early provider still falls through.
async function generateAIContent(request, {
  deadline = createAIDeadline({ budgetMs: AI_REQUEST_DEADLINE_MS })
} = {}) {
  const provider = getAIProviderForModel(request.model);
  if (!provider) {
    throw new AIProviderError(`Unsupported AI model: ${request.model}`, {
      code: 'UNSUPPORTED_AI_MODEL',
      status: 500
    });
  }

  if (provider === 'deepseek') {
    // Free-tier-first: Experiential Cloud gpt-6-luna is the first leg (the
    // earlier legs were retired, issue #323), then the OpenAI data-sharing
    // incentive route. Both routes preserve
    // the same model contract; only the provider endpoint changes.
    const estimate = requestTokenEstimate(request);
    const experientialReservation = deadline.canStart({ nonFinal: true })
      ? reserveExperientialQuota(estimate.experientialInputReservation, estimate.outputTokens)
      : null;
    if (experientialReservation?.allowed) {
      try {
        const response = await deadline.runLeg(
          DEEPSEEK_TIMEOUT_MS,
          signal => generateExperientialContent(request, {
            apiKey: EXPERIENTIAL_API_KEY,
            baseUrl: EXPERIENTIAL_BASE_URL,
            model: EXPERIENTIAL_MODEL,
            signal
          }),
          'Experiential request timed out',
          { nonFinal: true }
        );
        const settlement = settleProviderTokenReservation(experientialReservation, {
          inputTokens: response.usageMetadata?.promptTokenCount,
          outputTokens: response.usageMetadata?.candidatesTokenCount,
          unmeteredAttempts: response.unmeteredAttempts
        });
        providerQuota.adjust(experientialReservation, {
          inputDelta: settlement.inputDelta,
          outputDelta: settlement.outputDelta
        });
        log.info('ai.experiential', {
          model: EXPERIENTIAL_MODEL,
          inputTokens: settlement.actualInput,
          outputTokens: settlement.actualOutput,
          usageEstimated: settlement.usageEstimated
        });
        return normalizeAIResponse(response, `experiential:${EXPERIENTIAL_MODEL}`);
      } catch (error) {
        // Release the reservation only when the provider never ran the
        // request; otherwise keep it (or settle it to reported usage) so
        // failed calls cannot consume the free tier uncounted (issue #138).
        const settlement = settleFailedProviderReservation(experientialReservation, error);
        providerQuota.adjust(experientialReservation, settlement);
        const backoff = error instanceof AIProviderError ? providerBackoffFor(error) : null;
        if (backoff?.latch) markExperientialExhausted(backoff.latch);
        if (backoff?.pauseMs) providerQuota.pause('experiential-luna', backoff.pauseMs);
        log.warn(backoff?.latch ? 'ai.experiential.exhausted' : 'ai.experiential.error', {
          code: error.code,
          released: settlement.released,
          pauseMs: backoff?.pauseMs,
          message: error.message?.slice(0, 140)
        });
        // Fall through to the OpenAI Luna route.
      }
    }

    const projectedTokens = estimate.inputTokens + estimate.outputTokens;
    const openAIReservation = deadline.canStart({ nonFinal: true }) ? await openAIFreeGate(projectedTokens) : null;
    if (openAIReservation) {
      try {
        const response = await deadline.runLeg(
          DEEPSEEK_TIMEOUT_MS,
          signal => generateOpenAIContent(request, {
            apiKey: OPENAI_API_KEY,
            baseUrl: OPENAI_BASE_URL,
            model: OPENAI_FREE_MODEL,
            signal
          }),
          'OpenAI free request timed out',
          { nonFinal: true }
        );
        const { used, serviceTier, free } = recordOpenAIFreeAttempt(response);
        log.info('ai.openai.free', { model: OPENAI_FREE_MODEL, used, serviceTier, free });
        return normalizeAIResponse(response, `openai:${OPENAI_FREE_MODEL}`);
      } catch (error) {
        // An empty completion was still served and billed (issue #258).
        recordOpenAIFreeAttempt(error);
        const exhausted = error instanceof AIProviderError
          && (error.code === 'AI_QUOTA_EXHAUSTED' || error.code === 'AI_AUTH_FAILED');
        if (exhausted) markOpenAIExhausted();
        log.warn(exhausted ? 'ai.openai.free.exhausted' : 'ai.openai.free.error', {
          message: error.message?.slice(0, 140)
        });
        // Fall through to DeepSeek -> OpenRouter.
      } finally {
        // Usage is recorded (or there was none): drop the in-flight estimate.
        openAIFreeBudget.release(openAIReservation);
      }
    }
  }

  if (provider === 'deepseek') {
    try {
      const response = await deadline.runLeg(
        DEEPSEEK_TIMEOUT_MS,
        (signal, remainingMs) => generateDeepSeekContent(request, {
          apiKey: process.env.DEEPSEEK_API_KEY,
          baseUrl: DEEPSEEK_API_BASE_URL,
          reasoningEffort: DEEPSEEK_REASONING_EFFORT,
          thinkingEnabled: DEEPSEEK_THINKING_ENABLED,
          signal,
          remainingMs
        }),
        'DeepSeek request timed out'
      );
      return normalizeAIResponse(response, request.model);
    } catch (error) {
      if (!error?.code && /timed out/i.test(error?.message || '')) {
        throw new AIProviderError('DeepSeek request timed out', {
          code: 'AI_TIMEOUT',
          status: 504,
          retryable: true
        });
      }

      // DeepSeek account cannot serve requests ("Insufficient Balance",
      // revoked key, billing hold): fail over to the OpenRouter free tier when
      // configured so analyses keep working while credits are down.
      const fatalDeepSeek = error instanceof AIProviderError && (
        error.code === 'AI_AUTH_FAILED' ||
        error.code === 'AI_NOT_CONFIGURED' ||
        (error.code === 'AI_UPSTREAM_ERROR' && !error.retryable) ||
        /insufficient balance|payment required|billing|quota exceeded/i.test(error.message || '')
      );
      if (fatalDeepSeek && OPENROUTER_API_KEY) {
        log.warn('ai.provider.failover', {
          from: request.model,
          to: OPENROUTER_FREE_MODEL,
          reason: error.message?.slice(0, 160)
        });
        const response = await deadline.runLeg(
          DEEPSEEK_TIMEOUT_MS,
          signal => generateOpenRouterContent(request, {
            apiKey: OPENROUTER_API_KEY,
            baseUrl: OPENROUTER_BASE_URL,
            model: OPENROUTER_FREE_MODEL,
            signal
          }),
          'OpenRouter fallback request timed out'
        );
        return normalizeAIResponse(response, `openrouter:${OPENROUTER_FREE_MODEL}`);
      }
      throw error;
    }
  }

  if (!genAI) {
    throw new AIProviderError('GEMINI_API_KEY is not configured', {
      code: 'AI_NOT_CONFIGURED',
      status: 503
    });
  }

  try {
    const response = await deadline.runLeg(
      GEMINI_TIMEOUT_MS,
      abortSignal => genAI.models.generateContent({ ...request, config: { ...request.config, abortSignal } }),
      'Gemini request timed out'
    );
    return normalizeAIResponse(response, request.model);
  } catch (err) {
    if (!isModelUnavailableError(err) || request.model === FALLBACK_MODEL) throw err;
    log.warn('gemini.model.fallback', {
      primary: request.model,
      fallback: FALLBACK_MODEL,
      reason: err.message?.slice(0, 200)
    });
    const response = await deadline.runLeg(
      GEMINI_TIMEOUT_MS,
      abortSignal => genAI.models.generateContent({
        ...request,
        model: FALLBACK_MODEL,
        config: { ...request.config, abortSignal }
      }),
      'Gemini fallback request timed out'
    );
    return normalizeAIResponse(response, FALLBACK_MODEL);
  }
}

// Configure CORS with Cloud Run best practices. Credentialed CORS is limited to
// this app's own origin(s): see server/corsPolicy.js for why the same-site forum
// hosts are not listed (issue #139).
const corsOptions = {
  origin: createCorsOriginCheck(),
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-API-Key'],
  exposedHeaders: ['Content-Length', 'Content-Type'],
  maxAge: 86400, // Cache preflight for 24 hours
  preflightContinue: false,
  optionsSuccessStatus: 204
};

// Fastify plugins
app.fastify.register(fastifyCors, corsOptions);
app.fastify.register(fastifyCookie);
app.fastify.register(fastifyMultipart, {
  limits: {
    fileSize: MAX_RAW_FILE_SIZE,
    files: 1,
    fields: 20,
    parts: 25
  }
});

// Rate limiting middleware
const apiLimiter = makeLimiter({
  windowMs: SECURITY_CONFIG.api.rateLimiting.windowMs,
  max: SECURITY_CONFIG.api.rateLimiting.maxRequests,
  keyGenerator: rateLimitKey,
  handler: jsonRateLimitHandler,
  name: 'api',
  skip: (req) => {
    // Skip rate limiting for health check and public stats endpoints
    // (both get dedicated limiters or no limiter by design), and for the
    // polls of a running analysis, which have windbgPollLimiter (#437).
    return req.path === '/health' ||
      req.path === '/api/windbg/status' ||
      req.path === '/api/windbg/download' ||
      req.path === '/api/stats' ||
      req.path === '/api/stats/insight' ||
      /^\/api\/analyze\/status\/[^/]+\/?$/.test(req.path);
  }
});

// These are per-IP burst guards, not the cost control. Spend is bounded by the
// per-session quota (REQUEST_LIMIT_PER_SESSION / TOKEN_LIMIT_PER_SESSION and the
// tier limits), which these deliberately do not duplicate — so they are sized for
// "a real person using the site briskly" rather than for billing safety. Each is
// overridable at deploy time for incident response without a code change.
//
// auth is the loosest: it guards session creation and Turnstile verification, both
// cheap and already bot-gated, and it is the one a normal user trips just by
// reloading the page a few times.
const authLimiter = makeLimiter({
  windowMs: 10 * 60 * 1000,
  max: readPositiveInt('AUTH_RATE_LIMIT_MAX', 100),
  name: 'auth'
});
const cacheLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: readPositiveInt('CACHE_RATE_LIMIT_MAX', 300),
  name: 'cache'
});
// The cost-bearing limiters count in the shared store (issue #134), so a
// client spread over several instances still gets one budget. Routes run them
// after requireSession / requireApiKey, so only authenticated requests spend
// shared-store commands; the per-instance apiLimiter shields /api/ first.
function sharedLimiter(options) {
  return makeLimiter({ ...options, store: sharedCounters.rateLimitStore(options.name, options.windowMs) });
}
const geminiLimiter = sharedLimiter({
  windowMs: 15 * 60 * 1000,
  max: readPositiveInt('GEMINI_RATE_LIMIT_MAX', 80),
  name: 'gemini'
});
const windbgUploadLimiter = sharedLimiter({
  windowMs: 60 * 60 * 1000,
  max: readPositiveInt('WINDBG_UPLOAD_RATE_LIMIT_MAX', 50),
  name: 'windbg-upload'
});
const windbgPollLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: readPositiveInt('WINDBG_POLL_RATE_LIMIT_MAX', 600),
  name: 'windbg-poll'
});
const archiveLimiter = sharedLimiter({
  windowMs: 60 * 60 * 1000,
  max: readPositiveInt('ARCHIVE_RATE_LIMIT_MAX', 30),
  name: 'archive'
});
// Session-scoped twins of the upload/archive limits (issue #135). A session
// cookie works from any IP, so per-IP limits alone let one Turnstile solve
// spend a fresh budget from every address it is presented from.
const sessionRateLimitKey = req => `sess:${req.sessionId}`;
const windbgUploadSessionLimiter = sharedLimiter({
  windowMs: 60 * 60 * 1000,
  max: readPositiveInt('WINDBG_UPLOAD_SESSION_RATE_LIMIT_MAX', 50),
  name: 'windbg-upload-session',
  keyGenerator: sessionRateLimitKey
});
const archiveSessionLimiter = sharedLimiter({
  windowMs: 60 * 60 * 1000,
  max: readPositiveInt('ARCHIVE_SESSION_RATE_LIMIT_MAX', 30),
  name: 'archive-session',
  keyGenerator: sessionRateLimitKey
});
const externalAnalyzeSubmitLimiter = sharedLimiter({
  windowMs: 60 * 60 * 1000,
  max: 60,
  name: 'external-analyze-submit',
  keyGenerator: (req) => {
    const apiKey = req.headers['x-api-key'];
    return apiKey ? `api:${safeToken(apiKey)}` : `ip:${rateLimitKey(req)}`;
  }
});
const externalAnalyzeStatusLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 1200,
  name: 'external-analyze-status',
  keyGenerator: (req) => {
    const apiKey = req.headers['x-api-key'];
    return apiKey ? `api:${safeToken(apiKey)}` : `ip:${rateLimitKey(req)}`;
  }
});
const externalAnalyzeStatusIpLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 1200,
  name: 'external-analyze-status-ip',
  keyGenerator: rateLimitKey
});
// The IP limiter above intentionally runs BEFORE requireApiKey on the status
// route: it is the cheap shield that stops unauthenticated floods from reaching
// multipart parsing or the upstream WinDBG API. Tradeoff (accepted): an unauthenticated flood can
// drain one client IP's 1200/hr status budget — lockout, never disclosure. The
// key-scoped limiter behind requireApiKey is the authoritative quota.

// Public stats endpoint: generous per-IP budget for widget traffic.
const statsLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, max: 300, name: 'stats' });
// Related forum threads for a finished report (session-gated, cached per key).
const forumRelatedLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: readPositiveInt('FORUM_RELATED_RATE_LIMIT_MAX', 120),
  name: 'forum-related'
});

const geminiConcurrency = createConcurrencyLimiter(8, 'AI_BUSY');

// BSOD AI chat. Session twins of the per-address limits (a session cookie works
// from any address), a small body, and few questions in flight at once.
const bsodAiStatusLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, max: readPositiveInt('BSOD_AI_STATUS_RATE_LIMIT_MAX', 60), name: 'bsod-ai-status' });
const bsodAiPassLimiter = sharedLimiter({ windowMs: 60 * 60 * 1000, max: readPositiveInt('BSOD_AI_PASS_RATE_LIMIT_MAX', 20), name: 'bsod-ai-pass' });
const bsodAiPassSessionLimiter = sharedLimiter({ windowMs: 60 * 60 * 1000, max: readPositiveInt('BSOD_AI_PASS_SESSION_RATE_LIMIT_MAX', 10), name: 'bsod-ai-pass-session', keyGenerator: sessionRateLimitKey });
const bsodAiAskLimiter = sharedLimiter({ windowMs: 15 * 60 * 1000, max: readPositiveInt('BSOD_AI_ASK_RATE_LIMIT_MAX', 40), name: 'bsod-ai-ask' });
const bsodAiAskSessionLimiter = sharedLimiter({ windowMs: 60 * 60 * 1000, max: readPositiveInt('BSOD_AI_ASK_SESSION_RATE_LIMIT_MAX', 40), name: 'bsod-ai-ask-session', keyGenerator: sessionRateLimitKey });
const bsodAiConcurrency = createConcurrencyLimiter(readPositiveInt('BSOD_AI_MAX_CONCURRENT', 4), 'BSOD_AI_BUSY');
const bsodAiJsonParser = jsonParser({ limit: '16kb' });
const windbgUploadConcurrency = createConcurrencyLimiter(WINDBG_UPLOAD_MAX_CONCURRENT, 'WINDBG_UPLOAD_BUSY');
const archiveConcurrency = createConcurrencyLimiter(2, 'ARCHIVE_BUSY');
const externalAnalyzeConcurrency = createConcurrencyLimiter(EXTERNAL_ANALYZE_MAX_CONCURRENT, 'ANALYSIS_BUSY');

// Default JSON parser applied per-route, after rate limit and requireSession,
// so unauthenticated requests are rejected before allocating a parse buffer.
const defaultJsonParser = jsonParser({ limit: `${Math.ceil(SECURITY_CONFIG.api.maxRequestSize / 1024 / 1024)}mb` });

// Set MIME types for assets BEFORE any other middleware
// Ensures Cloud Run serves files with correct Content-Type
app.use((req, res, next) => {
  if (req.path.startsWith('/assets/')) {
    const ext = path.extname(req.path).toLowerCase();
    if (STATIC_MIME_TYPES[ext]) res.type(STATIC_MIME_TYPES[ext]);
  }
  next();
});

// Security middleware - block access to sensitive paths (server/blockedPaths.js)
app.use((req, res, next) => {
  const verdict = classifyRequestPath(req.path);
  if (verdict === 'invalid') return res.status(400).send('Bad Request');
  if (verdict === 'blocked') return res.status(403).send('Access Denied');
  next();
});

// Legacy static locations (/security.txt) and raw build documents
// (/index.html, /prerendered/<route>.html; issue #349) redirect to their
// canonical URLs before static serving (server/staticPolicy.js, issue #357).
app.use(createStaticRedirectMiddleware());

// Static file serving: Content-Type and cache policy per file live in
// server/staticPolicy.js (issue #348) — every file gets an explicit type and
// Cache-Control, and only hashed /assets/ output is cached immutable.
const STATIC_ROOT = path.join(__dirname, 'dist');
app.use(staticMiddleware(STATIC_ROOT, {
  maxAge: '1y',
  skipExtensions: ['.html'],
  preload: process.env.NODE_ENV === 'production',
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    const rel = path.relative(STATIC_ROOT, filePath).split(path.sep).join('/');
    for (const [name, value] of Object.entries(staticHeadersFor(rel))) {
      res.setHeader(name, value);
    }
  }
}));

// Initialize provider clients with server-side credentials only. DeepSeek uses
// the native fetch adapter in services/aiProvider.js, so it needs no SDK client.
const genAI = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

function isAIProviderConfigured(model) {
  const provider = getAIProviderForModel(model);
  if (provider === 'deepseek') return Boolean(process.env.DEEPSEEK_API_KEY);
  if (provider === 'gemini') return Boolean(genAI);
  return false;
}

if (!process.env.GEMINI_API_KEY && !process.env.DEEPSEEK_API_KEY) {
  console.error('WARNING: No AI provider API key is configured - AI analysis will not work');
} else if (!isAIProviderConfigured(DEFAULT_MODEL_NAME)) {
  console.error(`WARNING: ${DEFAULT_MODEL_NAME} is selected but its provider API key is not configured`);
}

// Turnstile secret key from environment/Secret Manager
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY;

// Single-use enforcement happens BEFORE the siteverify round-trip
// (server/turnstile.js), so concurrent requests carrying the same token on this
// instance cannot both win. Replays on another instance are rejected by
// Cloudflare itself (siteverify answers timeout-or-duplicate for a redeemed
// token). The reservation is released only when the token did not verify or
// the transport threw — a successfully verified token stays consumed.
const turnstileReplayGuard = createTurnstileReplayGuard();
setInterval(() => {
  turnstileReplayGuard.prune(5 * 60 * 1000);
}, 60 * 1000); // Turnstile tokens are only valid for 300s

async function verifyTurnstileToken(token, ip) {
  if (!TURNSTILE_SECRET_KEY) {
    console.error('TURNSTILE_SECRET_KEY not configured');
    return {
      success: false,
      'error-codes': ['missing-input-secret'],
      error: 'Turnstile not configured'
    };
  }

  if (!token || typeof token !== 'string' || token.length > 4096) {
    return {
      success: false,
      'error-codes': ['missing-input-response'],
      error: 'No token provided'
    };
  }

  // Reserve the token before talking to Cloudflare (issue #72).
  const reservation = turnstileReplayGuard.reserve(token);
  if (reservation.duplicate) {
    console.warn('Turnstile token replay blocked:', safeToken(token));
    return {
      success: false,
      'error-codes': ['timeout-or-duplicate'],
      error: 'Token already used'
    };
  }
  try {
    // Build form data as required by Siteverify API
    const formData = new URLSearchParams();
    formData.append('secret', TURNSTILE_SECRET_KEY);
    formData.append('response', token); // Must be called 'response', not 'token'

    if (ip) {
      formData.append('remoteip', ip);
    }

    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formData,
      signal: timeoutSignal(TURNSTILE_TIMEOUT_MS)
    });

    if (!response.ok) {
      console.error('Siteverify HTTP error:', response.status);
      turnstileReplayGuard.release(token);
      return {
        success: false,
        'error-codes': ['internal-error'],
        error: 'Siteverify request failed'
      };
    }

    const result = await response.json();

    if (result.success) {
      // Reservation stays: the token is now permanently consumed.
      // Log successful verification
      console.log('Turnstile verification successful:', {
        hostname: result.hostname,
        challenge_ts: result.challenge_ts,
        action: result.action
      });
    } else {
      // The token did not verify, so it carries no value — release the
      // reservation so a client retry can proceed.
      turnstileReplayGuard.release(token);
      console.error('Turnstile verification failed:', result['error-codes']);
    }

    return result;
  } catch (error) {
    console.error('Turnstile Siteverify error:', error);
    turnstileReplayGuard.release(token);
    return {
      success: false,
      'error-codes': ['internal-error'],
      error: 'Verification request failed'
    };
  }
}

// Mint a new verified session. The session is deliberately not bound to the
// observed request IP: Cloudflare may send successive browser requests through
// different edge IPs, which would invalidate legitimate long polls.
function createSession() {
  const now = Date.now();
  return {
    sessionId: crypto.randomBytes(32).toString('hex'),
    sessionData: {
      timestamp: now,
      // Absolute-lifetime anchor (survives sliding renewals of `timestamp`).
      createdAt: now,
      turnstileVerified: true
    }
  };
}

// (Re-)issue the signed session cookie, sliding the idle window.
function setSessionCookies(res, sessionId, sessionData) {
  const cookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: SESSION_EXPIRY,
    path: '/',
  };
  sessionData.timestamp = Date.now();
  res.cookie('bsod_session', sessionCodec.issue(sessionId, sessionData), cookieOptions);
  return cookieOptions;
}

// Clears every session cookie by default, which is right once a presented
// session cookie failed validation. When the request carried no session cookie,
// pass presentedSessionCookies(req.cookies) so only what it sent is deleted (a
// cross-site POST sends none; issue #141).
function clearSessionCookies(res, cookies = ALL_SESSION_COOKIES) {
  const baseOptions = {
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  };

  for (const { name, httpOnly } of cookies) {
    res.clearCookie(name, { ...baseOptions, httpOnly });
  }
}

// Validate the signed session cookie: { valid, reason?, sessionId, sessionData }.
function validateSession(token) {
  return sessionCodec.verify(token);
}

// Verify a WindowsForum SSO identity token: a compact HS256 JWS minted by the
// /sso/whoami forum bridge from the signed-in forum session. Returns validated
// identity or null. The browser is never trusted — the token is HMAC-signed
// with the shared WF_SSO_SECRET, bound to a single forum user, time-limited,
// and single-use (jti nonce) to prevent replay.
async function verifyWfSsoToken(token) {
  if (!WF_SSO_SECRET || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;

  // Constant-time compare over the exact received header.payload bytes.
  let provided;
  try {
    provided = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  const expected = crypto.createHmac('sha256', WF_SSO_SECRET).update(`${h}.${p}`).digest();
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const now = Date.now();
  if (claims.v !== 1) return null;
  if (claims.iss !== WF_SSO_ISSUER || claims.aud !== WF_SSO_AUDIENCE) return null;
  if (!Number.isInteger(claims.uid) || claims.uid <= 0) return null;
  const iatMs = Number(claims.iat) * 1000;
  const expMs = Number(claims.exp) * 1000;
  if (!Number.isFinite(iatMs) || !Number.isFinite(expMs)) return null;
  if (now >= expMs) return null;                    // expired
  if (iatMs - 60_000 > now) return null;            // issued in the future (60s skew)
  if (now - iatMs > WF_SSO_MAX_AGE_MS) return null; // too old regardless of exp
  if (typeof claims.jti !== 'string' || !/^[a-f0-9]{16,64}$/i.test(claims.jti)) return null;

  // Single-use per instance: the first exchange of a jti wins. A token (<= 5
  // min old, see above) replayed on another instance can only re-mint the same
  // forum identity it already proves.
  if (usedSsoNonces.has(claims.jti)) return null; // replay
  usedSsoNonces.set(claims.jti, now + WF_SSO_NONCE_TTL_SECONDS * 1000);

  const isPremium = claims.pre === true;
  return {
    uid: claims.uid,
    username: typeof claims.un === 'string' ? claims.un.slice(0, 80) : '',
    avatar: typeof claims.av === 'string' && /^https:\/\//i.test(claims.av) ? claims.av.slice(0, 400) : '',
    isPremium,
    tier: isPremium ? 'premium' : 'forum',
  };
}

// Middleware to validate session for analyzer API
const requireSession = async (req, res, next) => {
  const sessionToken = req.cookies.bsod_session;
  const clientIp = getClientIp(req);

  try {
    // In development mode, skip validation. Seed a tier so the premium-gated
    // paths (WinDBG, tiered quota) are exercisable locally; override with WF_DEV_TIER.
    if (process.env.NODE_ENV === 'development') {
      req.tier = process.env.WF_DEV_TIER || 'premium';
      req.wfUserId = req.wfUserId || 'dev';
      // Downstream handlers key ownership, quota session scope and file
      // handles off req.sessionId; without it they silently no-op or share
      // the "undefined" tag across dev users (issue #175).
      req.sessionId = req.sessionId || 'dev-session';
      req.sessionData = req.sessionData || { turnstileVerified: true };
      req.clientIp = clientIp;
      return next();
    }

    if (!sessionToken) {
      clearSessionCookies(res, presentedSessionCookies(req.cookies));
      // Cookies from the pre-stateless scheme cannot be honored: ask for a
      // fresh Turnstile verification instead of a bare re-init.
      if (LEGACY_SESSION_COOKIES.some(name => req.cookies?.[name])) {
        return res.status(401).json({ error: 'Turnstile verification required', code: 'TURNSTILE_REQUIRED' });
      }
      return res.status(401).json({ error: 'Session required', code: 'NO_SESSION' });
    }

    const validation = validateSession(sessionToken);
    if (!validation.valid) {
      console.log('Session validation failed:', { reason: validation.reason, clientIp });
      clearSessionCookies(res);
      if (validation.reason === 'Session expired') {
        return res.status(401).json({
          error: 'Turnstile verification required',
          code: 'TURNSTILE_REQUIRED'
        });
      }
      return res.status(401).json({ error: validation.reason, code: 'INVALID_SESSION' });
    }
    if (!validation.sessionData?.turnstileVerified) {
      clearSessionCookies(res);
      return res.status(401).json({ error: 'Turnstile verification required', code: 'TURNSTILE_REQUIRED' });
    }

    const { sessionId, sessionData } = validation;
    if (Date.now() - sessionData.timestamp > SESSION_REISSUE_AFTER_MS) {
      setSessionCookies(res, sessionId, sessionData);
    }

    req.sessionId = sessionId;
    req.sessionData = sessionData;
    req.clientIp = clientIp;
    // Forum SSO identity (if this session was established via /api/auth/wf/exchange).
    // effectiveTier() downgrades to 'anon' once the re-verification window elapses,
    // even though the session itself keeps being renewed.
    req.tier = effectiveTier(sessionData);
    req.wfUserId = sessionData.wfUserId || null;

    next();
  } catch (error) {
    next(error);
  }
};

// Middleware to validate API key for external service access
const requireApiKey = (req, res, next) => {
  const apiKey = req.headers['x-api-key'];

  if (!BSOD_API_KEY) {
    console.log('[API Auth] External API access not configured');
    return res.status(503).json({
      success: false,
      error: 'External API access not configured',
      code: 'API_NOT_CONFIGURED'
    });
  }

  if (!apiKey) {
    console.log('[API Auth] Missing API key in request');
    return res.status(401).json({
      success: false,
      error: 'API key required',
      code: 'NO_API_KEY'
    });
  }

  if (typeof apiKey !== 'string' || !timingSafeEqualString(apiKey, BSOD_API_KEY)) {
    console.log('[API Auth] Invalid API key provided');
    return res.status(401).json({
      success: false,
      error: 'Invalid API key',
      code: 'INVALID_API_KEY'
    });
  }

  // Mark request as API-authenticated (for logging)
  req.isApiAuthenticated = true;
  console.log('[API Auth] External API request authenticated');
  next();
};

// Health check endpoint for Cloud Run (not rate limited). Deliberately does not
// touch Redis: the analysis cache is optional, so its state is reported, never
// allowed to fail the probe (and a probe must not cost an Upstash command).
app.get('/health', (req, res) => {
  res.set({
    'Cache-Control': 'no-store, max-age=0'
  });
  res.json({
    status: 'ok',
    redis: isCacheEnabled(),
    quotaStore: sharedCounters.configured ? 'shared' : 'per-instance',
    timestamp: new Date().toISOString(),
    h2cEnabled: ENABLE_H2C,
    httpVersion: req.httpVersion || null,
    nodeVersion: process.version,
    npmVersion: NPM_VERSION,
    packageManager: PACKAGE_MANAGER
  });
});

// CSP violation reports for the hash-based policy (issue #154; the policy's
// report-uri / report-to point here). Registered before the general API limiter
// so a page view's reports never spend the visitor's API budget; it has its own
// per-IP limiter, logs each distinct violation once per window, and stores nothing.
registerCspReportRoute(app, {
  collector: createCspReportCollector({ log }),
  limiter: makeLimiter({ windowMs: 15 * 60 * 1000, max: 60, name: 'csp-report' })
});

// Apply rate limiting to API endpoints. This MUST run before the register*Route
// calls below: the compat layer snapshots each route's middleware stack at
// registration time (server/fastifyCompat.js registerRoute), so a later
// app.use('/api/', …) only reaches routes registered afterwards and the 404
// fallback — attaching it here left /api/forum/related (registered below)
// outside the general per-IP API budget. /health, /api/stats and
// /api/stats/insight are exempted in the limiter's skip list by design,
// /api/csp-report is registered above with its own limiter, and every other
// route in this file is registered after this line.
app.use('/api/', apiLimiter);

// Crash-statistics aggregation (public GET /api/stats). Each completed analysis
// logs one `stats.analysis` line (see recordStats); the Cloud Logging sink
// `bsod-stats-events` streams them into BigQuery, where the snapshot is
// aggregated (server/statsBigQuery.js). Nothing here touches Upstash.
const STATS_ENABLED = ENV_SWITCHES.statsEnabled;
// Exported stats/insights/priors JSON (bigquery/*.sql scheduled queries).
const statsFilesReader = createGcsJsonReader({ bucket: process.env.STATS_BUCKET || 'project-bigfoot-bsod-stats' });
const statsStore = createStatsStore({
  source: createGcsStatsSource({ reader: statsFilesReader }),
  emit: (event, fields) => log.info(event, fields),
  isEnabled: () => STATS_ENABLED,
  snapshotTtlSeconds: readPositiveInt('STATS_SNAPSHOT_TTL_SECONDS', DEFAULT_SNAPSHOT_TTL_SECONDS),
  dailyWindowDays: readPositiveInt('STATS_DAILY_WINDOW_DAYS', DEFAULT_DAILY_WINDOW_DAYS)
});
registerStatsRoute(app, { store: statsStore, limiter: statsLimiter });

// AI narrative over the aggregates (OpenRouter free tier, heavily cached).
// The service resolves its model list itself (OPENROUTER_STATS_MODEL, then
// OPENROUTER_FREE_MODEL) — it takes a `models` option, never `model`.
const statsInsightService = createStatsInsightService({
  isEnabled: () => STATS_ENABLED && ENV_SWITCHES.statsInsightEnabled,
  getSnapshot: async () => (await statsStore.getSnapshot()) ?? statsStore.buildSnapshot()
});
registerStatsInsightRoute(app, { service: statsInsightService, limiter: statsLimiter });

// Corpus priors (per stop code / per driver statistics from the daily BigQuery
// build, read from Cloud Storage) appended to the end of WinDBG prompts.
const crashPriors = !ENV_SWITCHES.corpusPriorsEnabled
  ? null
  : createCrashPriors({ reader: statsFilesReader });

async function priorContextFor(signal) {
  return crashPriors ? crashPriors.contextFor(signal) : '';
}

// Related WindowsForum discussions (server/forumRelated.js): the forum's public
// MCP search, queried with only the stop code, its name and the faulting
// module. Best-effort and cached per instance; never blocks an analysis.
const forumRelated = createForumRelatedService({
  isEnabled: () => ENV_SWITCHES.forumRelatedEnabled,
  client: createForumMcpClient({
    url: process.env.FORUM_MCP_URL || DEFAULT_FORUM_MCP_URL,
    timeoutMs: readPositiveInt('FORUM_RELATED_TIMEOUT_MS', 3000)
  }),
  logger: log
});
registerForumRelatedRoute(app, { service: forumRelated, middlewares: [forumRelatedLimiter, requireSession] });

// BSOD AI chat: ask a question about a crash that was just analyzed. Dormant
// unless BSOD_AI_CHAT_ENABLED (server/bsodAiRoute.js, server/bsodAi.js).
registerBsodAiRoutes(app, {
  enabled: BSOD_AI_CHAT_ENABLED,
  middlewares: {
    status: [requireSession, bsodAiStatusLimiter],
    pass: [requireSession, bsodAiPassLimiter, bsodAiPassSessionLimiter, bsodAiJsonParser],
    ask: [requireSession, bsodAiAskLimiter, bsodAiAskSessionLimiter, bsodAiConcurrency, requireDataUseTerms, bsodAiJsonParser]
  },
  passCodec: bsodAiPassCodec,
  strikes: bsodAiStrikes,
  verifyTurnstile: verifyTurnstileToken,
  hostnameAllowed: host => turnstileExpectedHostnames().includes(host),
  allowedHosts: turnstileExpectedHostnames(),
  quotaLedger,
  tierLimits: tier => BSOD_AI_TIER_LIMITS[tier] || BSOD_AI_TIER_LIMITS.anon,
  wfSsoEnabled: WF_SSO_ENABLED,
  globalDailyLimit: BSOD_AI_GLOBAL_DAILY_LIMIT,
  sessionOwnsHash,
  loadEvidence: loadOwnedWinDbgEvidence,
  generateChat: generateFreeChat,
  createDeadline: () => createAIDeadline({ budgetMs: BSOD_AI_DEADLINE_MS }),
  redact: redactPublicReportText,
  rateLimitKey,
  safeToken,
  log,
  production: process.env.NODE_ENV === 'production'
});

// Full WinDBG result corpus in BigQuery (server/windbgCorpus.js). Stored rows are
// acknowledged to WinDbg-API so it can prune its raw output after retention.
const windbgCorpus = createWinDbgCorpusRecorder({
  dataset: process.env.CORPUS_BIGQUERY_DATASET || undefined,
  table: process.env.CORPUS_BIGQUERY_TABLE || undefined,
  isEnabled: () => ENV_SWITCHES.corpusEnabled && Boolean(WINDBG_API_KEY),
  markArchived: ids => markWinDbgJobsArchived({
    baseUrl: WINDBG_API_BASE_URL,
    apiKey: WINDBG_API_KEY,
    ids,
    signal: timeoutSignal(WINDBG_DOWNLOAD_TIMEOUT_MS)
  }),
  logger: log
});

function recordCorpus(job, meta) {
  windbgCorpus.record(job, meta).catch(error => log.warn('corpus.record_failed', { error: error?.message || String(error) }));
}

// Every freshly generated AI report, joinable to its WinDBG row (bsod_corpus.ai_reports).
function recordAiReport(entry) {
  // cacheModel names the serving leg as "<route>:<model>" (experiential:, openai:,
  // openrouter:) or a bare DeepSeek/Gemini model.
  const requested = String(entry.model || '');
  const sep = requested.indexOf(':');
  const model = sep > 0 ? requested.slice(sep + 1) : requested || undefined;
  const provider = entry.provider || (sep > 0 ? requested.slice(0, sep) : model ? getAIProviderForModel(model) : undefined);
  windbgCorpus.recordAiReport({ ...entry, model, provider })
    .catch(error => log.warn('corpus.ai_record_failed', { error: error?.message || String(error) }));
}

// WindowsForum's wf_crash_signal table (server/crashSignal.js): one row per WinDBG
// analysis, API and browser alike. A no-op unless both WF_CRASH_SIGNAL_* are set.
const crashSignal = createCrashSignalRecorder({
  url: process.env.WF_CRASH_SIGNAL_URL,
  key: process.env.WF_CRASH_SIGNAL_KEY,
  timeoutMs: readPositiveInt('WF_CRASH_SIGNAL_TIMEOUT_MS', 5_000),
  logger: log
});

// Browser WinDBG analyses: generateContent only has the AI half of the report, so
// the WinDBG fields are re-read from the upstream job this session owns (never
// from the client-built prompt). Not awaited: never delays or fails the response.
function recordWebCrashSignal(sessionId, fileHash, fileHandle, promptText, aiReport) {
  if (!crashSignal.enabled || !WINDBG_API_KEY) return;
  const upstreamJobId = getOwnedWinDbgJob(sessionId, fileHash, fileHandle)?.upstreamJobId;
  if (!upstreamJobId) return;
  crashSignal.recordWebAnalysis({
    fileHash,
    promptText,
    aiReport,
    loadEvidence: async () => extractWinDbgAnalysisPackage(await getWinDbgJob({
      baseUrl: WINDBG_API_BASE_URL,
      apiKey: WINDBG_API_KEY,
      jobId: upstreamJobId,
      signal: timeoutSignal(WINDBG_DOWNLOAD_TIMEOUT_MS)
    }))
  });
}

// Structured WinDBG signal of jobs this instance just served through
// /api/windbg/download, so the generateContent request that follows can rebuild
// its prompt without a second upstream fetch. Bounded; oldest entries go first.
const winDbgSignalMemo = new Map(); // upstreamJobId -> { analysisSignalText, expiresAt }
const WINDBG_SIGNAL_MEMO_MAX = 256;
const WINDBG_EVIDENCE_TIMEOUT_MS = 10_000;

function rememberWinDbgSignal(upstreamJobId, analysisSignalText) {
  if (!upstreamJobId || !analysisSignalText) return;
  const now = Date.now();
  for (const [jobId, entry] of winDbgSignalMemo) {
    if (entry.expiresAt > now && winDbgSignalMemo.size < WINDBG_SIGNAL_MEMO_MAX) break;
    winDbgSignalMemo.delete(jobId);
  }
  winDbgSignalMemo.delete(upstreamJobId);
  winDbgSignalMemo.set(upstreamJobId, { analysisSignalText, expiresAt: now + OWNERSHIP_EXPIRY });
}

// WinDBG evidence for a dump this session uploaded (issues #145/#147): the
// WinDBG-derived cache entry when the analysis cache holds one, else the
// session's own upstream job. Null when there is no structured signal or the
// job cannot be read; generateContent then treats the client prompt as
// unverified (prompt-keyed cache, unlinked corpus row).
async function loadOwnedWinDbgEvidence(sessionId, fileHash, fileHandle) {
  const job = getOwnedWinDbgJob(sessionId, fileHash, fileHandle);
  const cachedEntry = await getCachedAnalysis(fileHash);
  if (cachedEntry && (cachedEntry.windbgDerived || cachedEntry.windbgOutput) && cachedEntry.analysisSignalText) {
    return { analysisSignalText: cachedEntry.analysisSignalText, dumpType: job?.dumpType, upstreamJobId: job?.upstreamJobId, cachedEntry };
  }
  if (!job?.upstreamJobId || !WINDBG_API_KEY) return null;
  const memo = winDbgSignalMemo.get(job.upstreamJobId);
  let analysisSignalText = memo && memo.expiresAt > Date.now() ? memo.analysisSignalText : '';
  if (!analysisSignalText) {
    try {
      analysisSignalText = extractWinDbgAnalysisPackage(await getWinDbgJob({
        baseUrl: WINDBG_API_BASE_URL,
        apiKey: WINDBG_API_KEY,
        jobId: job.upstreamJobId,
        signal: timeoutSignal(WINDBG_EVIDENCE_TIMEOUT_MS)
      })).analysisSignalText;
      rememberWinDbgSignal(job.upstreamJobId, analysisSignalText);
    } catch (error) {
      log.warn('ai.windbg_evidence_unavailable', { message: String(error?.message || '').slice(0, 160) });
      return null;
    }
  }
  return analysisSignalText ? { analysisSignalText, dumpType: job.dumpType, upstreamJobId: job.upstreamJobId } : null;
}

// Best-effort stats recording; never affects the analysis response.
function recordStats(input) {
  if (!STATS_ENABLED) return;
  const facts = extractStatsFacts(input);
  if (facts) statsStore.recordAnalysis(facts);
}


// Hostnames a Turnstile widget may report (and, for the BSOD AI routes, the
// Origin hosts a same-site request may carry).
function turnstileExpectedHostnames() {
  return [
    ...(process.env.NODE_ENV === 'production' ? [] : ['localhost']),
    'bsod.windowsforum.com',
    ...(process.env.ALLOWED_TURNSTILE_HOSTNAMES || process.env.ALLOWED_HOSTNAME || '')
      .split(',')
      .map(host => host.trim())
      .filter(Boolean)
  ];
}

// Endpoint to verify Turnstile and create session
app.post('/api/auth/verify-turnstile', authLimiter, defaultJsonParser, async (req, res) => {
  try {
    const { token, action } = req.body;
    const clientIp = getClientIp(req);
    
    // Verify the Turnstile token with Siteverify
    const verification = await verifyTurnstileToken(token, clientIp);
    
    if (!verification.success) {
      // Log detailed error for debugging
      console.error('Turnstile Siteverify failed:', {
        'error-codes': verification['error-codes'],
        clientIp,
        tokenHash: token ? safeToken(token) : 'none'
      });
      
      // Return appropriate error based on error codes
      const errorCode = verification['error-codes']?.[0] || 'unknown-error';
      let userMessage = 'Security verification failed';
      
      switch (errorCode) {
        case 'missing-input-response':
          userMessage = 'Security token missing';
          break;
        case 'invalid-input-response':
          userMessage = 'Security token invalid or expired';
          break;
        case 'timeout-or-duplicate':
          userMessage = 'Security token already used or expired';
          break;
        case 'invalid-input-secret':
          userMessage = 'Server configuration error';
          break;
      }
      
      return res.status(400).json({ 
        success: false, 
        error: userMessage,
        'error-codes': verification['error-codes']
      });
    }
    
    // Validate expected action.
    if (action !== TURNSTILE_ACTION || verification.action !== TURNSTILE_ACTION) {
      console.warn('Turnstile action mismatch:', {
        expected: TURNSTILE_ACTION,
        requested: action,
        received: verification.action
      });
      return res.status(400).json({
        success: false,
        error: 'Security verification action mismatch',
        code: 'TURNSTILE_ACTION_MISMATCH'
      });
    }
    
    // Validate hostname matches expected domain
    const expectedHostnames = turnstileExpectedHostnames();
    
    // Siteverify reports the hostname for every real widget; only test keys
    // omit it, so production treats a missing hostname as a mismatch.
    const hostnameRequired = process.env.NODE_ENV === 'production';
    if ((verification.hostname || hostnameRequired) && !expectedHostnames.includes(verification.hostname)) {
      console.warn('Unexpected hostname in Turnstile response:', verification.hostname);
      return res.status(400).json({
        success: false,
        error: 'Security verification hostname mismatch',
        code: 'TURNSTILE_HOSTNAME_MISMATCH'
      });
    }
    
    // If verification successful, create session
    const { sessionId, sessionData } = createSession();
    const cookieOptions = setSessionCookies(res, sessionId, sessionData);
    res.cookie('bsod_turnstile_verified', 'true', {
      ...cookieOptions,
      httpOnly: false,
      maxAge: 2 * 60 * 60 * 1000
    }); // UI hint only; server authorization still requires the signed session cookies.
    
    // Return success with verification details
    res.json({ 
      success: true,
      challenge_ts: verification.challenge_ts,
      hostname: verification.hostname
    });
  } catch (error) {
    console.error('Turnstile endpoint error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Verification failed',
      'error-codes': ['internal-error']
    });
  }
});

// Signing key endpoint removed - signature validation simplified

// Endpoint to refresh an existing verified session. It deliberately does not
// mint sessions; Turnstile verification is the only session creation path.
app.get('/api/auth/session', authLimiter, async (req, res) => {
  try {
    const sessionToken = req.cookies.bsod_session;
    const clientIp = getClientIp(req);

    if (!sessionToken) {
      clearSessionCookies(res, presentedSessionCookies(req.cookies));
      return res.status(401).json({ error: 'Turnstile verification required', code: 'TURNSTILE_REQUIRED' });
    }

    const validation = validateSession(sessionToken);
    if (!validation.valid || !validation.sessionData?.turnstileVerified) {
      clearSessionCookies(res);
      return res.status(401).json({ error: 'Turnstile verification required', code: 'TURNSTILE_REQUIRED' });
    }

    // Cookie-based forum identity (server-to-server validator). DORMANT until the
    // forum shares its xf_* cookies to `.windowsforum.com` — this only fires when
    // an xf_session/xf_user cookie actually reaches this subdomain, so until the
    // cookie-domain migration it is a no-op and the legacy token path is untouched.
    // When present it is the source of truth and (re)stamps or clears the forum tier
    // here. NOTE: this re-resolution runs on the /api/auth/session refresh, so a
    // forum logout surfaces here within the validator's ~45s cache — but gated
    // features behind requireSession honor the stamped tier until tierExpiresAt
    // (PREMIUM_REVERIFY_MS), so premium revocation has up to that worst-case lag.
    if (WF_SSO_ENABLED && isForumIdentityEnabled() && (req.cookies.xf_session || req.cookies.xf_user)) {
      const ident = await resolveForumIdentityFromCookies(req.cookies, clientIp);
      const allowed = ident && isUidAllowed(ident.userId);
      if (allowed) {
        validation.sessionData.tier = ident.tier;
        validation.sessionData.wfUserId = ident.userId;
        validation.sessionData.wfUsername = ident.username;
        validation.sessionData.wfAvatar = ident.avatar;
        validation.sessionData.wfVerifiedAt = Date.now();
        validation.sessionData.tierExpiresAt = Date.now() + PREMIUM_REVERIFY_MS;
      } else {
        // Forum says logged-out / not allow-listed -> drop all forum identity.
        delete validation.sessionData.tier;
        delete validation.sessionData.wfUserId;
        delete validation.sessionData.wfUsername;
        delete validation.sessionData.wfAvatar;
        delete validation.sessionData.wfVerifiedAt;
        delete validation.sessionData.tierExpiresAt;
      }
    }

    const cookieOptions = setSessionCookies(res, validation.sessionId, validation.sessionData);
    res.cookie('bsod_turnstile_verified', 'true', {
      ...cookieOptions,
      httpOnly: false,
      maxAge: 2 * 60 * 60 * 1000
    });

    // When the feature is off, return the original bare shape so the response is
    // indistinguishable from the pre-upgrade server.
    res.json(WF_SSO_ENABLED ? { success: true, ...sessionIdentity(validation.sessionData) } : { success: true });
  } catch (error) {
    console.error('Session refresh error:', error);
    res.status(500).json({ error: 'Failed to refresh session' });
  }
});

// The honored tier for a session: the stored tier, downgraded to 'anon' once the
// re-verification window (tierExpiresAt) has elapsed. The session may outlive the
// tier; premium privileges must not.
function effectiveTier(sessionData) {
  if (!sessionData) return 'anon';
  if (sessionData.tierExpiresAt && Date.now() > sessionData.tierExpiresAt) return 'anon';
  return sessionData.tier || 'anon';
}

// Shape the forum-user portion of a session for the client (used by the session
// refresh and SSO exchange responses). Anonymous Turnstile sessions report the
// 'anon' tier with no user. The tier reflects effectiveTier() so the client can
// see a downgrade and silently re-verify.
function sessionIdentity(sessionData) {
  const tier = effectiveTier(sessionData);
  const user = sessionData?.wfUserId
    ? {
        userId: sessionData.wfUserId,
        username: sessionData.wfUsername || '',
        avatar: sessionData.wfAvatar || '',
        tier,
        isPremium: tier === 'premium',
      }
    : null;
  return { tier, user };
}

function clearForumIdentity(sessionData) {
  delete sessionData.tier;
  delete sessionData.wfUserId;
  delete sessionData.wfUsername;
  delete sessionData.wfAvatar;
  delete sessionData.wfVerifiedAt;
  delete sessionData.tierExpiresAt;
}

// Exchange a WindowsForum SSO identity token (from /sso/whoami) for a tiered
// BSOD session. The forum established identity from its own session cookie and
// signed it; here we verify signature + freshness + single-use, then issue our
// own session (a new id unless it re-verifies this session's own user, #354). SSO is a stronger signal than Turnstile, so the session is also
// marked turnstile-verified — logged-in members skip the bot check entirely.
app.post('/api/auth/wf/exchange', authLimiter, defaultJsonParser, async (req, res) => {
  try {
    if (!WF_SSO_ENABLED || !WF_SSO_SECRET) {
      return res.status(503).json({ success: false, error: 'SSO not configured', code: 'SSO_DISABLED' });
    }

    const token = req.body?.token;
    const identity = await verifyWfSsoToken(token);
    if (!identity) {
      return res.status(401).json({ success: false, error: 'Invalid or expired SSO token', code: 'SSO_INVALID' });
    }

    // Gated rollout: when an allow-list is configured, only those forum user IDs
    // may establish a session (defense-in-depth alongside the forum-side gate).
    if (!isUidAllowed(identity.uid)) {
      log.warn('sso.exchange.not_allowlisted', { uid: identity.uid });
      return res.status(403).json({ success: false, error: 'Not available', code: 'SSO_NOT_ALLOWED' });
    }

    // A re-verification of the identity this session already holds keeps its
    // id, so the tab's WinDBG file handles keep proving ownership; any other
    // exchange mints a new one (issue #354, server/ssoSession.js).
    const presentedSession = req.cookies?.bsod_session ? validateSession(req.cookies.bsod_session) : null;
    const { sessionId, sessionData, kept } = exchangeSession({
      presented: presentedSession,
      identity,
      createSession,
      reverifyMs: PREMIUM_REVERIFY_MS
    });

    const cookieOptions = setSessionCookies(res, sessionId, sessionData);
    res.cookie('bsod_turnstile_verified', 'true', {
      ...cookieOptions,
      httpOnly: false,
      maxAge: 2 * 60 * 60 * 1000
    });

    log.info('sso.exchange', { uid: identity.uid, tier: identity.tier, sessionKept: kept });
    res.json({ success: true, sessionKept: kept, ...sessionIdentity(sessionData) });
  } catch (error) {
    console.error('SSO exchange error:', error);
    res.status(500).json({ success: false, error: 'SSO exchange failed' });
  }
});

app.post('/api/auth/wf/clear', authLimiter, requireSession, async (req, res) => {
  try {
    if (req.sessionData) {
      // Re-issue without the identity. An older copy of the cookie keeps its
      // tier only until tierExpiresAt (PREMIUM_REVERIFY_MS).
      clearForumIdentity(req.sessionData);
      setSessionCookies(res, req.sessionId, req.sessionData);
    }
    res.json({ success: true, ...sessionIdentity(req.sessionData || {}) });
  } catch (error) {
    console.error('SSO clear error:', error);
    res.status(500).json({ success: false, error: 'SSO clear failed' });
  }
});


function getPromptText(contents) {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents) && contents.length > 0) {
    return contents
      .flatMap(content => Array.isArray(content?.parts) ? content.parts : [])
      .map(part => typeof part?.text === 'string' ? part.text : '')
      .join('\n');
  }
  if (contents && typeof contents === 'object' && Array.isArray(contents.parts)) {
    return contents.parts
      .map(part => typeof part?.text === 'string' ? part.text : '')
      .join('\n');
  }
  return '';
}

function validateAnalysisPrompt(contents) {
  const promptText = getPromptText(contents).trim();
  if (!promptText) {
    return { valid: false, reason: 'Invalid contents structure' };
  }
  if (promptText.length > AI_MAX_PROMPT_CHARS) {
    return { valid: false, reason: `Prompt exceeds ${AI_MAX_PROMPT_CHARS} characters` };
  }

  // Allow-list shapes come from shared/promptTemplates.js — the same constants
  // the client/server builders use, so they cannot drift out of sync.
  const match = PROMPT_SHAPES.find(shape =>
    promptText.startsWith(shape.startsWith) &&
    shape.required.every(marker => promptText.includes(marker))
  );
  if (!match) {
    return { valid: false, reason: 'Prompt does not match an allowed crash-analysis template' };
  }

  return { valid: true, promptText, promptType: match.type };
}


const SERVER_REPORT_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    summary: { type: 'string' },
    probableCause: { type: 'string' },
    culprit: { type: 'string' },
    recommendations: { type: 'array', items: { type: 'string' } },
    driverWarnings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          driverName: { type: 'string' },
          displayName: { type: 'string' },
          manufacturer: { type: 'string' },
          category: { type: 'string' },
          issues: { type: 'array', items: { type: 'string' } },
          recommendations: { type: 'array', items: { type: 'string' } },
          isAssociatedWithBugCheck: { type: 'boolean' }
        }
      }
    },
    hardwareError: {
      type: 'object',
      properties: {
        isHardwareError: { type: 'boolean' },
        errorType: { type: 'string' },
        component: { type: 'string' },
        severity: { type: 'string' },
        details: { type: 'array', items: { type: 'string' } },
        recommendations: { type: 'array', items: { type: 'string' } }
      }
    },
    parameterAnalysis: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          parameter: { type: 'string' },
          rawValue: { type: 'string' },
          decoded: { type: 'string' },
          significance: { type: 'string' }
        }
      }
    }
  },
  required: ['summary', 'probableCause', 'culprit', 'recommendations']
});

// Browser compatibility endpoint. Provider/model selection remains server-owned.
app.post('/api/gemini/generateContent', requireSession, geminiLimiter, geminiConcurrency, requireDataUseTerms, defaultJsonParser, async (req, res) => {
  // The AI deadline starts on arrival, so the evidence, quota and prior-context
  // awaits below are spent from the same budget as the chain (issue #305).
  const aiDeadline = createAIDeadline({ budgetMs: AI_REQUEST_DEADLINE_MS });
  // Declared in the handler scope, not inside the try: the catch below reads them
  // to refund the quota reservation, and a catch block is a sibling of its try, not
  // a child of it. Declaring them inside the try made every failure path throw
  // `ReferenceError: quotaKey is not defined` before it could send an error
  // response — which both swallowed the real error and made refunds impossible.
  // Refunds require an admitted reservation, so earlier failures skip them.
  let quotaKey;
  let quotaReservation;
  let estimatedInputTokens = 0;
  const quotaWindowSeconds = 60 * 60; // Reset after 1 hour
  let quotaRefundCap = 0;
  // Shared by the catch below and the invalid-report early return: refunds
  // the reservation for failure classes that are not the client's fault
  // (provider outage, transport stall, invalid upstream payload) so outages
  // do not burn tier quota — and so failures cannot be farmed to shift
  // accounting backwards, the refund counter is capped per window (issue #77,
  // #112). Declared in the handler scope, not inside the try: the catch is a
  // sibling of its try, not a child of it.
  const refundReservation = async (error) => {
    if (!quotaReservation?.allowed || !shouldRefund(error)) return;
    try {
      // The ledger adds whatever commit() already settled this reservation by,
      // so a refund after an invalid report returns the full charge (issue #199).
      const refund = await quotaLedger.refund(quotaReservation, {
        requestCost: 1,
        tokenCost: estimatedInputTokens,
        refundCap: quotaRefundCap,
        windowSeconds: quotaWindowSeconds
      });
      if (!refund.refunded) {
        log.warn('quota.refund_declined', {
          quotaKey: safeToken(quotaKey),
          refundsUsed: refund.refundsUsed,
          refundCap: refund.refundCap,
          failureClass: classifyQuotaFailure(error)
        });
      }
    } catch (refundError) {
      log.warn('ai.quota_refund_failed', { message: refundError.message });
    }
  };
  try {
    const modelName = getPrimaryModel();
    const provider = getAIProviderForModel(modelName);

    // The model/provider is selected only by server-side model.cfg.
    if (!isAIProviderConfigured(modelName)) {
      return res.status(503).json({ 
        error: 'AI service not configured. Please try again later.' 
      });
    }
    
    // Validate request size
    const requestSize = JSON.stringify(req.body).length;
    if (requestSize > SECURITY_CONFIG.api.maxRequestSize) {
      return res.status(413).json({ 
        error: `Request too large. Maximum size is ${SECURITY_CONFIG.api.maxRequestSize / 1024 / 1024}MB` 
      });
    }
    const { contents, generationConfig, config, fileHash, fileHandle } = req.body;
    const sessionId = req.sessionId;

    // Security: Session validation is handled by requireSession middleware
    // Additional security layers: rate limiting, prompt validation, system instruction

    // Quota. With the feature ON: tier-based, keyed so it survives session churn
    // (logged-in users on the stable forum userId, anonymous visitors on the client
    // IP so re-doing Turnstile can't reset it). With the feature OFF: the original
    // flat 50/500K cap keyed on the sessionId, identical to the pre-upgrade server.
    let tier, limits;
    if (WF_SSO_ENABLED) {
      tier = req.tier || 'anon';
      limits = tierLimits(tier);
      quotaKey = req.wfUserId ? `wfuser:${req.wfUserId}` : `ip:${rateLimitKey(req)}`;
    } else {
      tier = 'anon';
      limits = { requests: REQUEST_LIMIT_PER_SESSION, tokens: TOKEN_LIMIT_PER_SESSION };
      quotaKey = sessionId;
    }
    const quotaScopes = [{ key: quotaKey, requestLimit: limits.requests, tokenLimit: limits.tokens }];
    // The anonymous SSO-mode key is the client IP, but the session cookie
    // works from any IP: charge the session too, so one session presented
    // from N addresses still gets one allowance (issue #135).
    if (WF_SSO_ENABLED && !req.wfUserId) {
      quotaScopes.push({ key: `sess:${sessionId}`, requestLimit: limits.requests, tokenLimit: limits.tokens });
    }
    quotaRefundCap = refundCapFor(limits.requests);

    const validation = validateAnalysisPrompt(contents);
    if (!validation.valid) {
      // Fingerprint, never echo: the prompt is user-controlled text, so log its
      // length and a truncated hash rather than any of its content.
      const promptText = getPromptText(contents);
      log.warn('prompt.blocked', {
        sessionId: sessionId?.substring(0, 10) + '...',
        ip: getClientIp(req),
        reason: validation.reason,
        promptLength: promptText.length,
        promptHash: safeToken(promptText)
      });
      return res.status(400).json({
        error: 'Invalid request. This endpoint only analyzes Windows crash dumps and BSOD errors.',
        code: 'INVALID_PROMPT'
      });
    }

    // Cache-stable prefix + dump evidence already arrives fully formed from the
    // client; the JSON contract lives inside the shared prefix. Forwarding it
    // verbatim keeps the implicit-cache prefix byte-stable. A WinDBG prompt about
    // the session's own job is rebuilt server-side below.
    let serverPrompt = validation.promptText;

    // Estimate tokens in request (rough estimate: 1 token = 4 characters)
    const requestText = serverPrompt;
    estimatedInputTokens = Math.ceil(requestText.length / 4);

    // The fileHash counts only after the session has proven ownership by
    // uploading that exact file (issue #40).
    let ownedFileHash = false;
    if (typeof fileHash === 'string' && HASH_RE.test(fileHash)) {
      ownedFileHash = sessionOwnsHash(req.sessionId, fileHash, fileHandle);
    }
    // A WinDBG prompt about a dump this session uploaded, whose evidence block
    // is that job's own signal, is rebuilt server-side from the server's copy of
    // the evidence (issues #145/#147). Only that prompt may use the shared
    // per-file cache entry (issue #78) or link the corpus row to the WinDBG job,
    // and nothing the client wrote (the File Information lines and everything
    // before the evidence block included) reaches the model. Any other prompt
    // stays private: prompt-keyed cache entry, unlinked corpus row.
    let ownedEvidence = null;
    if (validation.promptType === 'windbg' && ownedFileHash) {
      const evidence = await loadOwnedWinDbgEvidence(req.sessionId, fileHash, fileHandle);
      if (evidence && promptCarriesWinDbgSignal(requestText, evidence.analysisSignalText)) {
        ownedEvidence = evidence;
        const facts = winDbgPromptFileFacts(requestText);
        serverPrompt = buildServerWinDbgPrompt({
          analysisSignalText: evidence.analysisSignalText,
          dumpType: evidence.dumpType || facts.dumpType,
          fileSize: facts.fileSize,
          maxPromptChars: AI_MAX_PROMPT_CHARS
        });
        estimatedInputTokens = Math.ceil(serverPrompt.length / 4);
      }
    }
    const cacheKey = ownedEvidence ? fileHash : getPromptCacheKey(hashContent(requestText));
    const cachedAnalysis = ownedEvidence?.cachedEntry ?? await getCachedAnalysis(cacheKey);
    const cachedResponse = getCachedAIReportForModel(cachedAnalysis, modelName);
    if (cachedResponse) {
      const cachedText = typeof cachedResponse.text === 'string'
        ? cachedResponse.text
        : JSON.stringify(cachedResponse);
      const cachedValidation = parseAndValidateAnalysisReport(cachedText);
      if (cachedValidation.valid) {
        log.info('ai.cache.hit', {
          provider,
          model: modelName,
          keyed: cacheKey === fileHash ? 'fileHash' : 'prompt',
          fileHash: ownedFileHash ? fileHash : undefined
        });
        // Hook D (cache-hit): local-parser analyses served from cache still
        // count once per file per day; windbg-prompt requests are excluded
        // because hook A already counted them. Only a dump this session
        // uploaded counts: hashless events cannot be deduplicated (issue #149).
        if (validation.promptType === 'local' && ownedFileHash) {
          recordStats({
            source: 'ai-fallback',
            fileHash,
            aiReport: cachedValidation.report,
            promptText: validation.promptText
          });
        } else if (ownedEvidence) {
          recordWebCrashSignal(req.sessionId, fileHash, fileHandle, serverPrompt, cachedValidation.report);
        }
        return res.json({
          ...cachedResponse,
          candidates: [{ content: { parts: [{ text: cachedValidation.text }] } }],
          text: cachedValidation.text,
          cached: true
        });
      }
      log.warn('ai.cache.invalid', { provider, model: modelName, keyed: cacheKey === fileHash ? 'fileHash' : 'prompt', reason: cachedValidation.reason });
    }
    log.info('ai.cache.miss', {
      provider,
      model: modelName,
      keyed: cacheKey === fileHash ? 'fileHash' : 'prompt',
      fileHash: ownedFileHash ? fileHash : undefined
    });

    // SECURITY: reserve the request + token bundle in one step (issue #77):
    // both caps are checked before either counter moves, so concurrent
    // requests cannot all pass a read-then-write limit check. The reservation
    // happens after the cache-miss check, so cached answers still cost nothing.
    // The ledger counts in the shared store when one is bound (issue #134).
    const reserved = await quotaLedger.reserve(quotaScopes, {
      requestCost: 1,
      tokenCost: estimatedInputTokens,
      windowSeconds: quotaWindowSeconds
    });
    quotaReservation = reserved;
    if (!reserved.allowed) {
      const tokenExhausted = reserved.reason === 'tokens';
      log.warn(tokenExhausted ? 'session.token_limit' : 'session.rate_limit', {
        sessionId: sessionId?.substring(0, 10) + '...',
        tier,
        ip: getClientIp(req),
        requestCount: reserved.requests,
        totalTokens: reserved.tokens,
        estimatedRequest: estimatedInputTokens,
        resetTime: reserved.resetTime
      });
      return res.status(429).json(
        tokenExhausted
          ? {
              error: WF_SSO_ENABLED
                ? 'Token quota exceeded for your tier. Please try again later.'
                : 'Token quota exceeded for this session. Please try again later.',
              code: 'SESSION_TOKEN_LIMIT',
              ...(WF_SSO_ENABLED ? { tier, upgradeable: tier !== 'premium' } : {}),
              resetTime: reserved.resetTime
            }
          : {
              error: `Rate limit exceeded. Maximum ${limits.requests} analysis requests per hour${WF_SSO_ENABLED ? ' for your tier' : ''}.`,
              code: 'SESSION_RATE_LIMIT',
              ...(WF_SSO_ENABLED ? { tier, upgradeable: tier !== 'premium' } : {}),
              resetTime: reserved.resetTime
            }
      );
    }
    
    // Accept only narrow generation controls from the browser. Tool use, response
    // schemas, stop sequences, model overrides, and sampling breadth are server-owned.
    const frontendConfig = config || generationConfig || {};
    const sdkConfig = {
      responseMimeType: 'application/json',
      candidateCount: 1,
      temperature: 0.5,
      maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
      responseSchema: SERVER_REPORT_RESPONSE_SCHEMA
    };
    if (Number.isFinite(frontendConfig.maxOutputTokens)) {
      sdkConfig.maxOutputTokens = Math.min(Math.max(Math.floor(frontendConfig.maxOutputTokens), 256), AI_MAX_OUTPUT_TOKENS);
    }
    if (Number.isFinite(frontendConfig.temperature)) {
      sdkConfig.temperature = Math.min(Math.max(frontendConfig.temperature, 0), 1);
    }

    // Constant across every analysis call (shared) — systemInstruction is part
    // of the cached context, so keeping it identical avoids fragmenting the
    // implicit-cache namespace.
    sdkConfig.systemInstruction = SYSTEM_INSTRUCTION_ANALYSIS;

    // Corpus priors go at the very end (after the client's evidence) so the
    // cache-stable prefix is untouched; the cache key above stays on the
    // original prompt so identical dumps still hit cache.
    let promptForModel = serverPrompt;
    if (validation.promptType === 'windbg') {
      const priorContext = await priorContextFor(extractPromptSignal(serverPrompt));
      if (priorContext && serverPrompt.length + priorContext.length + 2 <= AI_MAX_PROMPT_CHARS) {
        promptForModel = `${serverPrompt}\n\n${priorContext}`;
      }
    }

    const response = await generateAIContent({
      model: modelName,
      contents: promptForModel,
      config: sdkConfig
    }, { deadline: aiDeadline });

    // Track real input + output tokens using the provider-normalized metadata;
    // fall back to char/4 only when the API did not report counts. The
    // difference adjusts the reserved estimate toward the actual consumption.
    const responseText = response.text ?? '';
    const actualInputTokens = response.usageMetadata?.promptTokenCount ?? estimatedInputTokens;
    const outputTokens = response.usageMetadata?.candidatesTokenCount ?? Math.ceil(responseText.length / 4);
    const tokenDelta = actualInputTokens + outputTokens - estimatedInputTokens;
    await quotaLedger.commit(reserved, { tokenDelta });

    // Log finish reason to diagnose truncation issues
    const finishReason = response.candidates?.[0]?.finishReason || 'UNKNOWN';
    const reportValidation = parseAndValidateAnalysisReport(responseText);

    log.info('ai.request', {
      sessionId: sessionId?.substring(0, 10) + '...',
      provider,
      model: response.modelVersion || modelName,
      promptType: validation.promptType,
      inputTokens: actualInputTokens,
      inputEstimate: estimatedInputTokens,
      outputTokens,
      cachedContentTokens: response.usageMetadata?.cachedContentTokenCount || 0,
      // Implicit-cache effectiveness: share of input tokens served from cache.
      // Should rise above 0 once a stable prefix has been seen recently.
      cacheHitRatio: Number(
        ((response.usageMetadata?.cachedContentTokenCount || 0) /
          Math.max(1, actualInputTokens)).toFixed(3)
      ),
      finishReason,
      sessionTotal: reserved.tokens,
      requestsRemaining: limits.requests - reserved.requests
    });

    if (!reportValidation.valid) {
      log.warn('ai.response.invalid', {
        sessionId: sessionId?.substring(0, 10) + '...',
        provider,
        model: response.modelVersion || modelName,
        reason: reportValidation.reason,
        finishReason,
        responsePreview: responseText.substring(0, 200)
      });
      // The provider call succeeded, so the reservation is live in the quota
      // window — refund it exactly as an adapter-thrown INVALID_AI_RESPONSE
      // would be refunded via the catch (issue #112).
      await refundReservation(Object.assign(new Error(reportValidation.reason), { code: 'INVALID_AI_RESPONSE' }));
      return res.status(502).json({
        error: 'AI response failed validation',
        code: 'INVALID_AI_RESPONSE'
      });
    }

    const validatedText = reportValidation.text;
    const responseData = {
      candidates: [{ content: { parts: [{ text: validatedText }] }, finishReason }],
      usageMetadata: response.usageMetadata,
      modelVersion: response.modelVersion,
      text: validatedText
    };

    // Cache only a validated analysis response. The cache is keyed by the
    // REQUESTED model — readers look the primary model up (issue #120);
    // response.cacheModel names the serving leg and stays corpus/log
    // provenance, never the cache key.
    await setCachedAnalysis(cacheKey, {
      aiReport: responseData,
      aiModel: modelName
    });
    // Only the server-rebuilt WinDBG prompt is linked to its dump and job and
    // marked verified (issue #147); a client-built prompt is recorded unlinked,
    // so it can never become a job's AI facts in /stats or the corpus priors.
    recordAiReport({
      origin: 'web',
      dataUseTerms: DATA_USE_TERMS_VERSION,
      source: ownedEvidence ? 'windbg' : validation.promptType === 'local' ? 'ai-fallback' : 'unverified',
      promptType: validation.promptType,
      promptVerified: Boolean(ownedEvidence),
      fileHash: ownedEvidence ? fileHash : undefined,
      jobId: ownedEvidence?.upstreamJobId,
      model: response.cacheModel || modelName,
      modelVersion: response.modelVersion,
      serviceTier: response.serviceTier,
      route: response.cacheModel || modelName,
      promptText: promptForModel,
      responseText: validatedText,
      report: reportValidation.report,
      usage: response.usageMetadata
    });

    // Hook D (fresh): local-parser + AI fallback completed — record stats, for
    // a dump this session uploaded only (issue #149).
    if (validation.promptType === 'local' && ownedFileHash) {
      recordStats({
        source: 'ai-fallback',
        fileHash,
        aiReport: reportValidation.report,
        promptText: validation.promptText
      });
    } else if (ownedEvidence) {
      recordWebCrashSignal(req.sessionId, fileHash, fileHandle, serverPrompt, reportValidation.report);
    }

    res.json(responseData);
  } catch (error) {
    // Refund the reservation only for failure classes that are not the
    // client's fault (provider outage, transport stall, invalid upstream
    // payload) — see refundReservation above (issue #77, #112).
    await refundReservation(error);
    log.error('ai.error', {
      code: error.code,
      status: error.status,
      message: error.message,
      stack: error.stack?.split('\n').slice(0, 3).join(' | ')
    });
    // @google/genai's ApiError carries a numeric .status but no string .code,
    // and Gemini timeouts throw a plain Error - both must map to upstream
    // statuses instead of masquerading as local 500s.
    let status;
    if (error.code === 'AI_NOT_CONFIGURED' || error.code === 'UNSUPPORTED_AI_MODEL') {
      status = 503;
    } else if (error.code === 'AI_TIMEOUT' || /timed out/i.test(error.message || '')) {
      status = 504;
    } else if (typeof error.status === 'number' && error.status >= 400) {
      status = error.status === 429 || error.status >= 500 ? 503 : 502;
    } else if (error.code === 'INVALID_AI_RESPONSE' || error.code === 'AI_AUTH_FAILED') {
      status = 502;
    } else if (error.code === 'AI_UPSTREAM_ERROR') {
      status = error.retryable ? 503 : 502;
    } else {
      status = 500;
    }
    res.status(status).json({ error: 'AI analysis failed. Please try again later.', upstreamStatus: typeof error.status === 'number' ? error.status : undefined });
  }
});

// ============================================================
// WinDBG Server Proxy Endpoints
// ============================================================

const WINDBG_API_BASE_URL = normalizeWinDbgApiBaseUrl(
  process.env.WINDBG_API_BASE_URL || process.env.WINDBG_API_URL || DEFAULT_WINDBG_API_BASE_URL
);
const WINDBG_API_KEY = process.env.WINDBG_API_KEY;

if (!WINDBG_API_KEY) {
  console.warn('WARNING: WINDBG_API_KEY not configured - WinDBG analysis will fall back to local parsing');
}

// Get cached analysis by file hash (skip upload for known-cached files)
// Returns combined WinDBG analysis and AI report from single cache key
app.get('/api/cache/get', cacheLimiter, requireSession, async (req, res) => {
  try {
    const { hash, h } = req.query;
    res.set({
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'Expires': '0'
    });

    if (!hash || typeof hash !== 'string' || !HASH_RE.test(hash)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or missing hash parameter'
      });
    }

    // Ownership gate: cached analyses may only be read by the session that
    // uploaded the dump. Un-owned hashes answer with the standard miss shape
    // so callers learn nothing about other users' cache entries.
    if (!sessionOwnsHash(req.sessionId, hash, typeof h === 'string' ? h : undefined)) {
      console.log(`[Cache] GET denied for unowned hash ${hash.substring(0, 12)}...`);
      return res.json({
        success: false,
        cached: false,
        error: 'Not found in cache'
      });
    }

    // Use the combined analysis cache.
    const cached = await getCachedAnalysis(hash);
    const modelName = getPrimaryModel();
    const cachedAiReport = getCachedAIReportForModel(cached, modelName);

    if (cached && (cached.windbgOutput || cachedAiReport)) {
      console.log(`[Cache] GET hit for hash ${hash.substring(0, 12)}...`);
      return res.json({
        success: true,
        cached: true,
        windbgAnalysis: cached.windbgOutput || null,
        analysisSignalText: cached.analysisSignalText || null,
        structured: cached.structured || null,
        aiReport: cachedAiReport,
        aiModel: cachedAiReport ? modelName : null,
        fileHash: hash
      });
    }

    console.log(`[Cache] GET miss for hash ${hash.substring(0, 12)}...`);
    return res.json({
      success: false,
      cached: false,
      error: 'Not found in cache'
    });
  } catch (error) {
    console.error('[Cache] Error getting cached analysis:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to get cached analysis'
    });
  }
});

// Client-side cache writes are disabled to prevent cache poisoning. Cache writes
// happen server-side after validated WinDBG/Gemini work.
app.post('/api/cache/set', cacheLimiter, requireSession, defaultJsonParser, async (req, res) => {
  return res.status(410).json({
    success: false,
    error: 'Client cache writes are disabled',
    code: 'CACHE_WRITE_DISABLED'
  });
});

// Check cache for file hashes (pre-upload detection)
app.post('/api/cache/check', cacheLimiter, requireSession, defaultJsonParser, async (req, res) => {
  try {
    const { hashes, handles } = req.body;

    if (!hashes || !Array.isArray(hashes)) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: hashes (array of file hashes)'
      });
    }

    // Validate first, then cap: slicing before filtering would let 20
    // malformed entries crowd out every real hash in the same request.
    const validHashes = (Array.isArray(hashes) ? hashes : [])
      .filter(hash => typeof hash === 'string' && HASH_RE.test(hash));
    const hashesToCheck = validHashes.slice(0, 20);
    const results = {};

    // Check each hash against the combined cache. Same ownership rule as
    // GET /api/cache/get: a hash this session never uploaded reports cached:false,
    // so the endpoint cannot be used as a cross-user "has anyone analyzed this
    // dump?" oracle. The client only probes hashes it has uploaded itself.
    const handleFor = hash => (
      handles && typeof handles === 'object' && typeof handles[hash] === 'string' ? handles[hash] : undefined
    );
    const checkPromises = hashesToCheck
      .map(async (hash) => {
        if (!sessionOwnsHash(req.sessionId, hash, handleFor(hash))) {
          results[hash] = false;
          return;
        }
        const cached = await isAnalysisCached(hash);
        results[hash] = cached;
      });

    await Promise.all(checkPromises);

    console.log(`[Cache] Checked ${hashesToCheck.length} hashes, ${Object.values(results).filter(Boolean).length} cached`);

    return res.json({
      success: true,
      cached: results
    });
  } catch (error) {
    console.error('[Cache] Error checking cache:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to check cache'
    });
  }
});

// Deep WinDBG kernel-dump analysis is a Premium Supporters feature. Non-premium
// tiers (anonymous + logged-in members) fall back client-side to the local
// parser + Gemini analysis path, so a 403 here is expected, not an error. Only
// enforced when the upgrade is live; checked before upload limiters (#465).
function requirePremiumWinDbg(req, res, next) {
  if (WF_SSO_ENABLED && (req.tier || 'anon') !== 'premium') {
    return res.status(403).json({
      success: false,
      error: 'Deep WinDBG analysis is a WindowsForum Premium Supporters feature.',
      code: 'PREMIUM_REQUIRED'
    });
  }
  next();
}

// Upload dump file to WinDBG server
app.post('/api/windbg/upload', rejectLargeBody(MAX_UPLOAD_REQUEST_SIZE), requireSession, requirePremiumWinDbg, requireDataUseTerms, windbgUploadCapGate, windbgUploadLimiter, windbgUploadSessionLimiter, windbgUploadConcurrency, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No file uploaded. Use multipart form with "file" field.'
      });
    }

    // The client-supplied uid is advisory: the server recomputes the hash
    // below and always uses its own. A missing or malformed uid (e.g. a
    // trailing multipart field that was lost) is treated as not supplied
    // rather than failing a valid upload (#244).
    const suppliedUid = typeof req.body?.uid === 'string' && HASH_RE.test(req.body.uid)
      ? req.body.uid
      : null;
    let fileName = sanitizeUploadFileName(req.file.originalname || 'upload.dmp');
    const fileBuffer = req.file.buffer;

    const validation = validateUploadedBuffer(fileBuffer, fileName, { allowArchives: false });
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: validation.error
      });
    }

    const serverHash = hashContent(fileBuffer);
    if (suppliedUid && suppliedUid !== serverHash) {
      log.warn('windbg.uid_mismatch', {
        supplied: suppliedUid.substring(0, 12),
        computed: serverHash.substring(0, 12),
        sessionId: req.sessionId?.substring(0, 10) + '...'
      });
    }
    const uid = serverHash;
    markSessionHash(req.sessionId, uid);

    // UID is now the file hash (computed client-side), use it directly for caching
    console.log('[WinDBG] File hash UID:', uid, 'Size:', fileBuffer.length);

    // Check cache for existing WinDBG analysis
    const cached = await getCachedAnalysis(uid);
    const cachedAnalysis = cached?.windbgOutput
      ? {
          windbgOutput: cached.windbgOutput,
          analysisSignalText: cached.analysisSignalText,
          structured: cached.structured
        }
      : null;
    if (cachedAnalysis?.windbgOutput) {
      console.log('[WinDBG] Cache HIT - returning cached analysis for:', fileName);
      return res.json({
        success: true,
        cached: true,
        cachedAnalysis: cachedAnalysis.windbgOutput,
        cachedSignal: cachedAnalysis.analysisSignalText,
        cachedStructured: cachedAnalysis.structured,
        data: {
          uid,
          queue_position: 0,
          handle: fileHandleCodec.issue({ fileHash: uid, sessionId: req.sessionId })
        }
      });
    }

    if (!WINDBG_API_KEY) {
      return res.status(503).json({
        success: false,
        error: 'WinDBG service not configured'
      });
    }

    console.log('[WinDBG] Cache MISS - uploading file:', fileName, 'UID:', uid);

    // Answer before Cloudflare's 100 s origin timeout cuts the response: a
    // slower submit keeps running and a retry of the same dump joins or
    // adopts it on this instance (issue #276, server/windbgUploadSubmit.js).
    const submitted = await windbgUploadSubmitter.submitWithinBudget(uid, () => submitWinDbgJob({
      baseUrl: WINDBG_API_BASE_URL,
      apiKey: WINDBG_API_KEY,
      fileBuffer,
      fileName,
      signal: timeoutSignal(WINDBG_UPLOAD_TIMEOUT_MS)
    }));
    if (submitted.outcome === 'busy') {
      res.set('Retry-After', '15');
      return res.status(429).json({
        success: false,
        error: 'Server is busy. Please retry shortly.',
        code: 'WINDBG_UPLOAD_BUSY'
      });
    }
    if (submitted.outcome === 'unconfirmed') {
      // An earlier submit of this dump failed after WinDbg-API may have
      // queued it; submitting again could queue a second job (issue #328).
      log.warn('windbg.upload.held_unconfirmed', { uid: uid.substring(0, 12) });
      return res.status(409).json({
        success: false,
        error: 'This dump was sent to the debugging server recently and may still be processing there, so it was not sent again. Please try again later.',
        code: 'WINDBG_UPLOAD_PENDING',
        retryable: false
      });
    }
    if (submitted.outcome === 'timeout') {
      log.warn('windbg.upload.slow_submit', { uid: uid.substring(0, 12), budgetMs: WINDBG_UPLOAD_RESPONSE_BUDGET_MS });
      res.set('Retry-After', '15');
      return res.status(504).json({
        success: false,
        error: 'The debugging server is slow to accept the upload. Please retry in a moment.',
        code: 'WINDBG_UPLOAD_TIMEOUT',
        retryable: true
      });
    }
    const submitResult = submitted.result;
    // The dump type rides along to the download hook's stats record (the
    // buffer only exists here, and download may land on another instance).
    const dumpType = detectDumpType(fileBuffer);
    markWinDbgJob(req.sessionId, uid, submitResult.job_id, dumpType, fileBuffer.length);

    console.log('[WinDBG] Upload accepted. Upstream job:', submitResult.job_id, submitted.reused ? '(adopted from an earlier slow submit)' : '');
    res.json({
      success: true,
      message: 'WinDBG analysis queued',
      data: {
        uid,
        filename: fileName,
        size: fileBuffer.length,
        status: 'pending',
        // Omitted when upstream reports none (its submit 202 has no queue
        // position); 0 would read as "next in line" (#271).
        queue_position: submitResult.queue_position ?? undefined,
        total_pending: undefined,
        // Signed proof of ownership + upstream job id: poll/download/cache
        // reads carry it so any instance can serve them.
        handle: fileHandleCodec.issue({ fileHash: uid, jobId: submitResult.job_id, dumpType, size: fileBuffer.length, sessionId: req.sessionId })
      }
    });
  } catch (error) {
    log.error('windbg.upload.fail', windbgFailureLogFields(error));
    const failure = windbgUploadFailureResponse(error);
    if (failure.headers) res.set(failure.headers);
    res.status(failure.status).json(failure.body);
  }
});

// Poll WinDBG status
app.get('/api/windbg/status', windbgPollLimiter, requireSession, async (req, res) => {
  try {
    if (!WINDBG_API_KEY) {
      return res.status(503).json({
        success: false,
        error: 'WinDBG service not configured'
      });
    }

    const { uid, h } = req.query;

    if (!uid || typeof uid !== 'string' || !HASH_RE.test(uid)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or missing parameter: uid'
      });
    }
    const ownership = getOwnedWinDbgJob(req.sessionId, uid, typeof h === 'string' ? h : undefined);
    if (!ownership) {
      return res.status(403).json({
        success: false,
        error: 'WinDBG job is not available for this session',
        code: 'WINDBG_FORBIDDEN'
      });
    }

    const { upstreamJobId } = ownership;
    console.log('[WinDBG] Checking status for UID:', uid, 'Upstream job:', upstreamJobId);

    const job = await getWinDbgJob({
      baseUrl: WINDBG_API_BASE_URL,
      apiKey: WINDBG_API_KEY,
      jobId: upstreamJobId,
      statusOnly: true,
      signal: timeoutSignal(WINDBG_POLL_TIMEOUT_MS)
    });
    const result = toLegacyWinDbgStatusResponse(job, uid);
    console.log('[WinDBG] Status response:', result.data?.status, 'for UID:', uid);
    // The browser gets a fixed message per error_category; keep the raw
    // upstream job error (cdb stderr, storage text) in the logs, bounded.
    const jobErrorFields = winDbgJobErrorLogFields(job);
    if (jobErrorFields) log.warn('windbg.job.error', { uid, ...jobErrorFields });

    // CRITICAL: Set no-cache headers on response to prevent browser/CDN caching
    res.set({
      'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    res.json(result);
  } catch (error) {
    // Upstream error text can carry the WinDBG service's raw response body:
    // log it (bounded), return a generic message.
    log.error('windbg.status.fail', windbgFailureLogFields(error));
    res.status(winDbgUpstreamHttpStatus(error)).json({
      success: false,
      error: 'Failed to check WinDBG status. Please try again later.',
      code: winDbgUpstreamFailureCode(error)
    });
  }
});

// Download WinDBG analysis result
app.get('/api/windbg/download', windbgPollLimiter, requireSession, async (req, res) => {
  try {
    if (!WINDBG_API_KEY) {
      return res.status(503).json({
        success: false,
        error: 'WinDBG service not configured'
      });
    }

    const { uid, h } = req.query;

    if (!uid || typeof uid !== 'string' || !HASH_RE.test(uid)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or missing parameter: uid'
      });
    }
    const ownership = getOwnedWinDbgJob(req.sessionId, uid, typeof h === 'string' ? h : undefined);
    if (!ownership) {
      return res.status(403).json({
        success: false,
        error: 'WinDBG job is not available for this session',
        code: 'WINDBG_FORBIDDEN'
      });
    }

    const { upstreamJobId } = ownership;
    const job = await getWinDbgJob({
      baseUrl: WINDBG_API_BASE_URL,
      apiKey: WINDBG_API_KEY,
      jobId: upstreamJobId,
      signal: timeoutSignal(WINDBG_DOWNLOAD_TIMEOUT_MS)
    });
    const status = toLegacyWinDbgStatusResponse(job, uid).data.status;
    if (status !== 'completed') {
      return res.status(409).json({
        success: false,
        error: `WinDBG analysis is not complete (status: ${status})`
      });
    }

    const {
      analysisText,
      analysisSignalText,
      structured
    } = extractWinDbgAnalysisPackage(job);
    if (!analysisText) {
      throw new Error('Completed WinDBG job did not include analysis output');
    }
    rememberWinDbgSignal(upstreamJobId, analysisSignalText);
    console.log('[WinDBG] Downloaded analysis:', analysisText.length, 'bytes', 'AI signal:', analysisSignalText.length, 'bytes');

    // Cache the WinDBG output (UID is the file hash)
    await setCachedAnalysis(uid, {
      windbgOutput: analysisText,
      analysisSignalText,
      structured,
      // Provenance stamp (issue #78): this hash-keyed entry holds server-fetched
      // WinDBG evidence, so it may serve as the shared cache for other uploaders.
      windbgDerived: true,
    });

    // Web WinDBG analysis completed — record crash stats. The dump type was
    // classified at upload and carried in the handle / upload record.
    recordStats({
      source: 'windbg',
      fileHash: uid,
      structured,
      analysisText,
      dumpType: ownership.dumpType
    });
    recordCorpus(job, { fileHash: uid, fileSizeBytes: ownership.fileSizeBytes, dataUseTerms: DATA_USE_TERMS_VERSION });

    res.json({
      success: true,
      analysisText,
      analysisSignalText,
      structured
    });
  } catch (error) {
    log.error('windbg.download.fail', windbgFailureLogFields(error));
    res.status(winDbgUpstreamHttpStatus(error)).json({
      success: false,
      error: 'Failed to download the WinDBG analysis. Please try again later.',
      code: winDbgUpstreamFailureCode(error)
    });
  }
});

// ============================================================
// Archive Extraction Endpoint (7z/RAR)
// ============================================================
// Error codes that mean archive extraction failed on our side (tmp disk, missing
// 7z/bsdtar binary), not because of the uploaded archive.
const ARCHIVE_INFRASTRUCTURE_ERROR_CODES = ['ENOSPC', 'EIO', 'ENOENT', 'EACCES', 'EMFILE'];

app.post('/api/extract-archive', rejectLargeBody(MAX_RAW_FILE_SIZE + 1024 * 1024), requireSession, archiveLimiter, archiveSessionLimiter, archiveConcurrency, requireDataUseTerms, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No file uploaded'
      });
    }

    let buffer = req.file.buffer;
    const fileName = sanitizeUploadFileName(req.file.originalname || 'archive');
    const validation = validateUploadedBuffer(buffer, fileName, { allowArchives: true });
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: validation.error
      });
    }
    const archiveType = detectArchiveType(buffer);

    if (!archiveType || archiveType === 'zip') {
      return res.status(400).json({
        success: false,
        error: 'File is not a supported archive format (.7z or .rar)'
      });
    }

    console.log(`[Archive] Extracting ${archiveType} archive: ${fileName} (${buffer.length} bytes)`);

    const extractedDumps = await extractDumpsFromArchive(buffer, fileName, archiveType);
    // Release the uploaded archive buffer before building the output ZIP (#446).
    req.file.buffer = null;
    buffer = null;
    const totalExtractedSize = extractedDumps.reduce((sum, dump) => sum + dump.buffer.length, 0);
    if (totalExtractedSize > MAX_EXTRACTED_ARCHIVE_SIZE) {
      return res.status(400).json({
        success: false,
        error: `Extracted files are too large (${(totalExtractedSize / 1024 / 1024).toFixed(1)}MB). Maximum is ${(MAX_EXTRACTED_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)}MB.`
      });
    }

    if (extractedDumps.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No dump files (.dmp, .mdmp, .hdmp, .kdmp) found in archive'
      });
    }

    console.log(`[Archive] Extracted ${extractedDumps.length} dump file(s) from ${fileName}`);

    const outputZip = new JSZip();
    for (const dump of extractedDumps) {
      outputZip.file(dump.sourcePath || dump.fileName, dump.buffer, { compression: 'STORE' });
    }

    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${sanitizeUploadFileName(fileName.replace(/\.[^.]+$/, ''))}-dumps.zip"`,
      'X-Archive-Type': archiveType,
      'X-Original-Archive': encodeURIComponent(fileName)
    });
    const zipStream = outputZip.generateNodeStream({
      type: 'nodebuffer',
      streamFiles: true,
      compression: 'STORE'
    });
    await new Promise((resolve, reject) => {
      res.once('close', () => { zipStream.destroy?.(); resolve(); });
      res.once('finish', resolve);
      zipStream.on('error', err => {
        if (res.headersSent) {
          res.destroy();
          resolve();
        } else {
          reject(err);
        }
      });
      zipStream.pipe(res);
    });
  } catch (error) {
    console.error('[Archive] Extraction error:', error);
    // Infrastructure failures (ENOSPC/EIO on tmp, missing 7z/bsdtar binary) are
    // server faults, not client mistakes - report 5xx so alerting sees them.
    const infraCode = ARCHIVE_INFRASTRUCTURE_ERROR_CODES.includes(error?.code);
    if (infraCode) {
      res.status(500).json({
        success: false,
        error: 'Archive extraction failed due to a temporary server issue. Please try again later.',
        code: 'ARCHIVE_INFRASTRUCTURE_ERROR'
      });
      return;
    }
    res.status(400).json({
      success: false,
      error: 'Failed to extract archive. Please ensure it is a valid format and is not password-protected.'
    });
  }
});

// ============================================================
// External API Endpoint for BSOD Analysis
// ============================================================
// This endpoint accepts dump files and returns structured analysis
// Authentication: X-API-Key header with BSOD_API_KEY
// Used by external services (e.g., XenForo integration)

/**
 * Generate a unique UID for WinDBG uploads
 */
/**
 * Upload file buffer to WinDBG server
 */
async function uploadBufferToWinDBG(fileBuffer, fileName) {
  const result = await submitWinDbgJob({
    baseUrl: WINDBG_API_BASE_URL,
    apiKey: WINDBG_API_KEY,
    fileBuffer,
    fileName,
    // The upstream API exposes no caller idempotency key. Do not hide a
    // second non-idempotent submit inside this durable external handoff.
    maxAttempts: 1,
    signal: timeoutSignal(WINDBG_UPLOAD_TIMEOUT_MS)
  });

  return {
    success: true,
    jobId: result.job_id,
    data: result
  };
}

/**
 * Extract culprit module from WinDBG output
 */
function extractCulpritFromWinDBG(windbgOutput) {
  const moduleMatch = windbgOutput.match(/MODULE_NAME:\s*(\S+)/i);
  if (moduleMatch) return moduleMatch[1];

  const imageMatch = windbgOutput.match(/IMAGE_NAME:\s*(\S+)/i);
  if (imageMatch) return imageMatch[1];

  const faultingMatch = windbgOutput.match(/FAULTING_MODULE:\s*\S+\s+(\S+)/i);
  if (faultingMatch) return faultingMatch[1];

  return 'Unknown';
}

/**
 * Generate AI report from WinDBG analysis
 * Uses cache to avoid redundant Gemini API calls
 */
// Extract the signal-bearing slice of a WinDBG analysis. Raw outputs run 500-650KB but
// ~96% is init banners, Path validation, per-module symbol-load diagnostics, and NatVis
// teardown. The diagnostic content (bugcheck code/args, stack text, FAILURE_BUCKET_ID,
// MODULE_NAME) sits between the "Bugcheck Analysis" header and the terminating `quit:`.
function extractCrashSignal(raw, maxBytes = 16384) {
  if (!raw || typeof raw !== 'string') return raw;

  const startMarker = raw.indexOf('Bugcheck Analysis');
  const headerStart = startMarker > -1 ? raw.lastIndexOf('\n***', startMarker) : -1;
  const quitIdx = raw.lastIndexOf('\nquit:');

  let slice;
  if (headerStart > -1 && quitIdx > headerStart) slice = raw.slice(headerStart, quitIdx);
  else if (headerStart > -1) slice = raw.slice(headerStart);
  else slice = raw.slice(0, maxBytes);

  slice = slice
    .split('\n')
    .filter(line => !/^NatVis script (loaded|unloaded)/.test(line))
    .filter(line => !/^\s*Deferred\s+/.test(line))
    .filter(line => !/^\*{10,}\s*(Preparing|Waiting|Path validation|Symbol Loading Error Summary)/.test(line))
    .join('\n');

  if (slice.length > maxBytes) {
    const head = Math.floor(maxBytes * 0.75);
    const tail = maxBytes - head - 40;
    slice = `${slice.slice(0, head)}\n\n[... ${slice.length - head - tail} bytes elided ...]\n\n${slice.slice(-tail)}`;
  }
  return slice;
}

async function generateAIReportFromWinDBG(fileName, dumpType, fileSize, windbgAnalysis, fileHash, options = {}) {
  // The caller's deadline when it has one (the status poll's, issue #305),
  // else one started before the cache and prior-context awaits.
  const deadline = options.deadline || createAIDeadline({ budgetMs: AI_REQUEST_DEADLINE_MS });
  const modelName = getPrimaryModel();
  const parsedFields = parseWinDbgOutput(windbgAnalysis);
  const structuredFields = mapStructuredSignalToReport(options.structured);
  const enrichReport = (report) => {
    const merged = mergeReportWithWinDbgFields(report, structuredFields, parsedFields);
    return normalizeAnalysisReport(merged, { serverMerged: true }) || merged;
  };
  log.info('api_ai.windbg_fields', {
    failureBucketId: !!(parsedFields.failureBucketId || structuredFields.failureBucketId),
    symbolName: !!(parsedFields.symbolName || structuredFields.symbolName),
    callStackFrames: parsedFields.callStack?.length || structuredFields.callStack?.length || 0,
    processName: parsedFields.systemInfo?.processName || structuredFields.systemInfo?.processName || null,
    kernelBuild: parsedFields.systemInfo?.kernelBuild || structuredFields.systemInfo?.kernelBuild || null
  });
  // Check cache first — prefer stable fileHash; fall back to a prompt-namespaced
  // key over the analysis text (never addressable as a file hash).
  const cacheKey = fileHash || getPromptCacheKey(hashContent(windbgAnalysis));
  const cachedAnalysis = await getCachedAnalysis(cacheKey);
  const cachedReport = getCachedAIReportForModel(cachedAnalysis, modelName);
  if (cachedReport) {
    const normalizedCachedReport = normalizeAnalysisReport(cachedReport);
    if (normalizedCachedReport) {
      console.log('[API/AI] Using cached AI report');
      const report = enrichReport(normalizedCachedReport);
      crashSignal.record(report, fileHash);  // idempotent — captures pre-hook analyses
      return { ...report, cached: true };
    }
    const cachedText = typeof cachedReport.text === 'string'
      ? cachedReport.text
      : JSON.stringify(cachedReport);
    const cachedValidation = parseAndValidateAnalysisReport(cachedText);
    if (cachedValidation.valid) {
      console.log('[API/AI] Using cached AI report');
      const report = enrichReport(cachedValidation.report);
      crashSignal.record(report, fileHash);  // idempotent — captures pre-hook analyses
      return { ...report, cached: true };
    }
    log.warn('api_ai.cache.invalid', { reason: cachedValidation.reason });
  }

  console.log('[API/AI] Generating AI report from WinDBG analysis...');

  const structuredSignal = typeof options.analysisSignalText === 'string'
    ? options.analysisSignalText.trim()
    : '';
  let analysisForPrompt = structuredSignal || extractCrashSignal(windbgAnalysis);
  const promptSource = structuredSignal ? 'structured JSON' : 'raw excerpt';
  console.log(`[API/AI] WinDBG AI evidence (${promptSource}): ${windbgAnalysis.length} -> ${analysisForPrompt.length} chars`);

  // Invariant WinDBG instructions + JSON schema live in WINDBG_PREFIX (shared,
  // cache-stable). Only per-dump file info + relevant WinDBG evidence goes in
  // the tail so provider-side prefix caching can be reused across analyses.
  // The caller-supplied name (a forum attachment name) stays out of the prompt:
  // this report is written to the shared per-file cache entry (issue #145).
  let evidence = buildWinDbgEvidence({
    fileName: SERVER_PROMPT_FILE_NAME,
    dumpType,
    fileSize,
    analysisForPrompt,
    structured: Boolean(structuredSignal)
  });
  let prompt = wrapWithEvidence(WINDBG_PREFIX, evidence);
  // Enforce AI_MAX_PROMPT_CHARS even when structuredSignal is supplied (#452).
  if (prompt.length > AI_MAX_PROMPT_CHARS) {
    const excess = prompt.length - AI_MAX_PROMPT_CHARS;
    analysisForPrompt = analysisForPrompt.slice(0, Math.max(0, analysisForPrompt.length - excess));
    evidence = buildWinDbgEvidence({
      fileName: SERVER_PROMPT_FILE_NAME,
      dumpType,
      fileSize,
      analysisForPrompt,
      structured: Boolean(structuredSignal)
    });
    prompt = wrapWithEvidence(WINDBG_PREFIX, evidence);
    if (prompt.length > AI_MAX_PROMPT_CHARS) prompt = prompt.slice(0, AI_MAX_PROMPT_CHARS);
  }
  const priorContext = await priorContextFor(options.structured?.bugcheck?.code || options.structured?.crash?.imageName
    ? { bugcheckCode: options.structured?.bugcheck?.code, imageName: options.structured?.crash?.imageName }
    : extractPromptSignal(evidence));
  if (priorContext && prompt.length + priorContext.length + 2 <= AI_MAX_PROMPT_CHARS) {
    prompt = `${prompt}\n\n${priorContext}`;
  }

  try {
    const response = await generateAIContent({
      model: modelName,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        temperature: 0.5,
        maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
        systemInstruction: SYSTEM_INSTRUCTION_ANALYSIS
      }
    }, { deadline });
    const responseText = response.text ?? '';

    const reportValidation = parseAndValidateAnalysisReport(responseText);
    if (!reportValidation.valid) {
      throw new Error(reportValidation.reason);
    }
    const aiReport = reportValidation.report;
    const report = enrichReport(aiReport);

    // Cache the compact AI response; deterministic WinDBG fields are rebuilt from
    // the separately cached raw/structured evidence on every return path. The
    // provenance stamp marks this as WinDBG-derived analysis (issue #78). The
    // entry is keyed by the REQUESTED model — readers look the primary model up
    // (issue #120); cacheModel stays corpus/log provenance.
    await setCachedAnalysis(cacheKey, {
      aiReport,
      aiModel: modelName,
      windbgDerived: true
    });
    crashSignal.record(report, fileHash);   // durable WF capture (best-effort, env-gated)
    recordAiReport({
      origin: 'api',
      dataUseTerms: `api-${DATA_USE_TERMS_VERSION}`,
      source: 'windbg',
      promptType: 'windbg',
      promptVerified: true,
      fileHash,
      jobId: options.jobId,
      model: response.cacheModel || modelName,
      modelVersion: response.modelVersion,
      serviceTier: response.serviceTier,
      route: response.cacheModel || modelName,
      promptText: prompt,
      responseText,
      report: aiReport,
      finalReport: report,
      usage: response.usageMetadata
    });
    return report;
  } catch (error) {
    console.error('[API/AI] AI analysis error:', error);
    // Return basic report if AI fails (don't cache failures). aiAvailable:false
    // lets API consumers distinguish degraded output from a real AI report.
    return enrichReport({
      summary: `Windows crash in ${fileName} analyzed by WinDBG`,
      probableCause: 'WinDBG analysis completed but AI interpretation failed.',
      culprit: extractCulpritFromWinDBG(windbgAnalysis),
      recommendations: [
        'Review the raw WinDBG output manually',
        'Update drivers mentioned in the analysis',
        'Check Windows Event Viewer for related errors'
      ],
      aiAvailable: false,
      aiError: 'AI interpretation unavailable'
    });
  }
}

const externalJobCodec = createExternalJobCodec({
  secret: ACTUAL_SESSION_SECRET,
  previousSecret: process.env.SESSION_SECRET_PREVIOUS,
  maxAgeMs: EXTERNAL_JOB_UID_LIFETIME_MS
});
const externalSubmissionReuse = createExternalSubmissionReuse({
  recent: recentExternalSubmissions,
  codec: externalJobCodec,
  shared: sharedExternalReuseKv
});
// Report generation reached from a status poll runs inside the poll, after
// the client may have gone (server/concurrency.js), so it takes its own slot
// like the submit route does; a busy instance answers "processing" and the
// next poll retries (issue #136).
const externalReportConcurrency = createConcurrencyLimiter(2, 'ANALYSIS_BUSY');

async function generateExternalReport(job, analysis, { deadline } = {}) {
  const release = externalReportConcurrency.tryAcquire();
  if (!release) throw Object.assign(new Error('report generation busy'), { code: 'ANALYSIS_BUSY' });
  try {
    return await generateAIReportFromWinDBG(
      job.fileName,
      job.dumpType,
      job.fileSize,
      analysis.windbgOutput,
      job.fileHash,
      {
        analysisSignalText: analysis.analysisSignalText,
        structured: analysis.structured,
        jobId: job.upstreamJobId,
        deadline
      }
    );
  } finally {
    release();
  }
}
const externalJobResolver = createExternalJobResolver({
  // Lightweight status poll (?view=status, #471); full result is fetched only
  // once the job reaches 'completed'.
  getUpstreamStatus: jobId => getWinDbgJob({
    baseUrl: WINDBG_API_BASE_URL,
    apiKey: WINDBG_API_KEY,
    jobId,
    statusOnly: true,
    signal: timeoutSignal(WINDBG_STATUS_TIMEOUT_MS)
  }),
  getUpstreamJob: jobId => getWinDbgJob({
    baseUrl: WINDBG_API_BASE_URL,
    apiKey: WINDBG_API_KEY,
    jobId,
    signal: timeoutSignal(WINDBG_DOWNLOAD_TIMEOUT_MS)
  }),
  mapUpstreamStatus: mapWinDbgJobStatus,
  extractAnalysis: extractWinDbgAnalysisPackage,
  loadCachedAnalysis: fileHash => getCachedAnalysis(fileHash),
  cacheAnalysis: cacheExternalWinDbgAnalysis,
  generateReport: generateExternalReport,
  recordStats: (job, analysis) => recordStats({
    source: 'windbg',
    fileHash: job.fileHash,
    structured: analysis.structured,
    analysisText: analysis.analysisText,
    dumpType: job.dumpType
  }),
  recordCorpus: (job, upstream) => recordCorpus(upstream, { fileHash: job.fileHash, fileSizeBytes: job.fileSize, dataUseTerms: `api-${DATA_USE_TERMS_VERSION}` }),
  findRelated: (_job, analysis, report) => forumRelated.findForAnalysis({ structured: analysis.structured, report }),
  // A degraded report must not be handed back to a resubmission of the same
  // dump: drop the reuse entry so it starts a fresh run (issue #256).
  // One upstream job can have several uids (#330), so the entry is matched by
  // upstream job, not uid text.
  onDegraded: job => externalSubmissionReuse.forget(job),
  // Likewise a failure a fresh submission may fix: the resubmission starts a
  // new upstream job instead of getting the failed uid back (issue #329).
  onFailed: job => externalSubmissionReuse.forget(job),
  sharedState: sharedExternalJobKv,
  deadlineMs: EXTERNAL_JOB_DEADLINE_SECONDS * 1000,
  resultTtlMs: EXTERNAL_JOB_TTL_MS,
  logger: log
});

function acceptedExternalJob(uid, status) {
  return { success: true, status, uid, checkStatusUrl: `/api/analyze/status/${uid}` };
}

/**
 * Determine dump type from file content
 */
function detectDumpType(fileBuffer) {
  // Check magic bytes
  const header = fileBuffer.slice(0, 8).toString('ascii');

  // MDMP = Minidump
  if (header.startsWith('MDMP')) {
    return 'minidump';
  }

  // PAGEDU64 = Full/Kernel dump
  if (header.startsWith('PAGEDU64') || header.startsWith('PAGEDUMP')) {
    return 'kernel';
  }

  // Default to kernel for large files
  if (fileBuffer.length >= 5 * 1024 * 1024) {
    return 'kernel';
  }

  return 'minidump';
}

// Read a single JSZip entry with live inflated-byte counting so a lying
// central-directory header cannot exhaust memory (#446).
function readZipEntryBounded(file, maxEntryBytes) {
  return new Promise((resolve, reject) => {
    const stream = file.nodeStream('nodebuffer');
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      stream.destroy?.();
      reject(err);
    };
    stream.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxEntryBytes) {
        fail(new Error(`ZIP extraction size exceeds ${(MAX_EXTRACTED_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)}MB.`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, bytes));
    });
    stream.on('error', fail);
  });
}

// Extract dump files from ZIP archive
async function extractDumpsFromZip(zipBuffer, originalName) {
  const results = [];

  try {
    const zip = await JSZip.loadAsync(zipBuffer);
    let fileCount = 0;
    let totalExtractedSize = 0;

    for (const [entryPath, file] of Object.entries(zip.files)) {
      if (file.dir) continue;
      fileCount++;
      if (fileCount > MAX_ARCHIVE_FILE_COUNT) {
        throw new Error(`ZIP contains too many files. Maximum is ${MAX_ARCHIVE_FILE_COUNT}.`);
      }
      if (!validatePathEntry(entryPath)) {
        throw new Error('ZIP contains an unsafe path');
      }

      const lowerPath = entryPath.toLowerCase();
      const isDump = DUMP_EXTENSIONS.some(ext => lowerPath.endsWith(ext));

      if (isDump) {
        const listedSize = file._data?.uncompressedSize;
        if (Number.isFinite(listedSize) && (listedSize > MAX_RAW_FILE_SIZE || totalExtractedSize + listedSize > MAX_EXTRACTED_ARCHIVE_SIZE)) {
          throw new Error(`ZIP extraction size exceeds ${(MAX_EXTRACTED_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)}MB.`);
        }
        const entryMaxBytes = Math.min(MAX_RAW_FILE_SIZE, MAX_EXTRACTED_ARCHIVE_SIZE - totalExtractedSize);
        const content = await readZipEntryBounded(file, entryMaxBytes);
        totalExtractedSize += content.length;
        if (totalExtractedSize > MAX_EXTRACTED_ARCHIVE_SIZE) {
          throw new Error(`ZIP extraction size exceeds ${(MAX_EXTRACTED_ARCHIVE_SIZE / 1024 / 1024).toFixed(0)}MB.`);
        }
        const fileName = sanitizeUploadFileName(entryPath.split('/').pop());
        // /api/analyze re-validates the chosen dump (32-bit refused there).
        const validation = validateUploadedBuffer(content, fileName, { allowArchives: false, allow32BitKernelDumps: true });
        if (!validation.valid) {
          throw new Error(`Invalid dump inside ZIP: ${validation.error}`);
        }
        results.push({
          fileName,
          sourcePath: entryPath,
          buffer: content,
          originalZip: originalName
        });
      }
    }
    if (zipBuffer.length > 0 && totalExtractedSize / zipBuffer.length > MAX_ARCHIVE_COMPRESSION_RATIO) {
      throw new Error('ZIP compression ratio too high — possible archive bomb');
    }
  } catch (error) {
    console.error(`[ZIP] Failed to extract from ${originalName}:`, error.message);
    throw new Error(`Failed to extract ZIP: ${error.message}`);
  }

  return results;
}

/**
 * Extract .dmp files from any supported archive (.zip, .7z, .rar).
 * Delegates to server/archiveExtract.js, which routes every format — including
 * .zip — through the bounded list-first/extract-to-disk/verify-on-disk path
 * (issue #76). `originalName` is retained in the signature for callers that
 * still pass it; the module no longer attaches it to results.
 */
const archiveDumpExtractor = createArchiveDumpExtractor({
  maxRawFileSize: MAX_RAW_FILE_SIZE,
  maxExtractedSize: MAX_EXTRACTED_ARCHIVE_SIZE,
  maxFileCount: MAX_ARCHIVE_FILE_COUNT,
  maxCompressionRatio: MAX_ARCHIVE_COMPRESSION_RATIO
});

const extractDumpsFromArchive = (buffer, originalName, archiveType) =>
  archiveDumpExtractor.extractDumps(buffer, originalName, archiveType);

// Engine selection for .zip uploads. '7z' (default) extracts on disk with
// pre-extraction bounds; 'jszip' restores the retired in-memory path for one
// release as a config-only rollback.
const ARCHIVE_EXTRACT_ENGINE =
  (process.env.ARCHIVE_EXTRACT_ENGINE || '7z').toLowerCase() === 'jszip' ? 'jszip' : '7z';

// Main external API endpoint
// Main external API endpoint
app.post('/api/analyze', requireApiKey, externalAnalyzeSubmitLimiter, rejectLargeBody(MAX_RAW_FILE_SIZE + 1024 * 1024), externalAnalyzeConcurrency, upload.single('file'), async (req, res) => {
  const startTime = Date.now();

  try {
    // Validate file upload
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No file uploaded. Use multipart form with "file" field.',
        code: 'NO_FILE'
      });
    }

    let fileBuffer = req.file.buffer;
    let fileName = sanitizeUploadFileName(req.file.originalname || 'upload.dmp');
    const originalFileSize = fileBuffer.length;
    let originalZip = null;

    const initialValidation = validateUploadedBuffer(fileBuffer, fileName, { allowArchives: true });
    if (!initialValidation.valid) {
      return res.status(400).json({
        success: false,
        error: initialValidation.error,
        code: initialValidation.code || 'INVALID_FILE'
      });
    }

    console.log(`[API/Analyze] Received file: ${fileName} (${originalFileSize} bytes)`);

    // Check if file is an archive and extract dumps
    const archiveType = detectArchiveType(fileBuffer);
    if (archiveType) {
      console.log(`[API/Analyze] Detected ${archiveType} archive, extracting dumps (engine: ${ARCHIVE_EXTRACT_ENGINE})...`);

      let extractedDumps;
      try {
        if (archiveType === 'zip' && ARCHIVE_EXTRACT_ENGINE === 'jszip') {
          // Kill switch for one release (issue #76): the in-memory JSZip path
          // predates the bounded on-disk extractor and is retired by default.
          extractedDumps = await extractDumpsFromZip(fileBuffer, fileName);
        } else {
          extractedDumps = await extractDumpsFromArchive(fileBuffer, fileName, archiveType);
        }
      } catch (error) {
        // Same split as /api/extract-archive: a corrupt, encrypted, oversized
        // or unsafe archive is the caller's problem (400, do not retry); only
        // infrastructure failures are a 500 the forum worker should retry.
        if (ARCHIVE_INFRASTRUCTURE_ERROR_CODES.includes(error?.code)) throw error;
        log.warn('analyze.archive_rejected', { archiveType, message: String(error?.message || '').slice(0, 160) });
        return res.status(400).json({
          success: false,
          error: 'Failed to extract archive. Please ensure it is a valid format and is not password-protected.',
          code: 'INVALID_ARCHIVE'
        });
      }

      if (extractedDumps.length === 0) {
        return res.status(400).json({
          success: false,
          error: `No dump files (.dmp, .mdmp, .hdmp, .kdmp) found in ${archiveType.toUpperCase()} archive`,
          code: 'NO_DUMPS_IN_ARCHIVE'
        });
      }

      // Analyze the first dump WinDBG accepts: extraction keeps 32-bit
      // PAGEDUMP files for the browser path, so skip past them (issue #275).
      const selection = selectAnalyzableDump(extractedDumps);
      if (selection.skipped.length > 0) {
        log.warn('analyze.archive_dumps_skipped', {
          archiveType,
          skipped: selection.skipped.slice(0, 10).map(entry => ({
            fileName: String(entry.fileName).slice(0, 120),
            code: entry.code
          }))
        });
      }
      if (!selection.dump) {
        return res.status(400).json({
          success: false,
          error: selection.validation?.error || 'No supported dump file found in archive',
          code: selection.validation?.code || 'INVALID_DUMP'
        });
      }
      const chosenDump = selection.dump;
      console.log(`[API/Analyze] Found ${extractedDumps.length} dump(s), analyzing: ${chosenDump.fileName}`);
      originalZip = fileName;
      fileName = sanitizeUploadFileName(chosenDump.fileName);
      fileBuffer = chosenDump.buffer;
    }

    const dumpValidation = validateUploadedBuffer(fileBuffer, fileName, { allowArchives: false });
    if (!dumpValidation.valid) {
      return res.status(400).json({
        success: false,
        error: dumpValidation.error,
        code: dumpValidation.code || 'INVALID_DUMP'
      });
    }

    const fileSize = fileBuffer.length;

    // Detect dump type
    const dumpType = detectDumpType(fileBuffer);
    console.log(`[API/Analyze] Detected dump type: ${dumpType}`);

    // Compute file hash for caching
    const fileHash = hashContent(fileBuffer);
    console.log(`[API/Analyze] File hash: ${fileHash.substring(0, 12)}...`);

    // A forum worker may lose the original 202 response and submit the same
    // dump again while it is still being analyzed: hand back a uid for the
    // same upstream job, carrying this submission's file metadata (#330).
    const submissionMeta = { fileName, fileSize, dumpType, originalZip };
    const reusedUid = await externalSubmissionReuse.lookupAsync(fileHash, submissionMeta);
    if (reusedUid) {
      log.info('analyze.job_reused', { fileHash: fileHash.substring(0, 12) });
      return res.status(202).json(acceptedExternalJob(reusedUid, 'processing'));
    }

    // Previous WinDBG analysis of this exact file (optional analysis cache):
    // resolve right away so the first status poll finds a finished report.
    const cachedAnalysis = await getCachedAnalysis(fileHash);
    if (cachedAnalysis?.windbgOutput) {
      log.info('analyze.windbg_cache.hit', { fileHash: fileHash.substring(0, 12) });
      const uid = externalJobCodec.issue({ fileHash, fileName, fileSize, dumpType, originalZip });
      // A busy report slot or transient trouble leaves it to the first poll.
      const result = await externalJobResolver.resolve(externalJobCodec.parse(uid))
        .catch(() => ({ status: 'processing' }));
      log.info('analyze.complete', {
        status: result.status,
        processingTime: (Date.now() - startTime) / 1000,
        analysisMethod: 'windbg',
        cached: true,
        dumpType,
        fileSize
      });
      return res.status(202).json(acceptedExternalJob(uid, result.status === 'completed' ? 'completed' : 'processing'));
    }

    console.log('[API/Analyze] Cache MISS - handing dump to WinDBG');

    // Check if WinDBG is configured
    if (!WINDBG_API_KEY) {
      return res.status(503).json({
        success: false,
        error: 'WinDBG analysis service not configured',
        code: 'WINDBG_NOT_CONFIGURED'
      });
    }

    // Check the provider selected by the server-owned model configuration.
    if (!isAIProviderConfigured(getPrimaryModel())) {
      return res.status(503).json({
        success: false,
        error: 'AI service not configured',
        code: 'AI_NOT_CONFIGURED'
      });
    }

    // A 202 is returned only after the upstream service has accepted the
    // dump; its job id travels inside the signed uid, so no job state is kept.
    // A slower submit answers a retryable 504 before Cloudflare's 100 s and
    // keeps running; a resubmission joins it or gets its uid (issue #315).
    const submitted = await submitExternalDump(fileHash, async () => {
      const upload = await uploadBufferToWinDBG(fileBuffer, fileName);
      if (!upload?.jobId) {
        throw new Error(upload?.error || 'WinDBG upload failed');
      }
      const uid = externalJobCodec.issue({
        fileHash,
        upstreamJobId: upload.jobId,
        fileName,
        fileSize,
        dumpType,
        originalZip
      });
      return { uid, upstreamJobId: upload.jobId };
    });
    if (submitted.outcome === 'busy') {
      res.set('Retry-After', '15');
      return res.status(429).json({
        success: false,
        error: 'Server is busy. Please retry shortly.',
        code: 'ANALYSIS_BUSY'
      });
    }
    if (submitted.outcome === 'unconfirmed') {
      // An earlier submit of this dump failed after WinDbg-API may have
      // queued it; submitting again could queue a second job (issue #336).
      log.warn('analyze.held_unconfirmed', { fileHash: fileHash.substring(0, 12) });
      const held = analyzeHeldSubmissionResponse(externalDumpSubmitter.holdRemainingMs(fileHash), (Date.now() - startTime) / 1000);
      res.set(held.headers);
      return res.status(held.status).json(held.body);
    }
    if (submitted.outcome === 'timeout') {
      log.warn('analyze.slow_submit', { fileHash: fileHash.substring(0, 12), budgetMs: WINDBG_UPLOAD_RESPONSE_BUDGET_MS });
      res.set('Retry-After', '15');
      return res.status(504).json({
        success: false,
        error: 'The analysis service is slow to accept the dump. Please retry in a moment.',
        code: 'WINDBG_UPLOAD_TIMEOUT',
        retryable: true
      });
    }
    const { upstreamJobId } = submitted.result;
    // A resubmission that joined a running submit gets its own uid for it.
    const uid = (submitted.reused && externalSubmissionReuse.reissue(submitted.result.uid, submissionMeta))
      || submitted.result.uid;
    log.info('analyze.accepted', { dumpType, fileSize, upstreamJobId, joined: submitted.reused });

    return res.status(202).json(acceptedExternalJob(uid, 'processing'));

  } catch (error) {
    const processingTime = (Date.now() - startTime) / 1000;
    const { status, body, headers } = analyzeSubmitFailureResponse(error, processingTime);
    (status >= 500 && status !== 503 ? log.error : log.warn)('analyze.fail', {
      message: error.message,
      upstreamStatus: error?.upstreamStatus,
      processingTime
    });

    if (headers) res.set(headers);
    res.status(status).json(body);
  }
});

// Poll status of external API analyze jobs
app.get('/api/analyze/status/:uid', externalAnalyzeStatusIpLimiter, requireApiKey, externalAnalyzeStatusLimiter, async (req, res) => {
  // A poll may generate the report after a cache read and upstream fetch; its
  // AI deadline starts on arrival (issue #305).
  const aiDeadline = createAIDeadline({ budgetMs: AI_REQUEST_DEADLINE_MS });
  const { uid } = req.params;
  // Job state changes between polls. Prevent browsers and intermediary CDNs
  // from pinning the first `processing` response after WinDBG has completed.
  res.set({
    'Cache-Control': 'private, no-store, no-cache, max-age=0, must-revalidate',
    'CDN-Cache-Control': 'no-store',
    'Cloudflare-CDN-Cache-Control': 'no-store',
    Pragma: 'no-cache',
    Expires: '0'
  });
  if (!isExternalJobUid(uid)) {
    return res.status(400).json({ success: false, error: 'Invalid UID parameter' });
  }
  const job = externalJobCodec.parse(uid);
  if (!job) {
    return res.status(404).json({ success: false, error: 'Job not found or expired' });
  }

  let result;
  try {
    result = await externalJobResolver.resolve(job, { deadline: aiDeadline });
  } catch (error) {
    // Transient upstream/cache trouble: keep the polling contract and let the
    // client's next status request retry.
    log.warn('analyze.advance.deferred', { code: error?.code || null, message: error?.message || String(error) });
    result = { status: 'processing' };
  }

  if (result.status === 'processing') {
    res.set({ 'Retry-After': '10' });
    return res.json({ success: true, status: 'processing' });
  }

  if (result.status === 'failed') {
    return res.status(500).json({
      success: false,
      status: 'failed',
      error: result.error,
      code: 'ANALYSIS_FAILED'
    });
  }

  return res.json({
    success: true,
    status: 'completed',
    data: result.report,
    // Related WindowsForum threads (same stop code and/or faulting driver).
    relatedThreads: result.relatedThreads || [],
    analysisMethod: 'windbg',
    processingTime: result.processingTime,
    metadata: {
      fileName: job.fileName,
      fileSize: job.fileSize,
      dumpType: job.dumpType,
      uid,
      originalZip: job.originalZip
    }
  });
});

// Normalize parser/upload/rate-limit store failures before the SPA catch-all
// (server/requestErrors.js). A client error (4xx: malformed multipart, bad
// JSON, too large) is logged as a warning, not request.error (issue #333).
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const { status, code, message, clientError } = classifyRequestError(error, {
    maxFileSizeMb: (MAX_RAW_FILE_SIZE / 1024 / 1024).toFixed(0)
  });

  (clientError ? log.warn : log.error)(clientError ? 'request.rejected' : 'request.error', {
    path: req.path,
    status,
    code,
    message: error.message
  });

  if (req.path.startsWith('/api/')) {
    return res.status(status).json({
      success: false,
      error: message,
      code
    });
  }

  return res.status(status).send(process.env.NODE_ENV === 'production' ? message : error.stack || message);
});

const KNOWN_SPA_ROUTES = new Set([
  '/',
  '/analyzer',
  '/about',
  '/documentation',
  '/donate',
  '/stats',
  '/stats/embed',
  '/privacy'
]);

function getSpaStatus(pathname) {
  const normalized = normalizeRoutePath(pathname);
  return KNOWN_SPA_ROUTES.has(normalized) ? 200 : 404;
}

// An unknown /api path (or a known one with the wrong method) is a client error,
// not a page: answer JSON instead of the app shell (issue #179).
app.use('/api', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'No such API endpoint.' });
});

// Catch-all: serve React app for client-side routing
app.use((req, res) => {
  const pathname = req.path;

  // CRITICAL: Don't handle asset files with the catch-all route
  // Static files should be served by the static middleware
  if (pathname.startsWith('/assets/') ||
      pathname.match(/\.(js|css|woff2|woff|ttf|otf|eot|png|jpg|jpeg|webp|svg|ico|json|xml|txt|webmanifest)$/)) {
    // Return 404 for asset files that weren't found by static middleware
    return res.status(404).send('File not found');
  }

  // Serve React app for all other routes (non-asset routes only)
  // CDN caches 24h (purged on deploy); the browser must always revalidate the
  // document itself — max-age>0 here let browsers pair a cached prerendered
  // page (with its baked build-stamp text) against a newer JS bundle, causing
  // React hydration text mismatches (#418) after every deploy.
  const normalized = normalizeRoutePath(pathname);
  const isHome = normalized === '/';
  res.status(getSpaStatus(pathname));
  res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate, s-maxage=86400');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Link header enables Cloudflare Early Hints (103) for critical assets
  if (earlyHintsLinkHeader) res.setHeader('Link', earlyHintsLinkHeader);

  // The homepage and the static inner routes (/about, /documentation, /donate,
  // /analyzer) are prerendered into #root and hydrated on the client; any other
  // route is served with an empty #root and rendered fully on the client. Each
  // route must get its OWN prerendered markup (or the empty shell) — never another
  // route's — or hydration would mismatch. In development, read from disk to avoid
  // stale caching.
  if (process.env.NODE_ENV !== 'production') {
    try {
      let diskPath;
      if (isHome) {
        diskPath = path.join(__dirname, 'dist', 'index.prerendered.html');
        if (!fs.existsSync(diskPath)) diskPath = path.join(__dirname, 'dist', 'index.html');
      } else {
        // Single-segment route name only (guards the disk read against traversal).
        const seg = normalized.slice(1);
        const routeFile = /^[a-z0-9_-]+$/i.test(seg)
          ? path.join(__dirname, 'dist', 'prerendered', seg + '.html')
          : null;
        diskPath = routeFile && fs.existsSync(routeFile)
          ? routeFile
          : path.join(__dirname, 'dist', 'index.html');
      }
      if (fs.existsSync(diskPath)) {
        res.send(injectSsoFlags(fs.readFileSync(diskPath, 'utf-8')));
        return;
      }
    } catch (e) {
      console.error('Failed to read index html dynamically in development:', e);
    }
  }

  // Production (in-memory): the route's prerendered HTML when present, else the
  // client-rendered shell for dynamic/unknown routes. Documents are
  // pre-compressed at startup (zstd/br/gzip) with weak ETags and RFC 9110
  // If-None-Match validation (server/htmlDocuments.js, issues #264, #448, #467).
  const document = htmlDocuments.resolve(pathname, req.headers['if-none-match'], {
    acceptEncoding: req.headers['accept-encoding'],
    forceEncoding: isFromCloudflare(req) ? 'zstd' : null
  });
  // A missing build has no ETags — setting an undefined header throws
  // ERR_HTTP_INVALID_HEADER_VALUE and would turn the "Build not found" page
  // into a 500.
  if (document.etag) res.setHeader('ETag', document.etag);
  if (document.status === 304) {
    res.setHeader('Vary', 'Accept-Encoding');
    return res.status(304).end();
  }
  if (document.encoding && document.body) {
    res.setHeader('Content-Encoding', document.encoding);
    res.setHeader('Content-Length', String(document.body.length));
    res.setHeader('Vary', 'Accept-Encoding');
    return res.end(document.body);
  }
  res.send(document.html);
});

// In-memory HTML documents, loaded before accepting requests: dist/index.html
// (the client-rendered shell for unknown routes), the prerendered homepage for
// "/" and dist/prerendered/*.html per route, each with a strong ETag so
// browsers revalidate every navigation and an unchanged document answers with
// a ~200-byte 304 (server/htmlDocuments.js).
let htmlDocuments = createHtmlDocuments({ withEtags: false });
// Precomputed Link header for Early Hints / Cloudflare preloading
let earlyHintsLinkHeader = '';

async function startServer() {
  // Refuse to boot when a production deployment would silently disable auth:
  // requireSession short-circuits to an auto-premium identity under
  // NODE_ENV=development, and the Cloudflare-only ingress gate defaults off
  // outside production — so neither escape hatch may survive a prod boot.
  if (process.env.NODE_ENV === 'production' && process.env.WF_DEV_TIER) {
    throw new Error('WF_DEV_TIER is a development-only escape hatch and must not be set in production');
  }

  // Never crash-loop over Redis (2026-09 outage: an exhausted Upstash quota
  // failed this probe on every cold start). Serve from in-memory state instead.
  if (isCacheEnabled() && !(await checkCacheConnection())) {
    disableRedis('startup health check failed');
  }
  if (!isCacheEnabled()) {
    log.warn('redis.off', { reason: getRedisDisabledReason() || 'not configured' });
  }
  // Visible, not fatal: refusing to boot would turn a missing quota store into
  // an outage (2026-09). Without it the AI quota and the upload/archive/AI
  // limiters are per instance (today's behavior) and admit up to MAX_INSTANCES
  // times their limit. WARNING, like redis.off: an expected configuration
  // state, not a fault, so it adds no ERROR entry to every instance start.
  if (!sharedCounters.configured && process.env.NODE_ENV === 'production') {
    log.warn('quota.shared_store_missing', {
      maxInstances: MAX_INSTANCES,
      message: 'QUOTA_REDIS_REST_URL/QUOTA_REDIS_REST_TOKEN not bound; per-key quotas and limits are per instance'
    });
  }
  await initCacheCompression();

  // Cache index.html in memory (~9KB, avoids disk read on every request)
  const indexPath = path.join(__dirname, 'dist', 'index.html');
  if (fs.existsSync(indexPath)) {
    const indexHtml = fs.readFileSync(indexPath, 'utf-8');
    console.log(`Cached index.html in memory (${Buffer.byteLength(indexHtml)} bytes)`);

    // Prerendered homepage (served for "/"); fall back to index.html if absent.
    const prerenderedPath = path.join(__dirname, 'dist', 'index.prerendered.html');
    let homeHtml;
    if (fs.existsSync(prerenderedPath)) {
      homeHtml = fs.readFileSync(prerenderedPath, 'utf-8');
      console.log(`Cached prerendered homepage in memory (${Buffer.byteLength(homeHtml)} bytes)`);
    } else {
      console.warn('dist/index.prerendered.html not found - serving client-rendered homepage for "/"');
    }

    // Per-route prerendered HTML (scripts/prerender.mjs writes dist/prerendered/<route>.html).
    // Served for each exact route so Auto-ads + crawlers see a fully laid-out page; an
    // empty #root shell makes Auto-ads pin viewport-fixed rails over content. Unknown /
    // dynamic routes still fall back to the client-rendered shell (index.html).
    const routeHtml = {};
    const prerenderedDir = path.join(__dirname, 'dist', 'prerendered');
    if (fs.existsSync(prerenderedDir)) {
      for (const file of fs.readdirSync(prerenderedDir)) {
        const route = prerenderedRouteKey(file);
        if (!route) continue;
        routeHtml[route] = fs.readFileSync(path.join(prerenderedDir, file), 'utf-8');
        console.log(`Cached prerendered route ${route} in memory (${Buffer.byteLength(routeHtml[route])} bytes)`);
      }
    }

    // Inject the runtime SSO feature flags into every cached document (the
    // client reads window.__WF_SSO_ENABLED__/__WF_SSO_PREVIEW__) so the feature
    // toggles by env without a rebuild; the strong ETags are computed after the
    // injection so they cover the exact bytes served.
    htmlDocuments = createHtmlDocuments({ indexHtml, homeHtml, routeHtml, transform: injectSsoFlags });

    // CSP inline-script hashes (issue #74) are computed from the exact served
    // bytes — injectSsoFlags above rewrites script contents, so build-time
    // hashes would drift. Union every HTML variant the server can serve.
    const sha256B64 = (content) => crypto.createHash('sha256').update(content).digest('base64');
    const servedHtmlVariants = htmlDocuments.variants();
    const inlineScriptHashes = new Set();
    for (const html of servedHtmlVariants) {
      for (const source of computeInlineScriptSources(html, { sha256: sha256B64 })) {
        inlineScriptHashes.add(source);
      }
    }
    if (inlineScriptHashes.size > 0) {
      securityHeadersMiddleware.updateInlineScriptHashes([...inlineScriptHashes]);
      console.log(`CSP: hashed ${inlineScriptHashes.size} inline script(s) from served HTML (mode: ${CSP_MODE})`);
    } else if (CSP_MODE === 'enforce' && process.env.NODE_ENV === 'production') {
      throw new Error('CSP_MODE=enforce requires dist HTML with inline scripts to hash; refusing to boot with a fallback that would blank the page');
    } else {
      log.warn('csp.inline_hashes.unavailable', { mode: CSP_MODE });
    }

    if (WF_SSO_ENABLED) {
      console.log(`[SSO] Feature ENABLED (preview=${WF_SSO_PREVIEW}, allowedUids=[${WF_SSO_ALLOWED_UIDS.join(',')}])`);
    }

    // Build Link header from built assets for Early Hints (Cloudflare)
    const distAssets = path.join(__dirname, 'dist', 'assets');
    if (fs.existsSync(distAssets)) {
      // Load SRI hashes so preload directives carry the same integrity as the
      // <link>/<script> tags in index.html. If the preload's integrity metadata
      // differs from the actual request (e.g. preload has none, tag has a hash),
      // the browser refuses to reuse the preloaded response ("integrity
      // mismatch") and refetches — producing console warnings and wasting the
      // preload. Matching integrity lets the preload be reused.
      let sriMapping = {};
      try {
        const sriPath = path.join(__dirname, 'dist', 'sri-mapping.json');
        if (fs.existsSync(sriPath)) {
          sriMapping = JSON.parse(fs.readFileSync(sriPath, 'utf-8'));
        }
      } catch (e) {
        console.warn('Failed to read sri-mapping.json for Early Hints integrity:', e.message);
      }

      const files = fs.readdirSync(distAssets);
      const links = [];
      // Preload the main JS entry and CSS — these are render-critical
      const mainJs = files.find(f => f.match(/^index-.*\.js$/));
      const mainCss = files.find(f => f.match(/^index-.*\.css$/));
      // SRI hashes contain +, /, = so the integrity parameter must be quoted.
      const integrityParam = (file) => sriMapping[file] ? `; integrity="${sriMapping[file]}"` : '';
      if (mainCss) links.push(`</assets/${mainCss}>; rel=preload; as=style; crossorigin${integrityParam(mainCss)}`);
      if (mainJs) links.push(`</assets/${mainJs}>; rel=modulepreload; crossorigin${integrityParam(mainJs)}`);
      if (links.length) {
        earlyHintsLinkHeader = links.join(', ');
        console.log(`Early Hints Link header: ${earlyHintsLinkHeader}`);
      }
    }
  } else {
    console.warn('dist/index.html not found - run npm run build first');
    htmlDocuments = createHtmlDocuments({
      indexHtml: '<html><body>Build not found. Run npm run build.</body></html>',
      withEtags: false
    });
  }

  // SIGTERM/SIGINT: stop accepting, let in-flight requests finish within
  // Cloud Run's 10 s grace, then exit (issue #368).
  createShutdownCoordinator({
    close: () => app.close(),
    server: app.fastify.server,
    log
  }).install();

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`h2c enabled: ${ENABLE_H2C ? 'Yes' : 'No'}`);
    console.log(`Selected AI model: ${getPrimaryModel()}`);
    console.log(`Gemini API Key configured: ${process.env.GEMINI_API_KEY ? 'Yes' : 'No'}`);
    console.log(`DeepSeek API Key configured: ${process.env.DEEPSEEK_API_KEY ? 'Yes' : 'No'}`);
    console.log(`Turnstile Secret Key configured: ${TURNSTILE_SECRET_KEY ? 'Yes' : 'No'}`);
    console.log(`WinDBG API Key configured: ${WINDBG_API_KEY ? 'Yes' : 'No'}`);
    console.log(`WinDBG API Base URL: ${WINDBG_API_BASE_URL}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
