// Tool-choice evals (step 17): does the model pick the right tool for each of
// the 30 requests in evals/prompts.json?
//
//   npm run evals -- --dry-run      FREE: signs in to the server, reads tools/list,
//                                   checks every expected tool exists, prints the plan
//   npm run evals                   PAID: part 1 (choice only) + part 2 (connector)
//   add --choice-only or --connector-only to run one part, --limit=N for fewer prompts
//   add --set=dashboard for the step 19 dashboard eval (evals/dashboard-prompts.json)
//
// (In Windows PowerShell, `npm run evals -- --flag` drops the flag: run
// `node scripts/evals.ts --dry-run` instead.)
//
// Part 1, choice only: sends each prompt to the Claude API with the server's
// own tool definitions (from tools/list) and records which tool and arguments
// the model chooses. Nothing runs.
// Part 2, MCP connector: sends the read-only prompts (connector: true) with
// the server attached through the Claude API's MCP connector, so the tools
// really run (as the eval user). Write tools stay out; the connector returns
// no widgets, so widgets are checked in the manual pass (evals/manual-pass.md).
//
// Parts 1 and 2 need Claude API credits (ANTHROPIC_API_KEY in .dev.vars). On
// the zero-cost path this script is written but not run, and the manual pass
// in claude.ai and ChatGPT is the evidence (NOTES.md says why).
//
// .dev.vars (all optional except the key for a paid run):
//   ANTHROPIC_API_KEY  for parts 1 and 2
//   EVAL_MCP_URL       default https://learn-mcp-step-19.<you>.workers.dev/mcp, from BETTER_AUTH_URL
//   EVAL_EMAIL, EVAL_PASSWORD   a test user with data (else a new empty user is signed up)
//
// It calls the Messages API over plain HTTPS so the step needs no extra
// package for a script most learners never run.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deployedMcpUrl, localVars, rpc, signIn } from "./remote.ts";

interface Prompt {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  expect: string;
  accept?: string[];
  args: Record<string, unknown>;
  widget: string | null;
  connector: boolean;
}
interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

async function listTools(url: string, token: string): Promise<ListedTool[]> {
  const reply = await rpc<{ tools: ListedTool[] }>(url, token, "tools/list");
  if (!reply.result) throw new Error(`tools/list failed: ${reply.error?.message}`);
  return reply.result.tools;
}
interface Outcome {
  id: string;
  part: "choice" | "connector";
  chosen: string;
  args: Record<string, unknown>;
  toolOk: boolean;
  argsOk: boolean;
  note: string;
}

const MODEL = "claude-opus-5-5";
const SYSTEM =
  "You are the sales assistant for a small distributor, connected to their Stockroom server. When one of the tools fits the request, call it. Do not ask follow-up questions first.";

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--") && !a.includes("=")));
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : Infinity;
// Step 18: CI blocks a production release when fewer than this share of
// prompts pick the right tool (the release gate in .github/workflows/step-18.yml).
const minPassArg = process.argv.find((a) => a.startsWith("--min-pass="));
const minPass = minPassArg ? Number(minPassArg.split("=")[1]) : 1;

// ---------- config and the server (scripts/remote.ts) ----------

const vars = localVars();
// ---------- the Claude API ----------

type Block = { type: string; name?: string; input?: Record<string, unknown>; is_error?: boolean; text?: string };

