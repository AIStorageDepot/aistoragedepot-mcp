#!/usr/bin/env node
// AIStorageDepot MCP server.
//
// Exposes the signed-in user's library to any MCP-aware AI client (Claude Desktop,
// Cursor, Cline, Windsurf, …) over stdio:
//   • Prompts   — prompt-format items, with their [fields] surfaced as prompt arguments.
//   • Resources — every item (rules, docs, skills, configs, prompts) readable by URI.
//   • Tools     — search_library(query) and get_item(id).
//   • Skills    — Skill items, as MCP skills (Skills over MCP), for clients that load them.
//
// Auth + target are configured via env:
//   AISD_TOKEN     (required)  a token from AIStorageDepot → Settings → API tokens.
//   AISD_BASE_URL  (optional)  defaults to https://www.aistoragedepot.com.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const BASE_URL = (process.env.AISD_BASE_URL || "https://www.aistoragedepot.com").replace(/\/+$/, "");

// CLI mode: `npx -y @aistoragedepot/mcp pull` syncs the library to native slash-command files, then
// exits. The brief settle delay lets undici finish closing its sockets (Connection: close)
// before process.exit — a hard exit mid-teardown trips a libuv assert on Windows (Node 24)
// that prints a scary-but-harmless message after the sync succeeds.
if (process.argv[2] === "pull") {
  const { pull } = await import("./pull.mjs");
  let code = 0;
  try {
    await pull({ BASE_URL, argv: process.argv.slice(3) });
  } catch (err) {
    console.error(err?.message || err);
    code = 1;
  }
  await new Promise((r) => setTimeout(r, 50));
  process.exit(code);
}

const TOKEN = process.env.AISD_TOKEN;

// No token → ANONYMOUS "sample mode": a thin JSON-RPC proxy to the hosted /api/mcp endpoint with NO
// Authorization header, which serves ONLY the free public curated library. With a token, every handler
// keeps its existing REST behavior against the signed-in user's own libraries — unchanged.
const ANON = !TOKEN;
if (ANON) {
  console.error(
    "AISD: no AISD_TOKEN set — serving the free public AIStorageDepot library sample. Using it means you accept the Terms at https://www.aistoragedepot.com/terms. Sign in for your own & team library.",
  );
}

// ANON transport: forward one JSON-RPC call to the hosted MCP endpoint (no auth header) and return its
// result, throwing on a JSON-RPC error so the SDK surfaces the message. Used by every handler in ANON
// mode; never called when a token is present.
let rpcId = 0;
async function rpc(method, params = {}) {
  const res = await fetch(`${BASE_URL}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`AIStorageDepot /api/mcp → HTTP ${res.status}`);
  }
  if (data?.error) throw new Error(data.error.message || `AIStorageDepot MCP error ${data.error.code}`);
  return data?.result;
}

// TOKEN mode, Skills over MCP only: the same forwarding WITH the user's token. The skill catalog — and its
// rule that the closest library wins (personal, then team, then company) — lives in ONE place, the server;
// this package just relays it. Errors keep their JSON-RPC code so the SDK passes it on (e.g. -32602).
async function authRpc(method, params = {}) {
  const res = await fetch(`${BASE_URL}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (res.status === 401) throw new Error("AIStorageDepot rejected the token (401) — check AISD_TOKEN.");
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`AIStorageDepot /api/mcp → HTTP ${res.status}`);
  }
  if (data?.error) {
    const e = new Error(data.error.message || `AIStorageDepot MCP error ${data.error.code}`);
    e.code = data.error.code;
    throw e;
  }
  return data?.result;
}

// The server's skill catalog. A server that predates skills (self-hosted before 1.0.18) answers -32601:
// that means "no skills", not an error. Cached briefly, like the library snapshot.
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const NO_SKILLS = { resultType: "complete", skills: [], ttlMs: 0, cacheScope: "private" };
let skillsCache = { at: 0, result: null };
async function skillsList() {
  if (skillsCache.result && Date.now() - skillsCache.at < 30_000) return skillsCache.result;
  let result;
  try {
    result = await authRpc("skills/list");
  } catch (e) {
    if (e.code !== -32601) throw e;
    result = NO_SKILLS;
  }
  skillsCache = { at: Date.now(), result };
  return result;
}

