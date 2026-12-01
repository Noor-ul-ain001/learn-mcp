#!/usr/bin/env bash
# Step 18 ka pehla deploy: STAGING aur PRODUCTION dono. Step folder ke andar se:
#   bash scripts/deploy-step18.sh
# Baad ke releases CI (.github/workflows/step-18-deploy.yml) ya `npm run deploy:staging` / `deploy:production` se.
set -euo pipefail
cd "$(dirname "$0")/.."

# ───── Staging ─────
# Apna auth D1 (khali): Better Auth ki tables.
npx wrangler d1 migrations apply learn-mcp-step-18-auth-staging --remote --env staging
for q in order-imports-step-18-staging order-imports-step-18-staging-dlq events-step-18-staging events-step-18-staging-dlq; do
  npx wrangler queues create "$q" || true
done
npm run deploy:staging
# Staging ke apne secrets (production se alag, kyunke us ka D1 alag hai). Naye random values, kahin save nahi:
# kho jayein to dobara put karein (staging users ko dobara sign in karna hoga).
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put BETTER_AUTH_SECRET --env staging
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put CONFIRM_SECRET --env staging

# ───── Production ─────
# Neon step-10 par migrations pehle se 0016 tak hain (step 16). Nayi migration ho to RELEASE.md ka step 4 pehle.
for q in order-imports-step-18 order-imports-step-18-dlq events-step-18 events-step-18-dlq; do
  npx wrangler queues create "$q" || true
done
npm run deploy:production
# Production shared auth D1 (steps 4-20) istemal karti hai: BETTER_AUTH_SECRET wahi hona zaroori hai.
for k in BETTER_AUTH_SECRET CONFIRM_SECRET; do
  grep "^$k=" .dev.vars | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put "$k"
done

echo "Staging:    https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp"
echo "Production: https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp"
