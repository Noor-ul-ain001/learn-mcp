#!/usr/bin/env bash
# Checks the boundaries in ARCHITECTURE.md (step 17). CI runs it on every push;
# run it yourself with: bash scripts/check-architecture.sh
#
# Each rule is a search: "this pattern may appear only in these files". A hit
# anywhere else fails the check, naming the rule, the file and the line.
#
# What it CANNOT catch (review these by hand):
#   - anything a search can't see: a pattern built from pieces at run time
#     ("set_" + "config"), an alias (import * as p from "pg"; is caught, but a
#     re-export from an allowed file is not), or code in a dependency;
#   - comment lines are skipped, so a rule broken inside a comment is fine,
#     and a rule broken on the same line as a comment's start is missed;
#   - rules about behaviour (every query filters by org_id, every consumer
#     re-checks membership): those are proved by the tests, not by this script;
#   - files outside src/ and widgets/ (scripts/ and test/ may use the driver).
#
# It fails, rather than passing, when a folder it checks is missing or a
# search itself goes wrong (grep exit code 2), so a renamed folder can't
# quietly switch a rule off.

set -uo pipefail
cd "$(dirname "$0")/.."

failures=0

for dir in src src/tools src/state src/security widgets; do
  if [ ! -d "$dir" ]; then
    echo "FAIL: folder $dir is missing, so the rules that check it can't run."
    failures=$((failures + 1))
  fi
done

# rule NAME PATTERN ALLOWED_FILES... (searched in $SEARCH, src/ and widgets/ by default)
# ALLOWED_FILES are paths relative to the step folder; "-" means none.
rule() {
  local name="$1" pattern="$2"
  shift 2
  local hits status
  hits=$(grep -rnE --include='*.ts' --include='*.tsx' -e "$pattern" ${SEARCH:-src widgets} 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "FAIL [$name]: the search itself failed: $hits"
    failures=$((failures + 1))
    return
  fi
  # Drop comment lines: "file:line:   // ..." or "file:line:   * ...".
  hits=$(printf '%s\n' "$hits" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' | grep -v '^$' || true)
  for allowed in "$@"; do
    [ "$allowed" = "-" ] && continue
    hits=$(printf '%s\n' "$hits" | grep -v "^${allowed}:" || true)
  done
  if [ -n "$hits" ]; then
    while IFS= read -r hit; do
      echo "FAIL [$name]: ${hit%%:*}:$(echo "$hit" | cut -d: -f2): $(echo "$hit" | cut -d: -f3- | sed 's/^[[:space:]]*//' | cut -c1-120)"
    done <<<"$hits"
    failures=$((failures + 1))
  else
    echo "ok   [$name]"
  fi
}

rule "R1 only src/db.ts imports the Postgres driver" \
  'from "pg"|require\("pg"\)' \
  src/db.ts

rule "R2 only src/db.ts opens a transaction, takes the connector role or sets the tenant" \
  "\"BEGIN|'BEGIN|SET LOCAL ROLE|app\.tenant_id|new Client\(" \
  src/db.ts

rule "R3 only src/db.ts reads the Hyperdrive bindings (the tenant router)" \
  'env\.(HYPERDRIVE|TENANT_DB_)|connectionStringFor\(' \
  src/db.ts

rule "R4 Durable Object names are made only in src/state/user-state-client.ts" \
  'getByName\(|idFromName\(|idFromString\(' \
  src/state/user-state-client.ts

rule "R5 the org: key prefix is written only by the tenant helpers in src/tenant.ts" \
  '[`"'"'"']org:' \
  src/tenant.ts

rule "R6 only src/settings.ts uses the TENANT_CACHE KV namespace" \
  'TENANT_CACHE' \
  src/settings.ts

rule "R7 BETTER_AUTH_SECRET is read only in src/auth.ts" \
  'BETTER_AUTH_SECRET' \
  src/auth.ts

rule "R8 CONFIRM_STATE_KEY is read only in src/security/confirm.ts" \
  'CONFIRM_STATE_KEY' \
  src/security/confirm.ts

# Step 20.
rule "R14 the Stripe secrets are read only in src/billing/stripe.ts" \
  'STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET' \
  src/billing/stripe.ts

# Tool inputs live in src/tools (and src/widgets/contracts.ts, the inputs the
# widgets send back). A Workflow event payload (src/reports/contracts.ts) is
# not a tool input: it is checked against the run's own envelope instead.
SEARCH="src/tools src/widgets" rule "R9 no tool input takes a company or user id" \
  '\b(org_?[iI]d|orgId|user_?[iI]d|userId|company_?[iI]d|tenant_?[iI]d)\??[[:space:]]*:[[:space:]]*z\.' \
  -

# R10 needs "anything but contracts", which grep -E can't say in one
# pattern, so it is two searches.
widget_hits=$(grep -rnE --include='*.ts' --include='*.tsx' 'from "(\.\./)+src/' widgets 2>&1)
if [ $? -gt 1 ]; then
  echo "FAIL [R10 widgets import from src/ only the shared contracts]: the search itself failed: $widget_hits"
  failures=$((failures + 1))
else
  widget_hits=$(printf '%s\n' "$widget_hits" | grep -v 'src/widgets/contracts"' | grep -v '^$' || true)
  if [ -n "$widget_hits" ]; then
    while IFS= read -r hit; do echo "FAIL [R10 widgets import from src/ only the shared contracts]: $hit"; done <<<"$widget_hits"
    failures=$((failures + 1))
  else
    echo "ok   [R10 widgets import from src/ only the shared contracts]"
  fi
fi

if [ "$failures" -gt 0 ]; then
  echo
  echo "Architecture check FAILED: $failures rule(s) broken. See ARCHITECTURE.md."
  exit 1
fi
echo
echo "Architecture check passed: every rule in ARCHITECTURE.md holds."