async function api(path) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" },
  });
  if (res.status === 401) throw new Error("AIStorageDepot rejected the token (401) — check AISD_TOKEN.");
  if (!res.ok) {
    // Surface the server's own message when it sends one (e.g. the free-plan
    // monthly pull limit returns 402 with an upgrade note) instead of a bare code.
    const detail = await res.json().then((d) => d?.error).catch(() => null);
    throw new Error(detail || `AIStorageDepot ${path} → HTTP ${res.status}`);
  }
  return res.json();
}

// Library snapshot, cached briefly so a burst of list/read calls hits the API once.
let cache = { at: 0, workspaces: [], items: [] };
async function snapshot() {
  if (cache.items.length && Date.now() - cache.at < 30_000) return cache;
  const workspaces = await api("/api/workspaces");
  // Fetch every workspace's library in parallel — the sequential loop was the slow part.
  const libs = await Promise.all(
    workspaces.map((ws) =>
      api(`/api/library?workspace=${encodeURIComponent(ws.id)}`).catch(() => ({ items: [] })),
    ),
  );
  const items = libs.flatMap((lib) => lib.items || []);
  cache = { at: Date.now(), workspaces, items };
  return cache;
}

// --- mapping helpers ---
const slug = (s) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "item";

const mimeFor = (it) => (it.type?.format === "json" ? "application/json" : "text/markdown");

// Stable, unique prompt name per item. On a title collision the LIBRARY NAME breaks the tie
// (code-review-pw-team beats code-review-4f2a); an id suffix is the last resort (two same-titled
// items in the same library). First occurrence keeps the clean name — items arrive
// personal-library-first, so your own copy wins it. Rebuilt deterministically from the snapshot
// so ListPrompts and GetPrompt agree.
function indexByName(items, wsNames) {
  const used = new Set();
  const byName = new Map();
  for (const it of items) {
    let name = slug(it.title);
    if (used.has(name)) {
      const ws = wsNames?.get(it.workspaceId);
      const withWs = ws ? slug(`${it.title} ${ws}`) : "";
      name = withWs && !used.has(withWs) ? withWs : `${name}-${it.id.slice(-4)}`;
    }
    while (used.has(name)) name = `${name}-${it.id.slice(-4)}`;
    used.add(name);
    byName.set(name, it);
  }
  return byName;
}

// Which items appear as slash-commands: STRICTLY the ones the user marked "/" in the app
// (item.slash — any type; prompts keep their [field] arguments, other types insert their
// content as zero-argument commands). The mark is the user's own curation, so it applies
// across every library they belong to. Servers/APIs that predate the flag simply return no
// `slash` field → an empty menu, matching the app's strict opt-in model.
// (AISD_WORKSPACES, which used to scope the automatic all-prompts menu, is retired — kept
// harmless if still set.)
function scopedPromptIndex(cache) {
  const wsNames = new Map(cache.workspaces.map((w) => [w.id, w.name]));
  return indexByName(cache.items.filter((it) => it.slash === true), wsNames);
}

// MCP argument names should be simple identifiers; map them back to the original
// "[placeholder]" text so we can substitute into the body.
function argMap(placeholders) {
  const m = new Map();
  const used = new Set();
  for (const p of placeholders || []) {
    let a = slug(p).replace(/-/g, "_");
    while (used.has(a)) a += "_";
    used.add(a);
    m.set(a, p);
  }
  return m;
}

// A field token: [ name ] with an optional ` = default`. Mirrors the monorepo's placeholders.ts.
const FIELD_RE = /\[([A-Za-z0-9 ]+)(?:=([^\]]*))?\]/g;
// Substitute by field name: a supplied value → the token's own default → the literal token.
function resolveFields(body, values) {
  return String(body).replace(FIELD_RE, (whole, rawName, rawDefault) => {
    const name = rawName.trim();
    if (!name) return whole;
    const v = values[name];
    if (v != null && String(v).trim() !== "") return String(v);
    const def = rawDefault != null ? rawDefault.trim() : "";
    return def.length > 0 ? def : whole;
  });
}
function fillBody(body, placeholders, args) {
  const values = {};
  for (const [argName, original] of argMap(placeholders)) {
    const val = args?.[argName];
    if (val != null && val !== "") values[original] = val;
  }
  return resolveFields(body, values); // also applies each [Field = default] when its arg is omitted
}