async function messages(body: Record<string, unknown>, betas: string[]): Promise<{ content: Block[]; stop_reason: string }> {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": vars.ANTHROPIC_API_KEY!,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      ...(betas.length && { "anthropic-beta": betas.join(",") }),
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, system: SYSTEM, output_config: { effort: "medium" }, ...body }),
  });
  if (!response.ok) throw new Error(`Claude API: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  return (await response.json()) as { content: Block[]; stop_reason: string };
}

function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([k, v]) => {
    const a = actual[k];
    // Step 19: an expected list (dashboard blocks) must all be there; the
    // model may add blocks or order them differently.
    if (Array.isArray(v)) return Array.isArray(a) && v.every((x) => a.includes(x));
    return typeof v === "string" && typeof a === "string" ? a.toLowerCase().includes(v.toLowerCase()) : JSON.stringify(a) === JSON.stringify(v);
  });
}

function judge(p: Prompt, part: Outcome["part"], chosen: string, args: Record<string, unknown>, note: string): Outcome {
  const toolOk = chosen === p.expect || (p.accept ?? []).includes(chosen);
  return { id: p.id, part, chosen, args, toolOk, argsOk: toolOk && (chosen !== p.expect || argsMatch(p.args, args)), note };
}

async function choiceOnly(p: Prompt, tools: ListedTool[]): Promise<Outcome> {
  const reply = await messages(
    {
      tools: tools.map((t) => {
        const { $schema: _ignored, ...schema } = t.inputSchema;
        return { name: t.name, description: t.description ?? "", input_schema: schema };
      }),
      // Forced tool choice isn't allowed on this model; "auto" is also what a real client sends.
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    },
    [],
  );
  const use = reply.content.find((b) => b.type === "tool_use");
  return judge(p, "choice", use?.name ?? "(none)", use?.input ?? {}, reply.stop_reason);
}

async function viaConnector(p: Prompt, url: string, token: string): Promise<Outcome> {
  const reply = await messages(
    {
      mcp_servers: [{ type: "url", url, name: "stockroom", authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      messages: [{ role: "user", content: p.prompt }],
    },
    ["mcp-client-2025-11-20"],
  );
  const use = reply.content.find((b) => b.type === "mcp_tool_use");
  const result = reply.content.find((b) => b.type === "mcp_tool_result");
  const outcome = judge(p, "connector", use?.name ?? "(none)", use?.input ?? {}, result?.is_error ? "tool returned an error" : reply.stop_reason);
  // A tool that ran but failed is a failure even if the choice was right.
  return result?.is_error ? { ...outcome, argsOk: false } : outcome;
}

// ---------- main ----------

// Step 19: --set=dashboard runs the 20 dashboard intents instead of the 30 tool-choice prompts.
const set = process.argv.find((a) => a.startsWith("--set="))?.slice(6) ?? "tools";
const promptFile = set === "dashboard" ? "evals/dashboard-prompts.json" : "evals/prompts.json";
const all = (JSON.parse(readFileSync(promptFile, "utf8")) as { prompts: Prompt[] }).prompts.slice(0, limit);
const url = deployedMcpUrl();
const base = new URL(url).origin;

console.log(`Signing in to ${base} ...`);
const token = await signIn(base, { email: vars.EVAL_EMAIL, password: vars.EVAL_PASSWORD });
const tools = await listTools(url, token);
const names = new Set(tools.map((t) => t.name));
const missing = all.flatMap((p) => [p.expect, ...(p.accept ?? [])]).filter((n) => !names.has(n));
console.log(`tools/list: ${tools.length} tools. Prompts: ${all.length} (${all.filter((p) => p.connector).length} read-only for the connector run).`);
if (missing.length) {
  console.error(`Expected tools the server doesn't list: ${[...new Set(missing)].join(", ")}`);
  process.exit(1);
}

if (flags.has("--dry-run")) {
  console.log("Dry run: every expected tool exists. No Claude API call was made (free).");
  process.exit(0);
}
if (!vars.ANTHROPIC_API_KEY) {
  console.error("No ANTHROPIC_API_KEY in .dev.vars. Parts 1 and 2 need Claude API credits; use --dry-run, and the manual pass in evals/manual-pass.md.");
  process.exit(1);
}

const outcomes: Outcome[] = [];
if (!flags.has("--connector-only")) {
  for (const p of all) outcomes.push(await choiceOnly(p, tools));
}
if (!flags.has("--choice-only")) {
  for (const p of all.filter((x) => x.connector)) outcomes.push(await viaConnector(p, url, token));
}

const rows = outcomes.map((o) => {
  const p = all.find((x) => x.id === o.id)!;
  return `| ${o.id} | ${o.part} | ${p.expect} | ${o.chosen} | ${o.toolOk ? "pass" : "FAIL"} | ${o.argsOk ? "pass" : "FAIL"} | ${o.note} |`;
});
const score = (part: Outcome["part"]) => {
  const of = outcomes.filter((o) => o.part === part);
  return `${of.filter((o) => o.toolOk).length}/${of.length} tool, ${of.filter((o) => o.argsOk).length}/${of.length} arguments`;
};
const date = new Date().toISOString().slice(0, 10);
const report = [
  `# Automated eval run, ${date} (${MODEL})`,
  "",
  `Choice only: ${score("choice")}. Connector: ${score("connector")}.`,
  "",
  "| Prompt | Part | Expected | Chosen | Tool | Arguments | Note |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows,
  "",
].join("\n");
mkdirSync("evals/results", { recursive: true });
writeFileSync(`evals/results/automated-${set === "dashboard" ? "dashboard-" : ""}${date}.md`, report);
console.log(report);
const passRate = outcomes.filter((o) => o.toolOk).length / Math.max(outcomes.length, 1);
console.log(`Pass rate ${(passRate * 100).toFixed(0)}%, gate ${(minPass * 100).toFixed(0)}%.`);
process.exit(passRate >= minPass ? 0 : 1);
