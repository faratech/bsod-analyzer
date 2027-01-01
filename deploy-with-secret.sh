#!/bin/bash

# BSOD Analyzer - Cloud Run Deployment with Secret Manager

set -e

# Configuration
PROJECT_ID=${PROJECT_ID:-"project-bigfoot"}
REGION=${REGION:-"us-east1"}
SERVICE_NAME=${SERVICE_NAME:-"bsod-analyzer"}
RUNTIME_SERVICE_ACCOUNT=${RUNTIME_SERVICE_ACCOUNT:-"bsod-analyzer-runtime@${PROJECT_ID}.iam.gserviceaccount.com"}
CACHE_ZSTD_DICTIONARY_SECRET="redis-zstd-dictionary"
CACHE_ZSTD_DICTIONARY_PATH="/secrets/redis-zstd/dictionary"
CACHE_ZSTD_DICTIONARY_VERSION=${CACHE_ZSTD_DICTIONARY_VERSION:-"1"}
CACHE_ZSTD_WRITES_ENABLED=${CACHE_ZSTD_WRITES_ENABLED:-"true"}
# WindowsForum crash-signal ingest base (fastapi-app /api/ideaengine). Recording
# stays off unless the wf-crash-signal-key secret is bound too; export it empty
# to deploy with recording off.
WF_CRASH_SIGNAL_URL=${WF_CRASH_SIGNAL_URL-"https://search.windowsforum.com/api/ideaengine"}
# Cloud Run --max-instances, also passed to the app as MAX_INSTANCES so its
# per-instance budgets are sized for every instance that can run at once.
MAX_INSTANCES=${MAX_INSTANCES:-"10"}
# Content-Security-Policy rollout mode (server/securityHeaders.js); keep in step
# with _CSP_MODE in cloudbuild.yaml.
CSP_MODE=${CSP_MODE:-"report-only"}

echo "🚀 Deploying BSOD Analyzer to Google Cloud Run"
echo "Project: ${PROJECT_ID}"
echo "Region: ${REGION}"
echo "Service: ${SERVICE_NAME}"

if [[ ! "${CACHE_ZSTD_DICTIONARY_VERSION}" =~ ^[1-9][0-9]*$ ]]; then
  echo "CACHE_ZSTD_DICTIONARY_VERSION must be a pinned numeric Secret Manager version (for example, 1)."
  exit 1
fi

if [[ "${CACHE_ZSTD_WRITES_ENABLED}" != "true" && "${CACHE_ZSTD_WRITES_ENABLED}" != "false" ]]; then
  echo "CACHE_ZSTD_WRITES_ENABLED must be exactly 'true' or 'false'."
  exit 1
fi

if [[ "${CSP_MODE}" != "report-only" && "${CSP_MODE}" != "enforce" ]]; then
  echo "CSP_MODE must be exactly 'report-only' or 'enforce'."
  exit 1
fi

CACHE_ZSTD_DICTIONARY_STATE=$(gcloud secrets versions describe "${CACHE_ZSTD_DICTIONARY_VERSION}" \
  --secret "${CACHE_ZSTD_DICTIONARY_SECRET}" \
  --project="${PROJECT_ID}" \
  --format='value(state)' 2>/dev/null || true)
if [[ "${CACHE_ZSTD_DICTIONARY_STATE}" != "ENABLED" ]]; then
  echo "Secret ${CACHE_ZSTD_DICTIONARY_SECRET} version ${CACHE_ZSTD_DICTIONARY_VERSION} is not enabled or accessible."
  echo "Train and upload the dictionary before deploying; never use the mutable 'latest' alias."
  exit 1
fi

echo "Cache dictionary: ${CACHE_ZSTD_DICTIONARY_SECRET}:${CACHE_ZSTD_DICTIONARY_VERSION}"
echo "Compressed cache writes: ${CACHE_ZSTD_WRITES_ENABLED}"

SELECTED_AI_MODEL=$(tr -d '[:space:]' < model.cfg)
RUNTIME_SECRETS="TURNSTILE_SECRET_KEY=turnstile-secret-key:latest,SESSION_SECRET=session-secret:latest,BSOD_API_KEY=bsod-api-key:latest,WINDBG_API_KEY=windbg-api-key:latest,WF_SSO_SECRET=wf-sso-secret:latest"

if gcloud secrets describe gemini-api-key --project="${PROJECT_ID}" >/dev/null 2>&1; then
  RUNTIME_SECRETS="GEMINI_API_KEY=gemini-api-key:latest,${RUNTIME_SECRETS}"
fi
if gcloud secrets describe deepseek-api-key --project="${PROJECT_ID}" >/dev/null 2>&1; then
  RUNTIME_SECRETS="DEEPSEEK_API_KEY=deepseek-api-key:latest,${RUNTIME_SECRETS}"
fi
# Optional: powers the AI narrative on /stats (free-tier OpenRouter model).
if gcloud secrets describe openrouter-api-key --project="${PROJECT_ID}" >/dev/null 2>&1; then
  RUNTIME_SECRETS="OPENROUTER_API_KEY=openrouter-api-key:latest,${RUNTIME_SECRETS}"
fi
# Optional: OpenAI free-tier leg of the AI chain and its org-wide usage gate,
# bound like cloudbuild.yaml's _AI_SECRET_BINDING, each only when its secret
# has an enabled version.
for OPENAI_SECRET in "OPENAI_API_KEY=openai-api-key" "OPENAI_ADMIN_KEY=openai-admin-key"; do
  if gcloud secrets versions list "${OPENAI_SECRET#*=}" \
    --project="${PROJECT_ID}" \
    --filter='state=ENABLED' \
    --limit=1 \
    --format='value(name)' 2>/dev/null | grep -q .; then
    RUNTIME_SECRETS="${OPENAI_SECRET}:latest,${RUNTIME_SECRETS}"
  fi
