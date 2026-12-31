#!/usr/bin/env bash
# Deploys all of Stargate (Postgres, API, reconciler, web app) to one Railway project on
# Stellar testnet. Only the web app gets a public domain; it proxies /api/v1 to the API
# over Railway's private network.
#
# NOT YET RUN end to end: no paid workspace was available when it was written.
#
# Before the first run: `railway login`, and a workspace on a paid plan.
# Run it again to redeploy: it reuses the project and keeps every secret.
#
#   scripts/deploy-railway.sh ../stargate-frontend
set -euo pipefail

WEB_DIR=$(cd "${1:?usage: deploy-railway.sh <path to stargate-frontend>}" && pwd)
cd "$(dirname "$0")/.."
ROOT=$PWD

vars() { # service, KEY=VALUE...
  local service=$1; shift
  local args=()
  for v in "$@"; do args+=(--set "$v"); done
  # Output is hidden because the CLI prints values.
  railway variables --service "$service" --skip-deploys "${args[@]}" >/dev/null
}

if ! railway status >/dev/null 2>&1; then
  railway init --name stargate-testnet
  railway add --database postgres
  for s in api reconciler web; do railway add --service "$s"; done
  # Created once. Changing it would make stored webhook secrets unreadable.
  openssl rand -hex 32 | railway variable set ENCRYPTION_KEY --stdin --service api --skip-deploys >/dev/null
  railway domain --service web --port 3000
fi

SHARED=(
  'DATABASE_URL=${{Postgres.DATABASE_URL}}'
  HORIZON_URL=https://horizon-testnet.stellar.org
  SOROBAN_RPC_URL=https://soroban-testnet.stellar.org
  USDC_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
  COMPLIANCE_CONTRACT_ID=CDL7YB6VKSUX6IAIE2EXIBUIFZIVXEGWEBYZZ62IHPUHPNFAWFM4TOX2
  COMPLIANCE_UNKNOWN_POLICY=allow
)
# One hop: Railway's edge sets X-Forwarded-For, and the web app passes it on unchanged.
vars api "${SHARED[@]}" NODE_ENV=production PORT=3001 STELLAR_NETWORK=testnet TRUST_PROXY_HOPS=1 \
  'APP_URL=https://${{web.RAILWAY_PUBLIC_DOMAIN}}'
vars reconciler "${SHARED[@]}" PORT=8080 'NETWORK_PASSPHRASE=Test SDF Network ; September 2015'
vars web PORT=3000 API_URL=http://api.railway.internal:3001 'APP_URL=https://${{web.RAILWAY_PUBLIC_DOMAIN}}'

# The API applies migrations when it starts; the reconciler waits for them.
railway up --service api --ci "$ROOT" --path-as-root
railway up --service reconciler --ci "$ROOT/reconciler" --path-as-root
railway up --service web --ci "$WEB_DIR" --path-as-root

echo "Deployed. Now prove it with a real payment:"
echo "  BASE_URL=https://<the web domain> node scripts/e2e-testnet.mjs"
railway domain --service web
