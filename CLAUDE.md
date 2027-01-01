# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build & Development Commands

```bash
# Development
npm run dev              # Start backend (8080) + frontend concurrently
npm run dev:backend      # Start Fastify server only
npm run dev:frontend     # Start Vite dev server only

# Build (client bundle + SSR entry + SRI hashes + per-route prerender)
npm run build
npm run build:no-sri     # Vite client build only
npm run prerender        # Re-run per-route prerender from dist-ssr
npm run verify-hydration # SSR/hydration consistency check

# Test (Node built-in runner, tests/*.test.mjs)
npm test                          # Full suite (no DB/Redis/network needed)
node --test tests/statsStore.test.mjs   # Single file
node --test tests/foo.test.mjs -t "name pattern"  # Single test by name

# Typecheck / full gate (same as CI)
npm run typecheck        # tsc --noEmit
npm run check            # test + typecheck + build

# Production
npm start                # NODE_ENV=production node server.js

# CSS optimization
npm run analyze-css      # Analyze unused CSS
npm run optimize-css     # Apply CSS purging
```

## Architecture Overview

### System Design

```
┌─────────────┐     ┌─────────────┐     ┌──────────────┐
│   Browser   │────▶│   Fastify   │────▶│  Gemini API  │
│   (React)   │◀────│   Server    │◀────│  (Google)    │
└─────────────┘     └─────────────┘     └──────────────┘
     Frontend           Backend             AI Service
                          │
                          ▼
                   ┌──────────────┐
                   │ WinDBG Server│
                   │  (Optional)  │
                   └──────────────┘
```

### Backend layering

- **`server.js`** (~4.5K lines) is the route monolith: endpoints are defined
  inline in Express style and run through the **Fastify compatibility layer**
  (`server/fastifyCompat.js`) — `res.set/status/cookie/json/send` emulate
  Express on the raw Node response, with h2c support and compression. The compat
  `res.set` accepts both a headers object and the `(name, value)` pair form.
  `server.js` has no unit tests; testable logic belongs in `server/*.js`
  modules (`statsStore`, `stats`, `quotaPolicy`, `quotaStore`, `sharedCounters`, `sessionToken`,
  `rateLimit`, `archiveExtract`, `peerIp`, `turnstile`, `securityHeaders`,
  `bugcheckKnowledge`, `fastifyCompat`, `concurrency`, `blockedPaths`,
  `crashSignal`, `ssoSession`), which the monolith imports. Per-route concurrency slots are
  held until the handler chain settles (`onRequestSettled` in `fastifyCompat`),
  not released on client disconnect.
