// Step 17: automated eval. Har prompt Claude API ko bhejta hai, hamara deployed MCP server MCP connector se
// juda hua, aur dekhta hai Claude ne PEHLA kaun sa tool chuna aur kin arguments ke saath. Nateeja
// evals/results/automated-<date>.md (table) aur .json mein.
//
//   npm run evals                         -> sab 30 prompts
//   npm run evals -- --only=E01,E07       -> sirf yeh
//
// Zaroori (.dev.vars ya shell, kabhi commit nahi):
//   ANTHROPIC_API_KEY   Claude API key (ya `ant auth login` profile). Har run ke kuch cents lagte hain.
//   EVAL_EMAIL, EVAL_PASSWORD   ek ALAG eval account jis ki company `npm run seed` se bhari ho. Asli users nahi.
//   EVAL_MCP_URL        server ka /mcp URL (default: is step ka live Worker).
// Mitane wale tools (clear_draft, remove_member) sirf confirmation tak pohanchte hain: server pehle poochta hai
// aur eval kabhi confirm nahi karta. create_order jaise likhne wale prompts eval company mein asli order banate hain.
import Anthropic from "@anthropic-ai/sdk";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const here = import.meta.dirname;
const MODEL = "claude-opus-5-5";
const SERVER = "supplyloop";

type EvalPrompt = { id: string; role: string; prompt: string; expectedTool: string | null; expectedArgs: Record<string, unknown>; widget: string | null };
type Row = EvalPrompt & { calledTool: string | null; calledArgs: unknown; toolOk: boolean; argsOk: boolean; pass: boolean; note: string };

/** .dev.vars ki KEY=value lines (shell ki values pehle). */
async function loadDevVars() {
  try {
    for (const line of (await readFile(join(here, "..", ".dev.vars"), "utf8")).split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  } catch {
    // .dev.vars na ho to sirf shell
  }
}

// ───── Token: wahi OAuth flow jo Claude connector jodte waqt chalata hai (DCR, PKCE, sign-in, consent) ─────
const b64u = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(bytes)).toString("base64url");