done
# Optional OpenAI-compatible Experiential route for gpt-6-luna. Keep the
# existing OpenAI binding as the per-request fallback when this is absent or
# its quota is exhausted.
if gcloud secrets versions list experiential-labs-api-key \
  --project="${PROJECT_ID}" \
  --filter='state=ENABLED' \
  --limit=1 \
  --format='value(name)' 2>/dev/null | grep -q .; then
  RUNTIME_SECRETS="EXPLABS_API_KEY=experiential-labs-api-key:latest,${RUNTIME_SECRETS}"
fi
# Optional: WindowsForum crash-signal ingest key (server/crashSignal.js).
if gcloud secrets versions list wf-crash-signal-key \
  --project="${PROJECT_ID}" \
  --filter='state=ENABLED' \
  --limit=1 \
  --format='value(name)' 2>/dev/null | grep -q .; then
  RUNTIME_SECRETS="WF_CRASH_SIGNAL_KEY=wf-crash-signal-key:latest,${RUNTIME_SECRETS}"
fi
# Optional: dedicated Upstash database for the cross-instance AI quota and
# cost-bearing rate limits (server/sharedCounters.js). Without both secrets
# those counters are per instance.
if gcloud secrets versions list quota-redis-rest-url \
  --project="${PROJECT_ID}" \
  --filter='state=ENABLED' \
  --limit=1 \
  --format='value(name)' 2>/dev/null | grep -q . \
  && gcloud secrets versions list quota-redis-rest-token \
  --project="${PROJECT_ID}" \
  --filter='state=ENABLED' \
  --limit=1 \
  --format='value(name)' 2>/dev/null | grep -q .; then
  RUNTIME_SECRETS="QUOTA_REDIS_REST_URL=quota-redis-rest-url:latest,QUOTA_REDIS_REST_TOKEN=quota-redis-rest-token:latest,${RUNTIME_SECRETS}"
else
  echo "⚠️  quota-redis-rest-url/-token not bound: AI quota and upload limits stay per instance"
fi

if [[ "${SELECTED_AI_MODEL}" == "deepseek-v4-flash" ]]; then
  REQUIRED_AI_SECRET="deepseek-api-key"
elif [[ "${SELECTED_AI_MODEL}" == gemini-* ]]; then
  REQUIRED_AI_SECRET="gemini-api-key"
else
  echo "Unsupported model.cfg value: ${SELECTED_AI_MODEL}"
  exit 1
fi

if ! gcloud secrets describe "${REQUIRED_AI_SECRET}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "Selected model ${SELECTED_AI_MODEL} requires Secret Manager secret ${REQUIRED_AI_SECRET}"
  exit 1
fi
echo "Selected AI model: ${SELECTED_AI_MODEL}"

# Deploy directly from source
# Flag parity with cloudbuild.yaml (the push-deploy): --update-env-vars merges
# so ad-hoc service env (e.g. MAINTENANCE_MODE) survives a deploy, and
# min-instances / cpu-throttling / cpu-boost match the production spec — a
# --set-env-vars here would wipe the env map and drop MAINTENANCE_MODE.
echo "☁️  Deploying to Cloud Run from source..."
gcloud run deploy ${SERVICE_NAME} \
  --source . \
  --platform managed \
  --region ${REGION} \
  --allow-unauthenticated \
  --no-default-url \
  --service-account ${RUNTIME_SERVICE_ACCOUNT} \
  --port 8080 \
  --use-http2 \
  --concurrency 20 \
  --max-instances ${MAX_INSTANCES} \
  --session-affinity \
  --min-instances 1 \
  --no-cpu-throttling \
  --cpu-boost \
  --memory 1Gi \
  --cpu 1 \
  --update-env-vars NODE_ENV=production,MAX_INSTANCES=${MAX_INSTANCES},ENABLE_H2C=true,WINDBG_API_BASE_URL=https://windbg-api.stack-tech.net,CACHE_ZSTD_DICTIONARY_PATH=${CACHE_ZSTD_DICTIONARY_PATH},CACHE_ZSTD_WRITES_ENABLED=${CACHE_ZSTD_WRITES_ENABLED},WF_CRASH_SIGNAL_URL=${WF_CRASH_SIGNAL_URL},CSP_MODE=${CSP_MODE} \
  --update-secrets "${RUNTIME_SECRETS},${CACHE_ZSTD_DICTIONARY_PATH}=${CACHE_ZSTD_DICTIONARY_SECRET}:${CACHE_ZSTD_DICTIONARY_VERSION}" \
  --project ${PROJECT_ID}

# Get the service URL
SERVICE_URL=$(gcloud run services describe ${SERVICE_NAME} --platform managed --region ${REGION} --format 'value(status.url)')

echo "✅ Deployment complete!"
echo "🌐 Service URL: ${SERVICE_URL}"

# Purge Cloudflare cache
echo "🧹 Purging Cloudflare cache..."
if [ "${SKIP_CF_PURGE:-}" != "true" ]; then
  export CLOUDFLARE_PURGE_TOKEN=$(gcloud secrets versions access latest --secret=cloudflare-purge-token --project=${PROJECT_ID})
  export CLOUDFLARE_ZONE_ID=$(gcloud secrets versions access latest --secret=cloudflare-zone-id --project=${PROJECT_ID})
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"${SCRIPT_DIR}/scripts/purge-cloudflare-cache.sh"
