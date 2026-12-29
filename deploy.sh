#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-reflected-processor-r3zd3}"
SERVICE_NAME="${SERVICE_NAME:-courses-buenos}"
REGION="${REGION:-europe-west1}"

if [[ -f "seed-data.json" ]]; then
  echo "Erreur : seed-data.json est présent dans le dossier. Supprime-le avant de déployer." >&2
  exit 1
fi

echo "==> Vérification syntaxe"
node --check server.js
node --check agent-api.js

echo "==> Build du frontend et packaging production"
if command -v bun >/dev/null 2>&1; then
  bun install --frozen-lockfile
  bun run build
  rm -rf node_modules
  bun install --production --frozen-lockfile
else
  npm install --no-audit --no-fund
  npm run build
  npm prune --omit=dev
fi

test -s public/dist/app.bundle.js
test -d node_modules

BILLING_ARGS=()
if [[ -n "${CLOUDSDK_AUTH_ACCESS_TOKEN:-}${CLOUDSDK_AUTH_ACCESS_TOKEN_FILE:-}" ]]; then
  BILLING_ARGS=(--billing-project="${PROJECT_ID}")
fi

echo "==> Déploiement Cloud Run (${SERVICE_NAME} / ${REGION} / ${PROJECT_ID})"
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  "${BILLING_ARGS[@]}" \
  --source . \
  --no-build \
  --base-image=nodejs22 \
  --run-upload \
  --region="${REGION}" \
  --allow-unauthenticated \
  --max=1 \
  --no-cpu-boost \
  --labels=managed-by=antigravity \
  --quiet

echo "==> Vérification du service déployé"
SERVICE_URL=$(gcloud run services describe "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  "${BILLING_ARGS[@]}" \
  --region="${REGION}" \
  --format="value(status.url)" \
  --quiet)

gcloud run services describe "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  "${BILLING_ARGS[@]}" \
  --region="${REGION}" \
  --format="yaml(status.conditions)" \
  --quiet

echo ""
echo "Déploiement terminé :"
echo "  - Domaine principal : https://courses-buenos.cloud.run"
echo "  - URL Cloud Run     : ${SERVICE_URL}"