// Header prepended to TEMPLATE items (prompt-format, has [fields]) wherever the raw body is
// served — get_item / resources/read. The prompts surface announces `required` arguments, but an
// agent reaching the same item through the TOOLS surface gets bare text with no signal that it's
// a fill-in-the-blanks form, so it uses it as-is. One block = scannable field list + instruction.
function templateHeader(it) {
  const isTemplate = (it.type?.format === "prompt" || (it.placeholders?.length ?? 0) > 0) && (it.placeholders?.length ?? 0) > 0;
  if (!isTemplate) return "";
  const req = new Set(it.requiredFields ?? []);
  const defs = it.fieldDefaults ?? {};
  const fields = it.placeholders
    .map((p) => (defs[p] != null ? `[${p}] (default: ${defs[p]})` : `[${p}]${req.has(p) ? " (required)" : ""}`))
    .join(" · ");
  return (
    `[Template — collect values before use]\n` +
    `This is a fill-in-the-blanks template, not finished content. Fields: ${fields}.\n` +
    `Ask the user for any required value they haven't provided, substitute every [field], then use the result. The template follows the --- line.\n` +
    `---\n`
  );
}

// Heads-up prepended wherever a STALE COPY's content is served (get_item / resources/read /
// prompts/get): the tracked source moved past the version this copy was made from and the user
// didn't skip it. "" when up to date, skipped, or not a copy (updateAvailable comes computed
// from the API; older servers simply never send it).
function updateNotice(it) {
  if (!it.updateAvailable) return "";
  const where = it.sourceWorkspaceName ? ` in "${it.sourceWorkspaceName}"` : "";
  const vs = it.sourceVersion != null && it.sourceCurrentVersion != null ? ` (you have v${it.sourceVersion}; it's at v${it.sourceCurrentVersion})` : "";
  return (
    `[Heads up — a newer version of "${it.title}" exists]\n` +
    `This is a copy, and its original${where} has moved ahead${vs}. ` +
    `Tell the user: they can open AIStorageDepot to review and get the latest, or skip this version to silence this notice. The content follows the --- line.\n` +
    `---\n`
  );
}

// Short flag for list descriptions so a stale copy is visible in the slash menu / picker.
function updateFlag(it) {
  if (!it.updateAvailable) return "";
  return it.sourceCurrentVersion != null ? ` ⬆ newer version available (v${it.sourceCurrentVersion})` : " ⬆ newer version available";
}

// Which MCP arg-names are required (their [placeholder] was marked required by the author).
function requiredArgNames(placeholders, requiredFields = [], defaults = {}) {
  const req = new Set(requiredFields);
  const out = new Set();
  // A field with a declared default is optional — the default is used when the arg is omitted.
  for (const [argName, original] of argMap(placeholders)) if (req.has(original) && !(original in defaults)) out.add(argName);
  return out;
}

// A "stop and ask first" instruction for any required field missing from the args — prepended to the
// prompt so even clients that ignore `required` don't run half-blank. "" when nothing's missing.
function missingRequiredPreamble(placeholders, requiredFields = [], args = {}, defaults = {}) {
  const req = new Set(requiredFields);
  const missing = [];
  for (const [argName, original] of argMap(placeholders)) {
    if (!req.has(original)) continue;
    if (original in defaults) continue; // a declared default satisfies the requirement
    const v = args?.[argName];
    if (v == null || v === "") missing.push(original);
  }
  if (!missing.length) return "";
  const list = missing.map((f) => `[${f}]`).join(", ");
  const one = missing.length === 1;
  return (
    `⚠ Before doing anything else, ask me for a value for ${one ? "this field" : "these fields"}: ${list}. ` +
    `Do not explore, run, generate, or take any action until I answer. Then substitute my ${one ? "answer" : "answers"} ` +
    `for ${one ? "that field" : "those fields"} and carry out the prompt below.\n\n`
  );
}

// "aisd" (2026-07-12): some clients namespace slash commands by the server name —
// /aisd:command beats typing /aistoragedepot:command. (Users who registered the
// server under another key keep their own prefix; this is the self-reported name.)
// Connect-time guidance. Sample mode: using the free public sample means accepting the Terms. Token mode
// (mirrors the hosted server): WHEN to check the library — tool descriptions only say how — which is what
// lets a model reach for it without being told "use the aisd server". Token mode also declares Skills
// over MCP; the skills themselves come from the server (see authRpc).
const ANON_INSTRUCTIONS =
  "Free public AIStorageDepot sample — no account required. Using it means you accept the Terms at https://www.aistoragedepot.com/terms. Create a free account at https://www.aistoragedepot.com for your own & team library.";
