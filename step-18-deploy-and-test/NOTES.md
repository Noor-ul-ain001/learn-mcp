# Step 18 Notes: Deploy and Test

**Live MCP URL (production):** https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.awaismudasir10.workers.dev/mcp

**Project defence video (milestone 3 ends at this step):** _(add the link here after recording)_

## What is in this step

- **Two environments:** staging and production, each with its own auth D1, KV, queues, Workflow and Neon branch. Nothing is shared between them. See [RELEASE.md](RELEASE.md).
- **CI/CD:** `.github/workflows/step-18-deploy.yml` runs the tests on every push. On main it deploys staging and runs the evals there. Production deploys only after manual approval.
- **Release checklist and gradual rollout:** with `wrangler versions` (RELEASE.md).
- **Cross-client manual test plan:** [TEST-PLAN.md](TEST-PLAN.md). Results are in `test-run.log`.
- **Changelog:** version 1.0.0 is the first production release ([CHANGELOG.md](CHANGELOG.md)).

## Still to do (by me)

- [ ] `claude.png` and `chatgpt.png`: the production server working in each client
- [ ] Defence video (milestone 3)