- **Shutdown**: SIGTERM/SIGINT run `server/shutdown.js` once: `app.close()`
  stops accepting (requests on open keep-alive sockets get Fastify's 503),
  in-flight requests get up to 8 s (Cloud Run's SIGTERM grace is 10 s), then
  exit; a hard exit fires at 9 s. Work still running then is cut.
- **`services/cache.js`** is the analysis-cache Redis/Upstash boundary. Upstash is
  optional (`redis.cfg`/`REDIS_ENABLED`, plus a breaker that drops it on
  quota/auth errors or repeated failures). The AI quota and the cost-bearing
  limiters (AI, WinDBG upload, archive, API submit, plus their per-session
  twins) count in `server/sharedCounters.js`: a dedicated Upstash database
  (`QUOTA_REDIS_REST_URL`/`TOKEN`, not switched by `redis.cfg`), falling back
  per call to the per-instance stores in `server/quotaStore.js` /
  `server/rateLimit.js`. Provider free-tier budgets are per instance, split by
  `PROVIDER_QUOTA_SHARDS` (defaults to `2`; the quota store does not hold them). The external API (`/api/analyze`) is stateless:
  `server/externalJobs.js` issues signed job ids carrying the upstream WinDBG
  job id, and any instance resolves a status poll by asking WinDBG directly.
- **Dump parsers** (`utils/`): `dumpParser.ts` orchestrates format dispatch and
  imports `minidumpStreams.ts`, `dumpValidator.ts`,
  `kernelDumpModuleParser.ts`. The import direction never reverses —
  `minidumpStreams.ts` cannot import from `dumpParser.ts` (circular); the
  name table `BUG_CHECK_CODES` lives in the leaf `utils/bugCheckCodes.ts`,
  which every parser may import. Every table entry needs a Microsoft source
  (Learn bug check / live dump references or SDK `bugcodes.h`;
  `tests/bugCheckCodes.test.mjs`). Extraction must be
  evidence-based: bug check codes come from structured dump headers
  (PAGEDU64 @0x38, PAGEDUMP BugCheckCode @0x28 + ULONG params @0x2C-0x38) or
  the 0x80000003 BREAKPOINT exception-stream convention — never from
  fixed-offset scans of minidump stream metadata, from unanchored STOP-text
  scans, or from KiBug-anchor heuristics on minidumps (those fabricated STOP
  codes; tests in `tests/dumpParserBugCheck.test.mjs` pin this).

### AI provider chain (server-owned, never client-selected)

`generateAIContent()` in server.js picks per request:

1. `model.cfg` names the primary model (re-read with a 30s cache; currently
   `deepseek-v4-flash`). Gemini models fall back to `gemini-2.5-flash-lite`.
2. DeepSeek requests first try **Experiential Cloud** (`gpt-6-luna`, since
   2026-10-08; `DEFAULT_EXPERIENTIAL_MODEL` — any other `EXPLABS_MODEL`
   disables the leg) when `EXPLABS_API_KEY` is bound, free while the operator's
   incentive/free tier there applies. The Gemini 4 Argon legs that used to run
   first were retired on 2026-10-30 because Argon is no longer free (issue
   #323); a leftover `EXPLABS_ARGON_*` variable is ignored and logged once at
   boot as `env.ignored` (names only). `server/quotaStore.js` reserves estimated input
   and output tokens against this instance's share of the provider's
   daily/hourly free-tier limits, then settles to reported usage. A failed
   call releases its reservation only when the provider never ran it
   (`settleFailedProviderReservation`). Explicit quota/auth responses (402, or
   a 429 saying quota/credit) latch for the current window; other 429s pause
   the leg for `Retry-After` (at most 5 min). Either way the request falls
   through to the existing OpenAI Luna route.
3. The existing **OpenAI free tier** (`gpt-6-luna`; `gpt-5.6-luna` stopped receiving the data-sharing incentive in 2026-09) remains the next leg,
   gated by the org-wide OpenAI Usage API (a per-instance tally when it is
   unavailable); billed-tier responses latch that gate off for the day.
4. Then DeepSeek itself. Fatal DeepSeek failures (out of credits, auth revoked)
   fail over to the **OpenRouter free tier** when `OPENROUTER_API_KEY` is set.
5. One request deadline bounds the whole chain (`server/aiDeadline.js`,
   `AI_REQUEST_DEADLINE_MS`, default 90 s, under Cloudflare's 100 s origin
   timeout): each leg runs for min(its own timeout, the remaining budget) and
   its call is aborted when that runs out, a leg is skipped when less than 5 s
   remains, and running out answers a retryable, refunded 504 `AI_TIMEOUT`.
   The deadline starts when the request arrives (generateContent handler,
   `generateAIReportFromWinDBG`, the `/api/analyze/status` poll) and is passed
   into `generateAIContent`, so the awaits before the chain count against it
   (issue #305). The legs before DeepSeek (Experiential Luna, OpenAI free) are
   non-final: they never use the last 30 s of the budget (a third of a shorter
   one), which stays reserved for the final leg, so a stalled early leg falls
   through instead of failing the request (issue #272).
6. All adapters (`services/aiProvider.js`) share the same retry contract:
   transient statuses and transport errors are retried with backoff, the
   network-error latch is cleared on every successful fetch, and responses
   normalize to the Gemini-shaped result (`normalizeAIResponse`).

### Frontend / SSR serving

`npm run build` produces the client bundle, an SSR bundle (`dist-ssr`), and
prerendered HTML per route (`dist/index.prerendered.html`,
`dist/prerendered/<route>.html`). In production the catch-all serves each
route its own prerendered markup from memory with strong ETags (304s on
If-None-Match); in development it reads from disk. Each route must get its own
prerendered markup — never another route's — or hydration mismatches.
The prerender moves each route's title/description/canonical/social tags out of
`#root` into the document head, marked `data-prerendered`; `<SEO>` drops them
(`utils/prerenderedHead.ts`) once React has added its own set. Both steps are
needed for one canonical per page; the build fails on a duplicate.

### Analyzer live view

While a run is active `pages/Analyzer.tsx` hides the uploader and wraps the page in `.analyzer-live` (viewport height minus header, minus the sticky ad bar when it is filled), so the ad row and `components/AnalysisProgress.tsx` (a container-query card: grid, face and steps resize to the space left) fit one screen. The leaderboard is placed manually (`DisplayAdSafe fixed`: 320x100, 468x60 or 728x90 by width, no `data-ad-format`), so whatever fills it cannot resize the page, and the card keeps at least 24rem. The ad row and the results list stay mounted so no ad is re-requested. A run that produced a report holds the finished card for 2.8 s (long enough for his reaction), then a summary strip (stop code, likely cause from `getReportFacts`) sits above the results until "Analyze another file". The animation moves only transform, translate, scale and opacity inside the card. The mascot is an original gremlin (not OpenAI's Codex BSOD pet, whose artwork belongs to OpenAI) with a range of expressions (`FACES` in `utils/mascotActs.ts`: pupils that do the looking, brows, mouths, cheeks; the idle face is a gentle smile). During a scan he does an **act** (`ACTS`: props behind and in front of him, plus a face of its own, styled by the `.a-*` rules in `styles.css`): each stage has a pool (`utils/mascotPicks.ts`), one act is picked when the stage first shows and never repeats the previous scan's, and a stage running twice as long as usual brings the nap. When the report lands the act gives way to a reaction chosen from how it came out (`utils/mascotReaction.ts`: forced crash or no clear culprit is "not sure", a third-party `.sys` is "found the driver", memory and hardware stop codes, a large kernel dump with a culprit, a recovered live dump is "all good"). The act markup is static strings authored in the repo and rendered by `components/Mascot.tsx`; props outside his own box carry class `far` and are hidden in the narrow layout, which also crops the box to him. The BSOD AI chat uses the same faces for its states (happy, talk, think, rest, shrug). A thought bubble (what the act says), a typing log (each line types once per stage) and stage particles sit around him. Loops stay slow (1.2 s and up) and ease back and forth rather than snapping. **Never hide things in the card with `display: none` inside an `@container` rule**: Chrome then cancels and restarts every animation inside, which made the log and the bubble retype and pop in about once a second; use `visibility` (`tests/mascotActs.test.mjs` pins it). Loops stay slow (1.2 s and up) and ease back and forth rather than snapping.

### BSOD AI chat

After a scan the summary strip can show a wand button ("Ask BSOD AI") that opens `components/BsodAiChat.tsx`: questions about the visitor's own crash, answered by gpt-6-luna. It is dormant unless `BSOD_AI_CHAT_ENABLED` is set (`server/envConfig.js`; a typo keeps it off), and the wand only appears when `GET /api/bsod-ai/status` says it is on. `server/bsodAiRoute.js` holds the routes and takes everything it touches through `deps` (tests: `tests/bsodAiRoute.test.mjs`); the pure rules are in `server/bsodAi.js` (`tests/bsodAi.test.mjs`); `generateFreeChat` in `server.js` is the AI call.

- **Turnstile**: `POST /api/bsod-ai/pass` verifies a token for the action `bsod-ai` (hostname checked, token single-use through the same replay guard as session creation) and sets `bsod_ai_pass`: a signed pass (own HKDF purpose `bsod-ai-pass-v1`) bound to the session id, 15 min, HttpOnly, SameSite=Strict, path `/api/bsod-ai`. `ask` without a valid pass answers 403 `AI_PASS_REQUIRED` and the panel shows the widget again.
- **Abuse protection** (all before any model call, in order): same-origin check (Sec-Fetch-Site / Origin), lockout check, pass, strict body validation (question 2-500 chars after NFKC and invisible-character stripping, at most 6 history turns of 600 chars, report fields capped, 16 kB body), input screening (prompt-injection patterns, off-topic patterns, on-topic signal; refusals are in the persona's voice and cost nothing), one question in flight per session. Injection counts 2 strikes (patterns are anchored on attack shapes, with look-alike letters folded and a spacing-insensitive pass; history and report text from the browser get the same screen and a hit is replaced by `[removed]`); an off-topic request is refused and costs nothing, never a strike. 4 strikes in 10 min lock a session for 30 min, an address needs 12 (it can be an office or a carrier), per instance. The screen is a cheap filter, not a boundary: the boundary is the model's `onTopic` flag, the output scrub and the quotas. Limiters: per-IP and per-session, shared store (`BSOD_AI_*_RATE_LIMIT_MAX`), a global concurrency cap, per-tier hourly quota on the session and on the address (3x a session's, or the forum user), reserved before the evidence fetch, and a global daily ceiling (`BSOD_AI_GLOBAL_DAILY_LIMIT`). Refunds: provider outage and "no free capacity" are refunded (the latter uncapped), an unusable model answer under a tight cap, a reply that leaks the rules is charged and struck. Switched off, the pass and ask routes answer 503 with no limiter in front.
- **Prompt and output safety**: the case file (the owned job's WinDBG evidence re-read from the signed file handle, plus the report the visitor sees) and the chat history are redacted (`redactPublicReportText`), capped, defanged and fenced between random-id markers as data. The model answers in JSON; the answer is scrubbed (no links, bare domains, emails, phone numbers, HTML, images, headings, code fences or any markdown beyond `**bold**`, `` `code` `` and `- ` bullets, which `components/ChatMarkdown.tsx` turns into React elements, never HTML, and drops an unmatched marker while an answer streams; markers are looked through when checking for links and destructive commands; sentences with destructive or download-and-run commands are dropped; leaks of the system prompt are invalid) before the browser renders it.
- **Streaming**: the browser sends `stream: true` and gets server-sent events (`delta`, `done`, `error`) instead of one JSON body. The provider adapters read the upstream SSE themselves (`readChatCompletionStream` in `services/aiProvider.js`, so retries and error mapping stay shared); the model replies in text (`TOPIC: yes|no`, the answer, `EVIDENCE: a | b`) and `createAnswerStream` (`server/bsodAi.js`) releases it a sentence at a time, each sentence scrubbed first, so unsafe text is never sent. Everything before the first sentence is plain JSON (pass, screening, quota, off-topic refusal, an unusable reply, provider failure, all refunded as before); after text went out a failure is an `error` event, is not refunded and never falls through to another provider. `TOPIC: no` aborts the upstream call after a few tokens; a closed connection aborts it too. The non-streaming JSON path is unchanged. The browser shows the growing text `aria-hidden` and swaps in the finished message, so a screen reader announces it once.
- **Cost**: free providers only. Experiential first, then the OpenAI free-incentive route; with neither, the chat rests (503 `BSOD_AI_RESTING`, the question is refunded) and never falls through to DeepSeek or OpenRouter. The chat yields to scans: it is admitted only while total usage is under `BSOD_AI_CHAT_BUDGET_FRACTION` (default 0.4) of the budget on BOTH legs (`reserveExperientialQuota` and `createOpenAIFreeBudget.tryReserve` take a fraction). Chat turns are not stored; logs hold a hash of the question.

### Key Files

- **`server.js`** - Fastify backend with security middleware, session management, rate limiting, Gemini API proxy, and WinDBG proxy
- **`services/geminiProxy.ts`** - Client-side service that routes API calls through backend with session cookies; also builds the analysis prompt (context-scoped redaction) and scrubs the AI report
- **`services/windbgService.ts`** - Client-side WinDBG integration (upload, poll, download via backend proxy)
- **`utils/sessionManager.ts`** - Client-side session initialization and error handling
- **`serverConfig.js`** - Security configuration constants

### Data Flow

1. User uploads dump files or `.zip`, `.7z`, `.rar` archives
2. Files categorized as 'minidump' (<5MB) or 'kernel' (≥5MB)
3. **Primary path (WinDBG):** If `WINDBG_API_KEY` is configured:
   - Client uploads file to backend → backend proxies to WinDBG server
   - Backend polls WinDBG status until complete
   - Backend downloads analysis and returns to client
   - AI interprets WinDBG output for user-friendly report
4. **Fallback path:** If WinDBG unavailable or fails:
   - Minidumps use full local parsing, ASCII/UTF-16LE strings, hex evidence, and direct Gemini analysis
   - Large dumps avoid full browser-side parsing and use bounded head/tail sampling for a lightweight AI report
   - Client sends request with session cookies
   - Backend validates session, rate limits, and prompt content
   - Backend proxies to Gemini API with server-side API key
5. AI analysis returned to client

## Testing notes

- Tests use the Node built-in runner (`node:test`) against `tests/*.test.mjs`;
  nothing touches real Redis/Upstash or the network. `npm run check` is what
  CI runs on every push/PR.
- TS sources are loaded in tests via rolldown (a vite dependency):
  single-file `transform('x.ts', source)` for leaf modules
  (`tests/bugCheckCodes.test.mjs`), or full bundling with a plugin resolving
  `.js` specifiers back to `.ts` for modules with imports
  (`tests/dumpParserBugCheck.test.mjs`).
- Each fake Redis client (e.g. in `tests/cacheIntegration.test.mjs`)
  implements only the operations the code under test uses — add any new
  command to the fake too. In `cacheIntegration` a call to a missing one fails
  the test; in an unguarded fake it silently looks like a cache miss.
- `tests/cacheZstdDictionary.test.mjs` and `tests/upstashBinary.test.mjs`
  exercise the RESP2/binary envelope logic directly; the old Lua lease/job
  scripts are gone with the stateless refactor, so there is nothing to run
  under `lua`/`luac` anymore.

## Security Architecture (6 Layers)

1. **Content Security Policy** - Script validation, no unsafe-eval
2. **Subresource Integrity** - SHA-384 hashes for all assets via `scripts/generate-sri.js`: `integrity` attributes on the tags in the HTML, and an inline import map (`integrity` field) for lazily imported JS chunks. A missing file or hash fails the build
3. **Prompt Validation** - BSOD keyword requirements, abuse pattern blocking
4. **Session Management** - Stateless HMAC-SHA256 signed session cookie (`server/sessionToken.js`), HttpOnly/Secure/SameSite
5. **Rate Limiting** - 50 requests/hour, 100K tokens/hour per session
6. **Cloudflare Turnstile** - Bot protection on session creation

## Environment Variables

Parsing is strict and shared (`server/envConfig.js`): numbers are digits only
(underscores allowed, `1_500_000`), switches accept `1/true/yes/on` and
`0/false/no/off` in any case, and a malformed value logs `env.invalid` naming
the variable and keeps the default. An unrecognised switch value keeps the
safe side: the ingress gate stays on in production, and `STATS_ENABLED`,
`STATS_INSIGHT_ENABLED`, `FORUM_RELATED_ENABLED`, `CORPUS_ENABLED` and
`CORPUS_PRIORS_ENABLED` turn off. `TRUST_PROXY_HOPS`
must be an integer >= 1.

| Variable | Purpose | Required |
|----------|---------|----------|
| `GEMINI_API_KEY` | Gemini AI API access | Yes |
| `TURNSTILE_SECRET_KEY` | Cloudflare verification | Production |
| `SESSION_SECRET` | Signs session cookies and WinDBG file handles (HKDF key per purpose) | Production |
| `SESSION_SECRET_PREVIOUS` | Old secret still accepted for verification during rotation (never signs) | No |
| `WINDBG_API_KEY` | WinDBG server API access | No (browser path falls back to AI/local evidence) |
| `WINDBG_UPLOAD_RESPONSE_BUDGET_MS` | How long `/api/windbg/upload` waits for the WinDbg-API submit before answering a retryable JSON 504 `WINDBG_UPLOAD_TIMEOUT` (clamped to 95 s, under Cloudflare's 100 s); the submit runs on to `WINDBG_UPLOAD_TIMEOUT_MS` (240 s) and a same-instance retry adopts its job (`server/windbgUploadSubmit.js`). The submit to WinDbg-API also crosses Cloudflare's 100 s origin timeout, so in practice it gets a `524` at ~100 s, treated as unconfirmed (no adopt, 10 min hold; issue #342) | Defaults `90000` |
| `UPSTASH_REDIS_REST_URL` | Upstash Redis REST endpoint for the optional analysis cache | No (cache off without it) |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token | Production |
| `CACHE_ZSTD_DICTIONARY_PATH` | Binary cache dictionary path (`/secrets/redis-zstd/dictionary` in Cloud Run) | Production |
| `CACHE_ZSTD_WRITES_ENABLED` | Enables dictionary-zstd writes for `analysis:*` only | No; defaults to `false` for staged rollout |
| `REDIS_ENABLED` | Overrides the committed `redis.cfg` switch without a build | No |
| `MAX_INSTANCES` | Cloud Run `--max-instances`; `cloudbuild.yaml` (`_MAX_INSTANCES`) and `deploy-with-secret.sh` pass the value they deploy with (the GitHub trigger's inline build does not) | Defaults `10` |
| `AI_REQUEST_DEADLINE_MS` | Budget for one request's whole AI provider chain; every leg's timeout is capped by what remains, and running out answers a refunded 504 (`server/aiDeadline.js`) | Defaults `90000` |
| `PROVIDER_QUOTA_SHARDS` | Per-instance share divisor for AI free-tier budgets. Set it to `MAX_INSTANCES` for a hard bound (instances together never overshoot, at 1/10 of the free tier per instance); the provider's own quota errors latch the route either way | Defaults `2` |
| `QUOTA_REDIS_REST_URL` / `QUOTA_REDIS_REST_TOKEN` | Dedicated Upstash database for the cross-instance AI quota and cost-bearing rate limits (`server/sharedCounters.js`); bound from secrets `quota-redis-rest-url` / `quota-redis-rest-token` when both have an enabled version | No (per-instance counters without it; production logs `quota.shared_store_missing`) |
| `WINDBG_UPLOAD_SESSION_RATE_LIMIT_MAX` / `ARCHIVE_SESSION_RATE_LIMIT_MAX` | Per-session hourly WinDBG upload / archive extraction caps, next to the per-IP ones | Defaults `50` / `30` |
| `CLOUDFLARE_ONLY_INGRESS` | Reject non-Cloudflare-edge requests with 403 | Defaults `true` in production, `false` otherwise |
| `TRUST_PROXY_HOPS` | Fastify trust-proxy hops (Cloud Run + Cloudflare = 2) | Defaults `2` |
| `BSOD_AI_CHAT_ENABLED` | Turns the BSOD AI chat on (default off; a typo keeps it off) | No |
| `BSOD_AI_ANON_LIMIT` / `BSOD_AI_FORUM_LIMIT` / `BSOD_AI_PREMIUM_LIMIT` | Questions per hour by tier | Defaults `8` / `20` / `40` |
| `BSOD_AI_GLOBAL_DAILY_LIMIT` | Chat questions per day across all visitors (shared store) | Defaults `3000` |
| `BSOD_AI_CHAT_BUDGET_FRACTION` | Share of each free-provider budget the chat may use, scans included | Defaults `0.4` |
| `BSOD_AI_ASK_RATE_LIMIT_MAX` / `BSOD_AI_ASK_SESSION_RATE_LIMIT_MAX` / `BSOD_AI_PASS_RATE_LIMIT_MAX` / `BSOD_AI_PASS_SESSION_RATE_LIMIT_MAX` / `BSOD_AI_MAX_CONCURRENT` | Per-IP (15 min) and per-session (hour) ask limits, pass limits, in-flight cap | Defaults `40` / `40` / `20` / `10` / `4` |
| `STATS_ENABLED` | Crash-statistics recording + `/api/stats` (set `false` to disable) | Defaults on |
| `STATS_SNAPSHOT_TTL_SECONDS` | In-process memo of the `/api/stats` snapshot (built from the Cloud Storage files) | Defaults `1800` |
| `STATS_BUCKET` | Cloud Storage bucket holding the JSON the BigQuery scheduled queries publish (live stats, baseline, corpus insights, AI priors) | Default `project-bigfoot-bsod-stats` |
| `CORPUS_ENABLED` | Stream every completed WinDBG job's full result into BigQuery `bsod_corpus.windbg_analyses` and acknowledge it to WinDbg-API (set `false` to disable) | Defaults on (needs `WINDBG_API_KEY`) |
| `CORPUS_BIGQUERY_DATASET` / `CORPUS_BIGQUERY_TABLE` | Corpus location | Default `bsod_corpus` / `windbg_analyses` |
| `STATS_DAILY_WINDOW_DAYS` | Rolling daily-volume window for crash statistics | Defaults `90` |
| `STATS_INSIGHT_ENABLED` | AI narrative on `/stats` via OpenRouter free model (`OPENROUTER_API_KEY`) | Defaults on; degrades without key |
| `OPENROUTER_API_KEY` | OpenRouter access (AI failover + stats narrative) | Optional secret `openrouter-api-key` |
| `FORUM_RELATED_ENABLED` | Related WindowsForum threads on reports and in `/api/analyze` results (set `false` to disable) | Defaults on |
| `FORUM_MCP_URL` | WindowsForum MCP server whose `search` tool finds related threads (public, no auth) | Defaults `https://mcp.windowsforum.com/` |
| `FORUM_RELATED_TIMEOUT_MS` / `FORUM_RELATED_RATE_LIMIT_MAX` | Forum search timeout / per-IP `/api/forum/related` budget per 15 min | Defaults `3000` / `120` |
| `WF_CRASH_SIGNAL_URL` / `WF_CRASH_SIGNAL_KEY` | WindowsForum crash-signal ingest base URL (`/crash-signal` is appended; `https://search.windowsforum.com/api/ideaengine`) and its `X-API-Key` | No (recording off unless both are set). `cloudbuild.yaml` / `deploy-with-secret.sh` set the URL and bind the key from secret `wf-crash-signal-key` when it has an enabled version |
| `WF_CRASH_SIGNAL_TIMEOUT_MS` | Crash-signal POST timeout | Defaults `5000` |

For local development, set in `.env.local` or export directly. To run with
`NODE_ENV=production` locally, set `CLOUDFLARE_ONLY_INGRESS=false` (requests
otherwise 403 at the ingress check) and a `SESSION_SECRET`. Redis is optional;
`/api/stats` needs the Cloud Run metadata server (Cloud Storage) and answers 503
locally.

## Deployment

Pushes to `main` automatically deploy to Cloud Run (GitHub Actions CI runs
`npm run check`; a Cloud Build trigger builds and deploys the new revision).
Secrets managed via Google Secret Manager. Use `deploy-with-secret.sh`;
`deploy.sh` is only a compatibility wrapper. Static-only deployment is
unsupported because uploads, archive extraction, WinDBG proxying, AI proxying,
sessions, and rate limits require the Node/Fastify backend.

```bash
# Verify the automatic deploy after pushing to main
gh run list --limit 1                                   # CI status for the commit
gcloud builds list --limit 1                            # build source shows the commit SHA
gcloud run revisions list --service=bsod-analyzer --region=us-east1 --limit=2
curl -s https://bsod.windowsforum.com/health            # expect {"status":"ok","redis":true,...}

# Benchmark/train while the existing analysis cache is still uncompressed
node scripts/cache-zstd-dictionary.mjs
node scripts/cache-zstd-dictionary.mjs --upload --project="$PROJECT_ID"

# Deploy dictionary-aware readers, then explicitly enable writers after checks
CACHE_ZSTD_DICTIONARY_VERSION=NUMERIC_VERSION \
  CACHE_ZSTD_WRITES_ENABLED=false ./deploy-with-secret.sh
CACHE_ZSTD_DICTIONARY_VERSION=NUMERIC_VERSION \
  CACHE_ZSTD_WRITES_ENABLED=true ./deploy-with-secret.sh

# Update secrets (pass the account the Cloud Build trigger runs as; the
# default Compute Engine SA is never granted)
CLOUDBUILD_SERVICE_ACCOUNT=<trigger-sa-email> ./setup-all-secrets.sh
```

### Maintenance mode

`MAINTENANCE_MODE=true` on the Cloud Run service serves a static 503 +
Retry-After page for every route except `/health` (stays `ok` for probes) via
the gate in `server/maintenance.js` (wired in `server.js` right after the
ingress gate). Flip it without a rebuild or redeploy in either direction:

```bash
# Take the site down
gcloud run services update bsod-analyzer --region=us-east1 \
  --update-env-vars MAINTENANCE_MODE=true

# Bring it back
gcloud run services update bsod-analyzer --region=us-east1 \
  --update-env-vars MAINTENANCE_MODE=false
```

Purge Cloudflare after flipping (`scripts/purge-cloudflare-cache.sh`, token
from Secret Manager) so edge-cached pages don't outlive the change. The flag
lives on the service spec, so subsequent `deploy-with-secret.sh` runs preserve
it; remove it with `--remove-env-vars MAINTENANCE_MODE` to uninstall.

## Key Patterns

### Adding New API Endpoints

1. Add route in `server.js`
2. Apply `requireSession` middleware for protected routes
3. Update client in `services/geminiProxy.ts`

### Modifying Security

- **CSP**: `server/securityHeaders.js`. Inline-script hashes are computed from the served HTML at boot (after the SSO-flag rewrite), so inline scripts need no manual step; inline event handlers (`onload=` etc.) are never allowed. `CSP_MODE` is `report-only` (legacy `'unsafe-inline'` policy enforces, hash policy with exact script hosts ships as Report-Only) or `enforce`. The live value is a Cloud Run env var: the main-branch trigger only swaps the image (`gcloud run services update --image`) and never reads `cloudbuild.yaml`, so `_CSP_MODE` there and `CSP_MODE` in `deploy-with-secret.sh` apply only to those two manual deploy paths. Flip the live service with `gcloud run services update bsod-analyzer --region us-east1 --update-env-vars CSP_MODE=enforce` (or `report-only` to roll back) and purge the Cloudflare cache for the host. Violations of the hash policy are POSTed to `/api/csp-report` and logged as `csp.violation` events (`server/cspReport.js`)
- **SRI hashes**: Auto-generated during `npm run build`
- **Rate limits**: Update in `serverConfig.js` and `server.js` constants
- **Runtime state**: Correctness must never depend on Upstash (2026-09 outage: the free-tier quota ran out and Redis-required startup took the site down). Anything a follow-up request must trust travels with the client, signed: the session cookie, and the WinDBG file handle (`data.handle` from upload, carrying file ownership + the upstream job id; the client sends it back as `h`/`handles`/`fileHandle`). Cloud Run session affinity is best effort and does not keep a client on one instance (a client can drop the affinity cookie, and requests beyond `--concurrency 2` spill over), so per-instance counters admit up to `MAX_INSTANCES` times their limit (issue #134). The AI quota and the cost-bearing limiters therefore count in the dedicated quota store (`server/sharedCounters.js`) when it is bound and fall back to per-instance counters when it is not, or while it fails (never failing the request); the cheap limiters, Turnstile replay and SSO nonces stay per-instance memory (Cloudflare siteverify rejects redeemed Turnstile tokens across instances). Provider free-tier budgets stay per instance, split by `PROVIDER_QUOTA_SHARDS` (default `2`) until they count in the shared store. The analysis-cache Upstash database is permanently off (deleted 2026-09-26; `redis.cfg` = `disabled` and no `UPSTASH_REDIS_REST_*` secrets are bound, so the cache stays off even if the switch is flipped). It held only the optional analysis cache (`analysis:*` + `cachemeta:zstd:dictionary:*`); every read fails open, a breaker drops it on quota/auth errors or repeated failures and re-probes later, and its on/off switch is `redis.cfg` (`REDIS_ENABLED` overrides). Crash statistics are logged `stats.analysis` events aggregated in BigQuery (`server/statsBigQuery.js`), not Redis
- **Data-use terms**: the analyzer requires the visitor to keep "I agree to the Terms of Use and Privacy Policy" checked (`components/DataUseAgreement.tsx`, default checked; unchecked disables adding/analyzing files). Browser requests that submit dump data (`/api/windbg/upload`, `/api/gemini/generateContent`, `/api/extract-archive`) must send `X-Data-Use-Terms: <version>` (`shared/dataUseTerms.js`) or get 428 `DATA_USE_TERMS_REQUIRED` (`server/dataUseTerms.js`); corpus and AI-report rows record `data_use_terms`. `/privacy` (`pages/Privacy.tsx`) is the user-facing notice: keep it factual when data handling changes, and bump `DATA_USE_TERMS_VERSION` when the terms change
- **Stats & insights pipeline (free-tier)**: Cloud Run never queries BigQuery. Two BigQuery scheduled queries (us-east1, service account `bsod-stats-scheduler`) do all the work and `EXPORT DATA` JSON to `gs://project-bigfoot-bsod-stats`: `bsod-live-stats-hourly` runs `bigquery/live_stats.sql` (generated from `eventsQuery` by `scripts/build-live-stats-sql.mjs`; regenerate and update the schedule when that SQL changes), and `bsod-crash-insights-daily` runs `bigquery/crash_insights.sql` (incremental `MERGE` into `bsod_corpus.job_facts` from the last two days of partitions, ~200 MB billed per run, then `corpus_insights`, `crash_priors`, baseline). Routines live in `bigquery/routines.sql`; `bigquery/job_facts_full.sql` is the one-off full rebuild. `server/gcsJson.js` reads the files with a generation check at most every 10 minutes; `server/statsGcsSource.js` feeds `/api/stats` (plus `insights` for the /stats corpus charts)
- **Stats history**: live stats start at the BigQuery cutover (2026-09-26T03:39Z). Earlier history is one row in `bsod_stats.baseline`, folded into every snapshot (newest row wins): `scripts/export-stats-baseline.mjs` exports the old Upstash `stats:*` counters exactly (needs Upstash readable); `scripts/windbg-extract-jobs.py --before 2026-09-26T03:39` (run on ST-WDBGAPI-01) + `scripts/import-windbg-history.mjs` rebuilds WinDBG-only history from the WinDBG job DB. Load either with `bq insert <project>:bsod_stats.baseline <file>`
- **WinDBG corpus** (training data for the BSOD AI): `server/windbgCorpus.js` streams each completed WinDBG job, complete and unredacted, into the private dataset `bsod_corpus.windbg_analyses` (schema `bigquery/windbg_analyses.schema.json`; insertAll takes the JSON `result` column as a string, load jobs as an object). Only after BigQuery accepts the row is the job acknowledged via WinDbg-API `POST /api/v1/jobs/archived`; WinDbg-API prunes raw output of acknowledged jobs after 30 days, so a failed insert just leaves the job on the WinDBG server. Rows can repeat (retries, backfill overlap) — query `bsod_corpus.windbg_analyses_latest`. Every freshly generated AI report (web analyzer and external API) goes to `bsod_corpus.ai_reports` (schema `bigquery/ai_reports.schema.json`: exact prompt, raw response, parsed + final report, provider/model, token usage), joinable to the WinDBG row by `job_id` / `file_hash`; cache hits are not re-recorded. Only server-built prompts carry `job_id` / `file_hash` and `prompt_verified = true` (API and regenerated rows, and web WinDBG prompts that generateContent rebuilt from the owned job's evidence with `buildServerWinDbgPrompt`); other web rows are recorded unlinked, and `ai_facts_since` reads verified rows only (issue #147). AI rows record the requested `model`, the provider-reported `model_version`, `service_tier` (e.g. `incentivized-tier` vs billed `default`) and the serving `route`. Historical jobs' AI reports (never stored originally) are regenerated by `scripts/regenerate-ai-reports.mjs` (`origin='regenerated'`, gpt-6-luna: OpenAI incentive first within a daily budget, then Experiential) using the site's own prompt builder, adapters and validator (`server/analysisReport.js`). History: `scripts/windbg-corpus-export.py` (on ST-WDBGAPI-01, Python 3.14+ once results are zstd-compressed) + `bq load`, then acknowledge the loaded ids
- **Related forum discussions**: `server/forumRelated.js` calls the forum's public MCP server (`tools/call search`, stateless JSON-RPC answered in SSE) with only the stop code, its name and the faulting module, never dump text; generic kernel images (`ntoskrnl.exe`, `hal.dll`, pseudo modules) are dropped as keys. Results are ranked locally (hits must mention the code or driver; posts dedupe into their thread; board 307 first), cached per instance (12 h, 30 min when empty, stale on error, breaker after 3 failures) and fail open. The browser reads them from session-gated `GET /api/forum/related` (`components/RelatedDiscussions.tsx`, which also hosts "Ask the community": copy the forum-safe summary, open a new thread on the BSOD board); `/api/analyze` status adds `relatedThreads` so the forum's attachment worker can link them. Forum links live in `shared/forumLinks.js` (the BSOD board is node 307); `/privacy` documents what is sent
- **Crash signal**: `server/crashSignal.js` POSTs one row per WinDBG analysis (file hash, stop code + name, AI culprit, Windows version, AI summary) to WindowsForum's `wf_crash_signal` table via fastapi-app `POST /api/ideaengine/crash-signal` (`INSERT IGNORE` on a unique `file_hash`: first row per dump wins). The API path records its final report in `generateAIReportFromWinDBG`; browser analyses are recorded from `/api/gemini/generateContent` (WinDBG prompts the server rebuilt from the owned job's evidence only), where the WinDBG fields are re-read from the owned upstream job and merged like the browser does (never taken from the client-built prompt, which must contain the upstream structured signal). Fire-and-forget, a no-op unless `WF_CRASH_SIGNAL_URL` + `WF_CRASH_SIGNAL_KEY` are set; `/privacy` documents what is sent
- **Forced crashes (0x1C8 power-button hold, 0xE2 keyboard/debugger, 0xDEADDEAD, live-dump forms 0x11C8/0x21C8)**: the dump records the user's action, not the hang or crash that came first, so the root cause is not in it. `FORCED_CRASH_GUIDANCE` in `shared/promptTemplates.js` (inside both analysis prefixes) tells the AI to say so, report the culprit as `Unknown (not captured in this dump)`, treat any stalled-system finding as an unconfirmed lead, and recommend how to find the real cause; the BSOD AI rules (`server/bsodAi.js`), the stats meaning (`server/bugcheckKnowledge.js`) and the local parameter decoding (`utils/forcedCrash.ts`) say the same. The report shows it too: `getReportFacts` adds a `forcedCrash` note (0x1C8, 0xE2, 0xDEADDEAD; not the live-dump forms, where the system kept running), shown as a callout on the report card and carried into the forum and markdown exports. Sources are Microsoft Learn's 0x1C8, 0xE2 and "Forcing a System Crash" pages (`tests/forcedCrash.test.mjs`, `tests/reportFacts.test.mjs`)
- **Cache compression**: Compress only `analysis:*` values. Keep raw binary transport, legacy JSON reads, and the seven-day TTL intact
- **Dictionary secrets**: Pin a numeric `redis-zstd-dictionary` version at `/secrets/redis-zstd/dictionary`; never use `latest`, commit the binary, or log its contents
- **Redis flushes**: Never automate a whole-database flush. It is user-owned; it only costs cache misses now, but also drops the pre-cutover `stats:*` counters that `scripts/export-stats-baseline.mjs` exports

### Session Errors

When users see session errors:
1. Check `handleSessionError()` in `utils/sessionManager.ts` handles the error code
2. Check cookie attributes are consistent across endpoints