const INSTRUCTIONS =
  "AIStorageDepot holds this user's own library of prompts, rules, skills, docs and templates, across their personal, team and company libraries. Check it before writing something from scratch: when the user mentions a saved or named prompt, rule, template or skill, refers to how they or their team usually do something, or asks for a task their library may already cover, call search_library with one or two distinctive words, then get_item to read the best match. When the same item exists in several libraries, use the closest copy: personal before team before company. Skill items are also offered as skills, and items the user marked \"/\" as prompts (slash commands). If an item is a fill-in template, ask the user for any missing [fields] before using it.";
const SERVER_INFO = { name: "aisd", version: "1.0.0" };
const CAPABILITIES = { resources: {}, prompts: {}, tools: {}, ...(ANON ? {} : { extensions: { [SKILLS_EXTENSION]: {} } }) };
const server = new Server(SERVER_INFO, { capabilities: CAPABILITIES, instructions: ANON ? ANON_INSTRUCTIONS : INSTRUCTIONS });

// Every handler is registered twice over: with the SDK, for clients that open with `initialize`
// (protocol 2025-11-25 and earlier), and in MODERN, for clients on protocol 2026-07-28 (see the end of
// this file). Same function either way, so both eras get identical answers.
const MODERN = new Map();
function handle(method, schema, fn) {
  server.setRequestHandler(schema, fn);
  MODERN.set(method, fn);
}
// A client's capabilities: per request in the modern era (_meta), from `initialize` in the legacy one.
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const clientCaps = (req) => req?.params?._meta?.[META_CAPS] ?? server.getClientCapabilities();

// ---- Skills over MCP (token mode): relayed from the server, which owns the catalog ----
const SkillsListRequestSchema = z.object({ method: z.literal("skills/list"), params: z.object({}).passthrough().optional() });
const SkillsGetRequestSchema = z.object({ method: z.literal("skills/get"), params: z.object({ uri: z.string() }).passthrough() });
if (!ANON) {
  handle("skills/list", SkillsListRequestSchema, async () => skillsList());
  handle("skills/get", SkillsGetRequestSchema, async (req) => authRpc("skills/get", { uri: req.params.uri }));
}

// If an item includes @aisd:<slug> references, ask the API to inline them for THIS user (access-
// controlled server-side). Only called when the item declares references, so most reads skip it.
async function resolveBody(it) {
  if (!it.references?.length) return it.body;
  try {
    const r = await api(`/api/items/${it.id}/resolved`);
    return typeof r?.body === "string" ? r.body : it.body;
  } catch {
    return it.body;
  }
}

// ---- Resources: every item, readable at aisd://item/<id> ----
handle("resources/list", ListResourcesRequestSchema, async () => {
  if (ANON) return rpc("resources/list");
  const { items, workspaces } = await snapshot();
  const wsNames = new Map(workspaces.map((w) => [w.id, w.name]));
  return {
    resources: items.map((it) => ({
      uri: `aisd://item/${it.id}`,
      name: it.title,
      description: `${it.description ? it.description + " · " : ""}${it.type?.name || "Item"} · in ${wsNames.get(it.workspaceId) ?? "?"}${it.placeholders?.length ? ` · fill-in template (${it.placeholders.length} field${it.placeholders.length === 1 ? "" : "s"})` : ""}${it.tags?.length ? " · " + it.tags.join(", ") : ""}${updateFlag(it)}`,
      mimeType: mimeFor(it),
    })),
  };
});

