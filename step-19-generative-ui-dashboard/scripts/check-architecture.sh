#!/usr/bin/env bash
# Fails the build when a change crosses one of the boundaries in ARCHITECTURE.md.
# Run from the step folder: npm run check:architecture
set -u
cd "$(dirname "$0")/.."
fail=0
violation() { echo "ARCHITECTURE: $1"; echo "$2" | sed 's/^/    /'; fail=1; }

# Rule 1: only src/db.ts loads the Postgres driver (type-only imports are fine).
hits=$(grep -nE "^import +[^t][^;]* from ['\"](pg|@neondatabase/[^'\"]+|postgres)['\"]" src/*.ts | grep -v "^src/db.ts:")
[ -n "$hits" ] && violation "only src/db.ts may import the database driver" "$hits"

# Rule 2: only src/db.ts opens a connection.
hits=$(grep -nE "new Client\(|new Pool\(|neon\(" src/*.ts | grep -v "^src/db.ts:")
[ -n "$hits" ] && violation "only src/db.ts may open a database connection" "$hits"

# Rule 3: only src/db.ts sets the tenant or opens a transaction.
# (Savepoints inside a transaction that db.ts opened are allowed.)
hits=$(grep -nE "app\.tenant_id|['\"\`] *(BEGIN|COMMIT|ROLLBACK)\b" src/*.ts | grep -v SAVEPOINT | grep -v "^src/db.ts:")
[ -n "$hits" ] && violation "only src/db.ts may set app.tenant_id or open a transaction" "$hits"

# Rule 4: company and user IDs come from the verified token, never from tool input.
# Only the tenant module and background-job envelopes may declare them in a schema.
hits=$(grep -nE "\b(orgId|userId|companyId|org_id|user_id)\s*:\s*z\." src/*.ts | grep -vE "^src/(tenant|[a-z-]*workflow)\.ts:")
[ -n "$hits" ] && violation "no tool schema may accept a company or user ID" "$hits"

# Rule 5: no connection string or secret in code or in wrangler vars.
hits=$(grep -nE "postgres(ql)?://[^:]+:[^@P][^@]*@|sk_(live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}" src/*.ts wrangler.jsonc)
[ -n "$hits" ] && violation "no connection string or secret in code or config" "$hits"

# Rule 6: no data kept in Worker memory between requests (no module-level let or var).
# Allowed: skills.ts memoises the digest of the bundled shared skill, which changes only on deploy.
hits=$(grep -nE "^(let|var) " src/*.ts | grep -v "^src/skills.ts:[0-9]*:let reviewEntry:")
[ -n "$hits" ] && violation "no module-level mutable state; use KV, Durable Objects or Neon" "$hits"

[ $fail -eq 0 ] && echo "Architecture check passed."
exit $fail
