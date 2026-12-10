import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import reviewSkill from "../../skills/monthly-sales-review/SKILL.md";
import reviewTemplate from "../../skills/monthly-sales-review/references/review-template.md";
import { readSettings } from "../settings";
import { tenantFrom, type WithAuth } from "../tenant";
import { logToolFailure } from "../tool-errors";
import { readPlaybook, renderPlaybookSkill } from "./playbook";

// Skills over MCP (io.modelcontextprotocol/skills, beta). The SDK's
// SkillsExtension implements the protocol for us: skills/list, skills/get,
// reading skill files through resources/read on skill:// URIs, the digests
// and sizes clients use to notice a change, and the capability declaration.
//
// What we decide, in the SkillSource below:
//   - WHICH skills each caller sees: the shared monthly-sales-review for
//     everyone, plus a company-playbook built for the caller's company from
//     the verified token (never from a URI or an argument);
//   - the CACHE SCOPE: private, because the list and the playbook depend on
//     who asks, so no shared cache may hand one company's answer to another.
//
// Both skills have the same URI for every company. There is nothing to
// guess: a company's playbook is reachable only as "your playbook", so a
// user can't ask for someone else's by changing a URI.

const BASE_URI = "skill://";
const SHARED_PATH = "stockroom/monthly-sales-review";
const PLAYBOOK_PATH = "stockroom/company-playbook";

/** The shared skill's files, exactly as they are in skills/monthly-sales-review/. */
const SHARED_FILES: Record<string, string> = {
  "SKILL.md": reviewSkill,
  "references/review-template.md": reviewTemplate,
};

interface Catalog {
  skills: Skill[];
  /** Every file URI this caller may read, with its text. */
  files: Map<string, string>;
}

async function addSkill(catalog: Catalog, path: string, files: Record<string, string>): Promise<void> {
  // skillEntry checks the frontmatter (name = folder name, description set)
  // and computes each file's sha256 digest and size.
  catalog.skills.push(await skillEntry(path, files, { baseUri: BASE_URI }));
  for (const [file, text] of Object.entries(files)) catalog.files.set(`${BASE_URI}${path}/${file}`, text);
}

/**
 * The skills of the caller's company, built for this request only. Nothing is
 * kept between requests: a playbook change shows up on the next call.
 */
async function catalogFor(ctx: WithAuth): Promise<Catalog> {
  tenantFrom(ctx); // Throws if /mcp wasn't behind the auth guard: never serve skills to nobody.
  const catalog: Catalog = { skills: [], files: new Map() };
  await addSkill(catalog, SHARED_PATH, SHARED_FILES);
  try {
    const [playbook, { settings }] = await Promise.all([readPlaybook(ctx), readSettings(ctx)]);
    await addSkill(catalog, PLAYBOOK_PATH, { "SKILL.md": renderPlaybookSkill(playbook, settings.currency) });
  } catch (error) {
    // The database is unreachable: list the shared skill only, rather than
    // fail the whole list or serve a stale or empty playbook as if it were real.
    logToolFailure("skills:company-playbook", error, ctx);
  }
  return catalog;
}

const source: SkillSource = {
  async list(_params, ctx) {
    return { skills: (await catalogFor(ctx)).skills };
  },
  async get(uri, ctx) {
    return (await catalogFor(ctx)).skills.find((skill) => skill.uri === uri);
  },
  async read(uri, ctx) {
    const text = (await catalogFor(ctx)).files.get(uri);
    return text === undefined ? undefined : { text, mimeType: "text/markdown" };
  },
};

/**
 * Adds the skills to one request's server. Built per request like the server
 * itself; the extension holds no caller data, only the source above, which
 * reads the caller from each request's context.
 */
export function registerSkills(server: McpServer): void {
  new SkillsExtension({ source, baseUri: BASE_URI, cacheHint: { ttlMs: 0, cacheScope: "private" } }).attach(server);
}