handle("resources/read", ReadResourceRequestSchema, async (req) => {
  if (ANON) return rpc("resources/read", { uri: req.params.uri });
  const { uri } = req.params;
  // A skill's SKILL.md comes from the server, byte for byte — the client checks it against the digest
  // the catalog published.
  if (uri.startsWith("skill://")) return authRpc("resources/read", { uri });
  const id = uri.replace(/^aisd:\/\/item\//, "");
  const { items } = await snapshot();
  const it = items.find((x) => x.id === id);
  if (!it) throw new Error(`Unknown resource: ${uri}`);
  return { contents: [{ uri, mimeType: mimeFor(it), text: updateNotice(it) + templateHeader(it) + (await resolveBody(it)) }] };
});

// ---- Prompts: prompt-format items, [fields] → arguments ----
handle("prompts/list", ListPromptsRequestSchema, async (req) => {
  if (ANON) return rpc("prompts/list");
  const prompts = [];
  const snap = await snapshot();
  const wsNames = new Map(snap.workspaces.map((w) => [w.id, w.name]));
  // A client that loads skills already offers Skill items (as skills, also callable by name): don't list
  // them a second time as slash commands — but only when the server actually serves skills. Names come
  // from the full index either way, so GetPrompt resolves identically for every client.
  const hideSkills =
    !!clientCaps(req)?.extensions?.[SKILLS_EXTENSION] && ((await skillsList().catch(() => NO_SKILLS)).skills?.length ?? 0) > 0;
  for (const [name, it] of scopedPromptIndex(snap)) {
    if (hideSkills && it.type?.slug === "skill") continue;
    const am = argMap(it.placeholders);
    const req = requiredArgNames(it.placeholders, it.requiredFields, it.fieldDefaults);
    prompts.push({
      name,
      description: it.description
        ? `${it.description}${updateFlag(it)}`
        : `${it.type?.name || "Item"}: “${it.title}” (in ${wsNames.get(it.workspaceId) ?? "?"} · AIStorageDepot)${updateFlag(it)}`,
      arguments: [...am.keys()].map((a) => {
        const orig = am.get(a);
        const def = it.fieldDefaults?.[orig];
        return { name: a, description: `Value for [${orig}]${def != null ? ` (default: ${def})` : ""}`, required: req.has(a) };
      }),
    });
  }
  return { prompts };
});

handle("prompts/get", GetPromptRequestSchema, async (req) => {
  if (ANON) return rpc("prompts/get", { name: req.params.name, arguments: req.params.arguments || {} });
  const it = scopedPromptIndex(await snapshot()).get(req.params.name);
  if (!it) throw new Error(`Unknown prompt: ${req.params.name}`);
  const args = req.params.arguments || {};
  const text = updateNotice(it) + missingRequiredPreamble(it.placeholders, it.requiredFields, args, it.fieldDefaults) + fillBody(await resolveBody(it), it.placeholders, args);
  return {
    description: it.title,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
});

// ---- Tools: search + fetch ----
handle("tools/list", ListToolsRequestSchema, async () => {
  if (ANON) return rpc("tools/list");
  return {
  tools: [
    {
      name: "search_library",
      description:
        "Keyword search over the AIStorageDepot library (prompts, rules, docs, skills, configs, templates). Step 1 of two: search_library finds items, get_item reads them.\n\nReturns a list only — per match: title, item type, source library, and an aisd://item/<id> URI. Bodies are never included; call get_item to read one. Up to 200 matches; no matches returns a plain message, not an error. Where you can read several libraries, the nearest copy ranks first (personal before team/company).\n\nRead-only, no side effects; results are live — always the current saved version. An API token is optional: with one, every library you belong to is searched; without one, a read-only sample of the public prebuilt library. Items you have set inactive are skipped, and the example/welcome libraries are never searched.\n\nUse it whenever you need stored library material and do not already have an id; skip it and call get_item directly when you do. Items marked \"/\" are also offered as MCP prompts (slash commands), so a hit may be one already in your prompt list.\n\nLimits: 120 requests/min per token, 600/min per user (anonymous: 120/min per client IP). Each call draws on a monthly quota (2,500 free, 30,000 on Plus, higher on team plans); past it reads are slowed, never blocked.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Matched as one case-insensitive SUBSTRING — not tokenized keywords, and no wildcards, quoting, or boolean operators — against title, body, category name, and tag name. So \"code review\" matches only text containing that contiguous phrase, and a natural-language question usually matches nothing: use one or two distinctive words, and if nothing comes back retry shorter rather than rephrasing. Under 2 characters returns no results without searching." },
          library: {
            type: "string",
            description:
              'Case-insensitive substring of a library\'s NAME — not an id, and not its contents (e.g. "acme" matches "Acme Platform"; one value can match several). Omit it: searching every library you can read is the default and the right choice unless the user names one. It only narrows scope, never widens it. Without a token there is only the public sample library and this filter has no effect.',
          },
        },
        required: ["query"],
      },
    },
    {
      name: "get_item",
      description:
        "Fetch one library item's full content by its id or aisd://item/<id> URI. Step 2 of two: search_library returns URIs but no bodies, so this is the only way to read an item's text.\n\nReturns a header line — title, item type, version, source library — then the body. Two notices can sit between them, each closing with a --- rule: a fill-in-template header listing the item's [field] placeholders (marking required fields and any defaults), whose values must be collected from the user before the content is used; and a \"newer version exists\" notice when this copy has fallen behind its source. Relay both rather than silently proceeding. Any @aisd:<slug> references in the body arrive already expanded inline.\n\nRead-only, no side effects; reads are live — always the current saved version. An API token is optional: with one you reach every library you belong to; without one, a read-only sample of the public prebuilt library. An unknown or unreachable id returns an error result, not an empty body.\n\nUse it as soon as you hold an id or URI — from search_library, a resource listing, or the user. It resolves exact ids only and cannot search or list, so use search_library to discover. Items marked \"/\" are also exposed as MCP prompts (slash commands).\n\nLimits: 120 requests/min per token, 600/min per user (anonymous: 120/min per client IP). Each call draws on a monthly quota (2,500 free, 30,000 on Plus, higher on team plans); past it reads are slowed, never blocked.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "An item id, or a full aisd://item/<id> URI — the aisd://item/ prefix is stripped for you, so search_library output can be pasted unchanged. Exact match only, one id per call: no titles, slugs, partial ids, wildcards, or comma-separated lists, so fetch N items with N calls. Use only an id returned by search_library, a resource listing, or supplied by the user — ids cannot be derived from titles, and an id outside the libraries you can read resolves as not found." } },
        required: ["id"],
      },
    },
  ],
  };
});

