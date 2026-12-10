// Tool-choice evals (step 17): does the model pick the right tool for each of
// the 30 requests in evals/prompts.json?
//
//   npm run evals -- --dry-run      FREE: signs in to the server, reads tools/list,
//                                   checks every expected tool exists, prints the plan
//   npm run evals                   PAID: part 1 (choice only) + part 2 (connector)
//   add --choice-only or --connector-only to run one part, --limit=N for fewer prompts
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
//   EVAL_MCP_URL       default https://learn-mcp-step-17.<you>.workers.dev/mcp, from BETTER_AUTH_URL
//   EVAL_EMAIL, EVAL_PASSWORD   a test user with data (else a new empty user is signed up)
//
// It calls the Messages API over plain HTTPS so the step needs no extra
// package for a script most learners never run.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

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
const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "http://127.0.0.1:6274/oauth/callback";
const SYSTEM =
  "You are the sales assistant for a small distributor, connected to their Stockroom server. When one of the tools fits the request, call it. Do not ask follow-up questions first.";

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--") && !a.includes("=")));
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : Infinity;

// ---------- config ----------

function devVars(): Record<string, string> {
  try {
    const vars: Record<string, string> = {};
    for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) vars[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
    }
    return vars;
  } catch {
    return {};
  }
}
const vars = { ...devVars(), ...process.env } as Record<string, string | undefined>;

function mcpUrl(): string {
  if (vars.EVAL_MCP_URL) return vars.EVAL_MCP_URL;
  const wrangler = readFileSync("wrangler.jsonc", "utf8");
  const authUrl = /"BETTER_AUTH_URL"\s*:\s*"([^"]+)"/.exec(wrangler)?.[1];
  if (!authUrl) throw new Error("Set EVAL_MCP_URL in .dev.vars (no BETTER_AUTH_URL found in wrangler.jsonc).");
  return new URL("/mcp", authUrl).toString();
}

// ---------- sign in (the same OAuth flow a client uses) ----------

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function signIn(base: string): Promise<string> {
  const registered = await fetch(new URL("/api/auth/oauth2/register", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "stockroom-evals", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  if (registered.status !== 201) throw new Error(`Client registration failed: HTTP ${registered.status}`);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const resource = new URL("/mcp", base).toString();
  const authorize = new URL("/api/auth/oauth2/authorize", base);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    // Read only: the evals never need to change anything.
    scope: "openid profile email offline_access stockroom:read",
    state: "evals",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  })) authorize.searchParams.set(k, v);

  const next = async (r: Response) => new URL(r.headers.get("location") ?? ((await r.json()) as { url: string }).url, base);
  const oauthQuery = (await next(await fetch(authorize, { redirect: "manual" }))).search.slice(1);

  const existing = vars.EVAL_EMAIL && vars.EVAL_PASSWORD;
  const signed = await fetch(new URL(existing ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(
      existing
        ? { email: vars.EVAL_EMAIL, password: vars.EVAL_PASSWORD, oauth_query: oauthQuery }
        : { name: "Eval User", email: `eval-${crypto.randomUUID()}@example.com`, password: base64url(crypto.getRandomValues(new Uint8Array(18))), oauth_query: oauthQuery },
    ),
  });
  if (signed.status !== 200) throw new Error(`Sign-in failed: HTTP ${signed.status}. Check EVAL_EMAIL and EVAL_PASSWORD.`);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  let page = await next(signed);

  // A user in several companies picks one: the first, as the select page would offer.
  if (page.pathname === "/select-company") {
    const orgs = (await (await fetch(new URL("/api/auth/organization/list", base), { headers: { cookie } })).json()) as Array<{ id: string }>;
    const q = page.search.slice(1);
    await fetch(new URL("/api/auth/organization/set-active", base), {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie },
      body: JSON.stringify({ organizationId: orgs[0]!.id, oauth_query: q }),
    });
    page = await next(
      await fetch(new URL("/api/auth/oauth2/continue", base), {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: q }),
      }),
    );
  }
  if (page.pathname === "/consent") {
    page = await next(
      await fetch(new URL("/api/auth/oauth2/consent", base), {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie },
        body: JSON.stringify({ accept: true, oauth_query: page.search.slice(1) }),
      }),
    );
  }
  const code = page.searchParams.get("code");
  if (!code) throw new Error(`Expected an authorization code, landed on ${page.pathname}.`);

  const token = await fetch(new URL("/api/auth/oauth2/token", base), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource }),
  });
  if (token.status !== 200) throw new Error(`Token exchange failed: HTTP ${token.status}`);
  return ((await token.json()) as { access_token: string }).access_token;
}

async function listTools(url: string, token: string): Promise<ListedTool[]> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "0.1.0" },
        },
      },
    }),
  });
  const text = await response.text();
  // The reply is JSON, or one SSE "data:" line.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const reply = JSON.parse(json) as { result?: { tools: ListedTool[] }; error?: { message: string } };
  if (!reply.result) throw new Error(`tools/list failed: ${reply.error?.message ?? `HTTP ${response.status}`}`);
  return reply.result.tools;
}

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

const all = (JSON.parse(readFileSync("evals/prompts.json", "utf8")) as { prompts: Prompt[] }).prompts.slice(0, limit);
const url = mcpUrl();
const base = new URL(url).origin;

console.log(`Signing in to ${base} ...`);
const token = await signIn(base);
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
writeFileSync(`evals/results/automated-${date}.md`, report);
console.log(report);
process.exit(outcomes.every((o) => o.toolOk) ? 0 : 1);
