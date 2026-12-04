# Step 18 Notes: Deploy and Test

**Live MCP URL (production):** https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp

**Project defence video:** _(I will add the link here after recording it, because this is a milestone step)_

## What is in this step

**Two environments.** I run staging and production, each with its own auth D1, KV, queues, Workflow and Neon branch, so nothing is shared between them. [RELEASE.md](RELEASE.md) explains how.

**CI and CD.** `.github/workflows/step-18-deploy.yml` runs the architecture check and the tests on every push. On main it deploys to staging and runs the evals there, and production only deploys after I approve it by hand.

**A release checklist and gradual rollout,** using `wrangler versions`, also in RELEASE.md.

**A manual test plan across clients,** in [TEST-PLAN.md](TEST-PLAN.md), with the results in `test-run.log`.

**A changelog.** Version 1.0.0 is my first production release ([CHANGELOG.md](CHANGELOG.md)).

**Architecture rules.** [ARCHITECTURE.md](ARCHITECTURE.md) lists the boundaries, and `npm run check:architecture` enforces them.

## What I still need to do

I still need to take `claude.png` and `chatgpt.png` showing the production server working in each client, and to record the defence video for this milestone.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
