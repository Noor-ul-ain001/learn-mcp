# CCDV-F v1.1 blueprint, mapped to my fork

The objective numbers, names and domain weights come from the exam guide v1.1, through the bootcamp's [CCDV-F skills map](../../docs/ccdv-f-skills-map.md). Every file named below exists in this fork. Claude opened or searched each one on 2026-12-04 for the thing claimed.

**Live** means I built it and it ran on my server or in CI. **Read** means I only read about it. **None** means nothing in my fork shows it.

To do: check five rows by hand (open the file, find the thing), and tick them here: ☐ ☐ ☐ ☐ ☐

## Domain 1: Agents and Workflows (17%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 1.1 Architecture and Runtime Selection | `step-13-cloudflare-workflows/src/report-workflow.ts` (a fixed-step Workflow with `step.do` and retries); `step-21-capstone-mcp-app/NOTES.md` (why Durable Objects, Queues and a Workflow each fit) | Live, partly | Agentic architectures, subagents and managed runtimes: book Part III agent chapters, Part II |
| 1.2 Agent SDK Construction and Hooks | None | None | The book's Agent SDK chapter; Part II |
| 1.3 Agent Pattern Diagnosis | None | None | The book's agent-loop chapters; Part II |

## Domain 2: Applications and Integration (20%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 2.1 Messages API Mechanics | `step-17-testing-and-observability/scripts/run-evals.ts` (calls the Claude API with my MCP server attached through the MCP connector) | Live, partly | Streaming, prompt caching, structured output, stop reasons, batch: book Messages API lessons; one of them in step 23's guide-gap build |
| 2.2 Application Boundary and Surface Behavior | `step-09-generative-ui-mcp-apps/src/index.ts` (`registerAppTool` with a text fallback); `step-10-skills-over-mcp/src/skills.ts` (`cacheScope: "private"`); `step-18-deploy-and-test/TEST-PLAN.md` (tested in Claude and ChatGPT) | Live | Only MCP surfaces; read how other Claude surfaces treat instructions |
| 2.3 Configuration and SDLC Integration | `CLAUDE.md` and `AGENTS.md` at the repo root; `step-18-deploy-and-test/wrangler.jsonc` (staging and production) and `package.json` (pinned versions); `.github/workflows/step-17-tests.yml`, `step-18-deploy.yml` (CI); `step-18-deploy-and-test/RELEASE.md` | Live, partly | Model version pinning and prompt versioning: book configuration lessons |
| 2.4 Integration Resilience | `step-02-tool-design/src/index.ts` (recoverable tool errors); `step-12-queues/wrangler.jsonc` (`max_retries` and a dead-letter queue); `step-13-cloudflare-workflows/src/report-workflow.ts` (per-step retries) | Live, partly | Anthropic API error types, overload and streaming events: book Messages API lessons |

