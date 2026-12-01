#!/usr/bin/env bash
# Step 16 ka pehla deploy: production migration, queues, Worker, secrets. Step folder ke andar se chalayein:
#   bash scripts/deploy-step16.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# 1. Migration 0016 production branch (step-10) ke dono databases par.
for d in neondb stockroom_enterprise; do
  OWNER_DATABASE_URL="$(npx -y neonctl connection-string step-10 --project-id steep-mud-84349728 --role-name neondb_owner --database-name "$d" | tail -1)" node scripts/migrate.ts
done

# 2. Is step ki queues (pehle se hon to error chhod do).
for q in order-imports-step-16 order-imports-step-16-dlq events-step-16 events-step-16-dlq; do
  npx wrangler queues create "$q" || true
done

# 3. Deploy.
npm run deploy

# 4. Secrets .dev.vars se (BETTER_AUTH_SECRET baaqi steps jaisa hona zaroori hai).
for k in BETTER_AUTH_SECRET CONFIRM_SECRET; do
  grep "^$k=" .dev.vars | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put "$k"
done
echo "Step 16 deployed."