handle("tools/call", CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  if (ANON) return rpc("tools/call", { name, arguments: args || {} });
  try {
    if (name === "search_library") {
      const q = String(args?.query || "").trim();
      if (q.length < 2) return { content: [{ type: "text", text: "Enter at least 2 characters." }] };
      const { workspaces } = await snapshot();
      // Optional library filter — STRICTLY opt-in: omitted/blank means every library
      // (the default). A name matching nothing fails loudly with the real library
      // names; never a silent fallback to everything (mirrors the hosted server).
      const libArg = String(args?.library || "").trim().toLowerCase();
      const scope = libArg ? workspaces.filter((w) => w.name.toLowerCase().includes(libArg)) : workspaces;
      if (libArg && !scope.length) {
        return {
          content: [{ type: "text", text: `No library named like “${String(args.library).trim()}”. Your libraries: ${workspaces.map((w) => w.name).join(", ")}.` }],
        };
      }
      const inScope = libArg ? ` in ${scope.map((w) => `“${w.name}”`).join(", ")}` : "";
      const ids = scope.map((w) => w.id).join(",");
      const results = await api(`/api/search?q=${encodeURIComponent(q)}&workspaces=${encodeURIComponent(ids)}`);
      if (!results.length) return { content: [{ type: "text", text: `No matches for “${q}”${inScope}.` }] };
      // Proximity preference (mirrors the hosted server): when copies of an item coexist,
      // the one "closest" to the user wins — personal beats team beats company beats the
      // examples. The stable sort keeps recency within a shelf, and on a TITLE collision
      // the preference is said out loud — agents follow instructions, not implications.
      const PROXIMITY = { PERSONAL: 0, TEAM: 1, COMPANY: 2, CURATED: 3, WELCOME: 3 };
      results.sort((a, b) => (PROXIMITY[a.workspaceType] ?? 9) - (PROXIMITY[b.workspaceType] ?? 9));
      const titleCount = new Map();
      for (const r of results) {
        const k = r.title.toLowerCase();
        titleCount.set(k, (titleCount.get(k) ?? 0) + 1);
      }
      const seenTitle = new Set();
      const lines = results.map((r) => {
        const k = r.title.toLowerCase();
        const dup = (titleCount.get(k) ?? 0) > 1;
        const closest = !seenTitle.has(k);
        seenTitle.add(k);
        const hint = dup ? (closest ? "  ← closest copy, prefer this one" : "  (a farther copy of the same title)") : "";
        return `• ${r.title} — ${r.typeName} (in ${r.workspaceName})${hint}  →  aisd://item/${r.id}`;
      });
      return { content: [{ type: "text", text: `${results.length} match(es) for “${q}”${inScope}:\n${lines.join("\n")}` }] };
    }
    if (name === "get_item") {
      const id = String(args?.id || "").replace(/^aisd:\/\/item\//, "");
      const { items, workspaces } = await snapshot();
      const it = items.find((x) => x.id === id);
      if (!it) return { content: [{ type: "text", text: `No item with id ${id}.` }], isError: true };
      // Lead with a human-readable identity (mirrors the hosted server) — a raw id means
      // nothing to the person reading the agent's output. Same bracketed-preamble style
      // as the stale notice, so agents strip it the same way when writing file content.
      const wsName = new Map(workspaces.map((w) => [w.id, w.name]));
      const identity = `[“${it.title}” — ${it.type?.name || "Item"} v${it.version}, from your “${wsName.get(it.workspaceId) ?? "?"}” library]\n\n`;
      return { content: [{ type: "text", text: identity + updateNotice(it) + templateHeader(it) + (await resolveBody(it)) }] };
    }
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
  }
});

