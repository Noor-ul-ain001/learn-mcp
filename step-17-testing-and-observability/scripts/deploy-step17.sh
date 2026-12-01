#!/usr/bin/env bash
# Step 17 ka pehla deploy: queues, Worker, secrets. Is step mein koi nayi migration nahi. Step folder ke andar se:
#   bash scripts/deploy-step17.sh
set -euo pipefail
cd "$(dirname "$0")/.."

for q in order-imports-step-17 order-imports-step-17-dlq events-step-17 events-step-17-dlq; do
  npx wrangler queues create "$q" || true
done

npm run deploy

# Secrets .dev.vars se (BETTER_AUTH_SECRET baaqi steps jaisa hona zaroori hai).
for k in BETTER_AUTH_SECRET CONFIRM_SECRET; do
  grep "^$k=" .dev.vars | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put "$k"
done
echo "Step 17 deployed."