## Domain 3: Claude Code (8%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 3.1 Claude Code Operation | `CLAUDE.md` importing `AGENTS.md`; `step-00-readiness-check/NOTES.md` (check 7); every step built in a Claude project thread | Live | Headless (`-p`) and CI modes: book [12.7](https://agentfactory.panaversity.org/building-ai-workers/agentic-coding/outside-the-app/); permission rungs in [12.3](https://agentfactory.panaversity.org/building-ai-workers/agentic-coding/permissions-and-plan/) |
| 3.2 Claude Code Customization and Extension | `.claude/skills/` (the bundled skills I used); `step-10-skills-over-mcp/skills/monthly-sales-review/` (a skill my server serves) | Live, partly | Hooks, deny rules, subagents and plugins: book [16.2](https://agentfactory.panaversity.org/building-ai-workers/skills-and-plugins/choosing-the-right-piece/), [16.5](https://agentfactory.panaversity.org/building-ai-workers/skills-and-plugins/what-a-plugin-bundles/); step 23 Domain 3 drills |

## Domain 4: Eval, Testing, and Debugging (10%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 4.1 Evaluation Design | `step-08-semantic-search-pgvector/evals/retrieval.json` with `.github/workflows/step-08-retrieval.yml` (golden set in CI); `step-17-testing-and-observability/evals/prompts.json` and `evals/results/`; `step-21-capstone-mcp-app/evals/prompts.json` (28 prompts) | Live | LLM-as-judge calibrated against human labels: optional in step 23 |
| 4.2 Failure-Mode Diagnosis | `step-17-testing-and-observability/OBSERVABILITY.md` (traces and structured logs); `step-17-testing-and-observability/NOTES.md` (a failure diagnosed from a trace) | Live, partly | Model failure modes (refusal, drift): book eval chapters; step 23 fault drills |

## Domain 5: Model Selection and Optimization (12%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 5.1 Generation Mechanics and Model Options | None | None | Tokens, context windows, sampling, thinking and effort: book model chapters; Part II |
| 5.2 Model Tier Selection and Release Planning | `step-17-testing-and-observability/evals/` (an eval set I can rerun on a new model) | Live, partly | Comparing tiers on cost, speed and quality: book model-choice lessons |
| 5.3 Cost Diagnosis and Optimization | None for model tokens (step 20 prices infrastructure, not tokens) | None | Prompt caching, batching and token budgets: book cost lessons; Part II |

## Domain 6: Prompt and Context Engineering (15%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 6.1 Context Management for Long-Running Sessions | `step-02-tool-design/TOOL-DESIGN.md` (small, summarized results); `step-06-neon-production/src/` (paginated tools) | Live, partly | Compaction, pruning and fresh sessions: book [12.5](https://agentfactory.panaversity.org/building-ai-workers/agentic-coding/context-sessions-effort/) |
| 6.2 Prompt Revision | `step-02-tool-design/src/bad-tool.ts` beside `src/index.ts` (a tool description before and after revision); `step-17-testing-and-observability/evals/results/` | Live, partly | Revising system prompts against an eval: book prompt lessons |
| 6.3 Structured Output and Defensive Parsing | Zod schemas on every tool in `step-16-security-hardening/src/index.ts`; structured content in every result | Live, partly | Parsing and validating model output (not only tool input): book structured-output lessons |
| 6.4 Grounding and Source Citation | `step-08-semantic-search-pgvector/src/vectors.ts` and `src/index.ts` (cite document and line, abstain below a threshold); `evals/retrieval.json` in CI | Live | |

## Domain 7: Security and Safety (8%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 7.1 Prompt Injection and Jailbreak Defense | `step-16-security-hardening/test/security.test.ts` (injected-note test); `step-16-security-hardening/SECURITY.md` (threat model) | Live | |
| 7.2 Deterministic Guardrails and Least Privilege | `step-06-neon-production/db/migrations/0007_row_level_security.sql` (forced RLS); `step-07-multi-tenancy/src/tenant.ts` (tenant from the verified token); `step-16-security-hardening/src/security.ts` (role policy and HMAC-sealed confirmations) | Live | Claude Code hooks as guardrails: step 23 Domain 3 drills |
| 7.3 API Key and Credential Handling | `step-21-capstone-mcp-app/.dev.vars.example` (placeholders only); `step-16-security-hardening/SECURITY.md` (rotation for every secret); Wrangler secrets; Stripe test mode in step 20 | Live | Anthropic workspace and admin keys: book credential lessons |

## Domain 8: Tools and MCP (10%)

| Objective | Evidence in my fork | Live or read | If none: what I will study |
| --- | --- | --- | --- |
| 8.1 Tool Design and Response Shaping | `step-02-tool-design/src/index.ts` (tight schemas, `readOnlyHint` and `destructiveHint`); `step-02-tool-design/TOOL-DESIGN.md`; elicitation confirmations in `step-16-security-hardening/src/security.ts` | Live | |
| 8.2 MCP Server Development and Integration | `step-04-auth/src/auth.ts` (Better Auth OAuth); live `/mcp` URLs in every step's `NOTES.md`; `step-18-deploy-and-test/TEST-PLAN.md` (Claude and ChatGPT) | Live | Local stdio servers: book MCP chapters |
| 8.3 Capability Mechanism Selection | `step-10-skills-over-mcp/src/skills.ts` (the choice to serve a skill); `step-21-capstone-mcp-app/NOTES.md` (justified extras) | Live | |

## Summary

- **Live:** 7.1, 7.2, 7.3, 8.1, 8.2, 8.3, 6.4, 4.1, 2.2, 3.1
- **Live, partly:** 1.1, 2.1, 2.3, 2.4, 3.2, 4.2, 5.2, 6.1, 6.2, 6.3
- **None (study for Part II):** 1.2, 1.3, 5.1, 5.3

Domains 1 and 5 (29% of the exam together) are the biggest gaps.