// ---- Protocol 2026-07-28 ("modern") over stdio ----
// A modern client opens with server/discover instead of initialize, and every request carries its
// protocol version and capabilities in params._meta. Claude Code probes this way first and reads
// Skills over MCP only from a server that answers the probe: answered with "method not found", it
// falls back to initialize and lists no skills (seen in a traffic capture, 2026-12-07). The SDK
// release this package uses only speaks the legacy era, so modern requests are answered here, by the
// same handlers, and everything else still goes through the SDK untouched.
const MODERN_VERSIONS = ["2026-07-28"];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";
const CACHEABLE = new Set(["server/discover", "tools/list", "prompts/list", "resources/list", "resources/templates/list", "resources/read"]);
MODERN.set("server/discover", async () => ({
  supportedVersions: MODERN_VERSIONS,
  capabilities: CAPABILITIES,
  instructions: ANON ? ANON_INSTRUCTIONS : INSTRUCTIONS,
}));
MODERN.set("ping", async () => ({}));

// What a modern result carries on top of the legacy one: resultType, the server's identity in _meta,
// and caching hints on list/read results (the tool list is the same for everyone; the library is not).
function modernResult(method, result) {
  const r = { ...(result || {}) };
  if (r.resultType === undefined) r.resultType = "complete";
  if (CACHEABLE.has(method) && r.ttlMs === undefined) {
    Object.assign(r, ANON ? { ttlMs: 300_000, cacheScope: "public" } : method === "tools/list" ? { ttlMs: 3_600_000, cacheScope: "public" } : { ttlMs: 60_000, cacheScope: "private" });
  }
  r._meta = { ...(r._meta || {}), [META_SERVER]: SERVER_INFO };
  return r;
}

const isModern = (msg) =>
  !!msg && typeof msg === "object" && typeof msg.method === "string" && typeof msg.params?._meta?.[META_VERSION] === "string";

async function handleModern(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return; // no client notifications are defined in this era
  const reply = (body) => transport.send({ jsonrpc: "2.0", id, ...body });
  const meta = params._meta;
  const version = meta[META_VERSION];
  if (!MODERN_VERSIONS.includes(version)) {
    return reply({ error: { code: -32022, message: "Unsupported protocol version", data: { supported: MODERN_VERSIONS, requested: version } } });
  }
  if (!meta[META_CAPS] || typeof meta[META_CAPS] !== "object") {
    return reply({ error: { code: -32602, message: `Missing required _meta field "${META_CAPS}".` } });
  }
  const fn = MODERN.get(method);
  if (!fn) return reply({ error: { code: -32601, message: `Method not found: ${method}` } });
  try {
    return reply({ result: modernResult(method, await fn({ method, params })) });
  } catch (err) {
    return reply({ error: { code: Number.isSafeInteger(err?.code) ? err.code : -32603, message: err?.message || "Internal error" } });
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
// Route modern requests to handleModern; hand everything else to the SDK exactly as before.
const sdkOnMessage = transport.onmessage;
transport.onmessage = (message, extra) => {
  if (isModern(message)) {
    handleModern(message).catch((err) => console.error(`AISD: modern request failed: ${err?.message || err}`));
    return;
  }
  sdkOnMessage?.(message, extra);
};
console.error(`AIStorageDepot MCP server connected → ${BASE_URL}`);