async function getToken(mcpUrl: string, email: string, password: string): Promise<string> {
  const base = new URL(mcpUrl).origin;
  const REDIRECT = "https://eval.invalid/callback";
  const jar = new Map<string, string>();
  const req = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", base);
    headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(new URL(path, base), { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  const post = async (path: string, body: unknown) => {
    const res = await req(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(data)}`);
    return data;
  };
  const signedQuery = (url: string) => {
    const p = new URL(url, base).searchParams;
    const names = new Set(p.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of p) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
    return out.toString();
  };

  const client = await post("/api/auth/oauth2/register", {
    client_name: "SupplyLoop eval runner",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    response_type: "code", client_id: String(client.client_id), redirect_uri: REDIRECT, scope: "openid profile email",
    code_challenge: challenge, code_challenge_method: "S256", state: "eval", resource: mcpUrl,
  });
  const start = await req(`/api/auth/oauth2/authorize?${q}`);
  const loginUrl = start.headers.get("location") ?? String(((await start.json()) as { url?: string }).url);
  let next = (await post("/api/auth/sign-in/email", { email, password, oauth_query: signedQuery(loginUrl) })) as { url: string };
  if (new URL(next.url, base).pathname === "/choose-company") {
    next = (await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(next.url) })) as { url: string };
  }
  if (new URL(next.url, base).pathname === "/consent") {
    next = (await post("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(next.url) })) as { url: string };
  }
  const code = new URL(next.url, base).searchParams.get("code");
  if (!code) throw new Error("Sign-in did not return an authorization code. Check EVAL_EMAIL and EVAL_PASSWORD.");
  const tokenRes = await fetch(new URL("/api/auth/oauth2/token", base), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: String(client.client_id), code_verifier: verifier, resource: mcpUrl }),
  });
  const token = ((await tokenRes.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error(`Token request failed (${tokenRes.status}).`);
  return token;
}

// ───── Grading ─────

/** Expected arguments ka har key wahi value (strings: case aur faltu spaces ki parwah nahi). */
function argsMatch(expected: Record<string, unknown>, actual: unknown): boolean {
  if (!actual || typeof actual !== "object") return Object.keys(expected).length === 0;
  const a = actual as Record<string, unknown>;
  return Object.entries(expected).every(([k, v]) =>
    typeof v === "string" && typeof a[k] === "string" ? (a[k] as string).trim().toLowerCase() === v.toLowerCase() : JSON.stringify(a[k]) === JSON.stringify(v),
  );
}

async function runOne(client: Anthropic, mcpUrl: string, token: string, p: EvalPrompt): Promise<Row> {
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "low" },
    // Server-side fallback: agar model kisi safety category par mana kare to API khud doosre model par chalata hai.
    betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system:
      "You are SupplyLoop, the purchasing, shipment and installation assistant of a solar and AC distributor. Today is 2026-12-02 (Pakistan). Use the supplyloop tools to answer. Never confirm destructive actions on the user's behalf.",
    mcp_servers: [{ type: "url", url: mcpUrl, name: SERVER, authorization_token: token }],
    tools: [{ type: "mcp_toolset", mcp_server_name: SERVER }],
    messages: [{ role: "user", content: p.prompt }],
  });
  if (res.stop_reason === "refusal") {
    return { ...p, calledTool: null, calledArgs: null, toolOk: p.expectedTool === null, argsOk: true, pass: p.expectedTool === null, note: "refusal" };
  }
  const first = res.content.find((b) => b.type === "mcp_tool_use");
  const calledTool = first?.type === "mcp_tool_use" ? first.name : null;
  const calledArgs = first?.type === "mcp_tool_use" ? first.input : null;
  const toolOk = calledTool === p.expectedTool;
  const argsOk = p.expectedTool === null ? true : argsMatch(p.expectedArgs, calledArgs);
  const others = res.content.filter((b) => b.type === "mcp_tool_use").length - (first ? 1 : 0);
  return { ...p, calledTool, calledArgs, toolOk, argsOk, pass: toolOk && argsOk, note: others ? `+${others} more call(s)` : "" };
}

function table(rows: Row[], when: string, mcpUrl: string): string {
  const passed = rows.filter((r) => r.pass).length;
  const cell = (s: unknown) => String(s ?? "—").replace(/\|/g, "\\|");
  return [
    `# Automated eval run (${when})`,
    "",
    `Model \`${MODEL}\` through the Claude API's MCP connector, server \`${mcpUrl}\`. **${passed}/${rows.length} passed** (right first tool and expected arguments).`,
    "",
    "| ID | Role | Prompt | Expected tool | Called tool | Args | Widget | Result |",
    "|---|---|---|---|---|---|---|---|",
    ...rows.map((r) =>
      `| ${r.id} | ${r.role} | ${cell(r.prompt)} | ${cell(r.expectedTool ?? "(none)")} | ${cell(r.calledTool ?? "(none)")} | ${r.argsOk ? "✅" : "❌"} | ${cell(r.widget ? r.widget.replace("ui://supplyloop/", "") : "")} | ${r.pass ? "✅ pass" : "❌ fail"}${r.note ? ` (${cell(r.note)})` : ""} |`,
    ),
    "",
  ].join("\n");
}

await loadDevVars();
const mcpUrl =
  process.argv.find((a) => a.startsWith("--url="))?.slice(6) ?? process.env.EVAL_MCP_URL ?? "https://supplyloop.awaismudasir10.workers.dev/mcp";
// Step 18: CI ise staging par chalata hai, aur pass rate is se kam ho to release rok deta hai.
const minPassRate = Number(process.argv.find((a) => a.startsWith("--min-pass-rate="))?.slice(16) ?? "1");
const { EVAL_EMAIL, EVAL_PASSWORD } = process.env;
if (!EVAL_EMAIL || !EVAL_PASSWORD) {
  console.error("Set EVAL_EMAIL and EVAL_PASSWORD (a separate eval account) in .dev.vars or the shell.");
  process.exit(1);
}
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
const all = (JSON.parse(await readFile(join(here, "..", "evals", "prompts.json"), "utf8")) as { prompts: EvalPrompt[] }).prompts;
const prompts = only ? all.filter((p) => only.includes(p.id)) : all;

const token = await getToken(mcpUrl, EVAL_EMAIL, EVAL_PASSWORD);
const client = new Anthropic();
const rows: Row[] = [];
for (const p of prompts) {
  try {
    const row = await runOne(client, mcpUrl, token, p);
    rows.push(row);
    console.log(`${row.pass ? "PASS" : "FAIL"} ${p.id} expected=${p.expectedTool ?? "(none)"} called=${row.calledTool ?? "(none)"}`);
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) console.error(`${p.id}: rate limited, try again later`);
    else if (err instanceof Anthropic.APIError) console.error(`${p.id}: API error ${err.status}`);
    else console.error(`${p.id}: ${(err as Error).message}`);
    rows.push({ ...p, calledTool: null, calledArgs: null, toolOk: false, argsOk: false, pass: false, note: "request failed" });
  }
}
const when = new Date().toISOString().slice(0, 10);
const dir = join(here, "..", "evals", "results");
await mkdir(dir, { recursive: true });
await writeFile(join(dir, `automated-${when}.md`), table(rows, when, mcpUrl));
await writeFile(join(dir, `automated-${when}.json`), JSON.stringify(rows, null, 2) + "\n");
const passed = rows.filter((r) => r.pass).length;
console.log(`\n${passed}/${rows.length} passed. Results in evals/results/automated-${when}.md`);
const rate = rows.length ? passed / rows.length : 0;
console.log(`Pass rate ${(rate * 100).toFixed(0)}% (minimum ${(minPassRate * 100).toFixed(0)}%).`);
process.exit(rate >= minPassRate ? 0 : 1);
