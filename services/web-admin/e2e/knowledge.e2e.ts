/**
 * Knowledge base page (build plan P2-08). Serves dist/web with an in-memory stand-in for conv-intel's
 * knowledge API (services/conv-intel/openapi.yaml: same routes, same rules the page shows) and checks:
 *   - the AI agents page links to it, and the table shows documents with status, reading state and set;
 *   - an admin uploads a file as a draft (raw body, details in the address), opens it, sees its sections
 *     with citations and publishes it; an old .doc file is refused before upload; a web page and a written
 *     article are added; a document is deleted after a confirmation;
 *   - knowledge sets: a new set for one AI agent, and the default set cannot be deleted;
 *   - "Try a search" sends the question with the chosen audience and shows cited results;
 *   - a supervisor sees the same screen read-only;
 *   - axe (WCAG 2.1 A/AA) on the page, an open document and the add dialog, light and dark, 320/768/1440 px,
 *     no sideways scroll.
 *
 *   npm run build && npx tsx e2e/knowledge.e2e.ts
 */
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
type Page = import("playwright").Page;
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const me = (roles: string[], name: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000" + (roles.includes("tenant_admin") ? "01" : "02"), tenant_id: TID, email: "kb@northwind.demo", display_name: name, roles, sip_subscriber_id: null, extension: "2001" },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

// ---- in-memory knowledge base ----
interface KSet { id: string; name: string; description: string; all_agents: boolean; copilot: boolean; is_default: boolean; agent_ids: string[]; created_at: string; updated_at: string }
interface Sec { id: string; ord: number; heading: string; content: string; page: number | null; lang: string; embedded: boolean; citation: string }
interface Doc {
  id: string; collection_id: string; title: string; source_kind: string; format: string; file_name: string | null; source_url: string | null; size_bytes: number;
  lang: string; tags: string[]; content_chars: number; status: "draft" | "published" | "archived"; index_status: string; index_error: string | null; section_count: number;
  embedding_model: string | null; indexed_at: string | null; version: number; article_id: string | null; created_by: string | null; updated_by: string | null;
  published_by: string | null; published_at: string | null; created_at: string; updated_at: string; sections: Sec[];
}
let seq = 0;
const uid = () => `00000000-0000-4000-9000-${String(++seq).padStart(12, "0")}`;
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
let sets: KSet[] = [];
let docs: Doc[] = [];
const uploads: Array<{ query: Record<string, string>; type: string; bytes: number }> = [];
const searches: Array<Record<string, string>> = [];
const savedSets: unknown[] = [];

function sectionsOf(title: string, text: string, lang: string): Sec[] {
  const parts = text.split(/^## /m).map((p) => p.trim()).filter(Boolean);
  return parts.map((p, i) => {
    const [head, ...rest] = p.split("\n");
    const heading = rest.length ? head!.replace(/^#+\s*/, "") : "";
    const content = rest.length ? rest.join("\n").trim() : head!;
    return { id: uid(), ord: i, heading, content, page: null, lang, embedded: true, citation: heading ? `${title} › ${heading}` : title };
  });
}
function mkDoc(o: Partial<Doc> & { title: string; text: string }): Doc {
  const lang = o.lang ?? "en";
  const sections = sectionsOf(o.title, o.text, lang);
  const { text: _t, ...rest } = o;
  return {
    id: uid(), collection_id: sets[0]!.id, source_kind: "upload", format: "markdown", file_name: null, source_url: null, size_bytes: o.text.length, lang, tags: [],
    content_chars: o.text.length, status: "draft", index_status: "ready", index_error: null, section_count: sections.length, embedding_model: "mock-hash-v1-256",
    indexed_at: ago(1), version: 1, article_id: null, created_by: "admin", updated_by: null, published_by: null, published_at: null, created_at: ago(30), updated_at: ago(2),
    sections, ...rest,
  };
}
function reset() {
  seq = 0;
  sets = [
    { id: uid(), name: "General", description: "", all_agents: true, copilot: true, is_default: true, agent_ids: [], created_at: ago(100), updated_at: ago(100) },
    { id: uid(), name: "Sales", description: "Offers and memberships", all_agents: false, copilot: false, is_default: false, agent_ids: ["sales_bot"], created_at: ago(90), updated_at: ago(90) },
  ];
  docs = [
    mkDoc({ title: "Returns and exchanges", text: "## Who can return\nMost items can be returned within 30 days.\n## How to return\nBook a collection in the app.", status: "published", published_at: ago(20), format: "pdf", file_name: "returns.pdf", size_bytes: 48_213, updated_at: ago(3) }),
    mkDoc({ title: "سياسة الاسترداد", text: "## مدة الاسترداد\nيعود المبلغ خلال 5 إلى 10 أيام عمل.", lang: "ar", status: "published", published_at: ago(10), source_kind: "web", format: "html", source_url: "https://help.northwind.example/ar/refunds", updated_at: ago(5) }),
    mkDoc({ title: "Northwind Plus membership", text: "## Benefits\nFree delivery and early sales.", collection_id: sets[1]!.id, format: "docx", file_name: "plus.docx", size_bytes: 20_480, updated_at: ago(8) }),
    mkDoc({ title: "Opening hours", text: "Stores open 10:00 to 22:00 every day.", status: "published", published_at: ago(40), source_kind: "article", format: "text", article_id: uid(), updated_at: ago(12) }),
  ];
  uploads.length = 0; searches.length = 0; savedSets.length = 0;
}
const setRow = (s: KSet) => ({ ...s, documents: docs.filter((d) => d.collection_id === s.id && d.status !== "archived").length, published: docs.filter((d) => d.collection_id === s.id && d.status === "published").length });
const docRow = ({ sections: _s, ...d }: Doc) => ({ ...d, collection_name: sets.find((s) => s.id === d.collection_id)?.name ?? "" });

async function raw(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

function serve(session: () => unknown): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    const query = Object.fromEntries(u.searchParams);
    const json = (status: number, b?: unknown) => (status === 204 ? res.writeHead(204).end() : res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(b)));
    const problem = (status: number, code: string, title: string, detail: string, errors: unknown[] = []) =>
      json(status, { type: `https://zenconnect.dev/errors/${code}`, title, status, detail, errors });
    if (path.startsWith("/api/")) {
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [{ name: "conv-intel", available: true }] });
      if (path === `/api/v1/tenants/${TID}/ai-agents/live`) return json(200, { live: 0, source: "voice-agent", agents: [] });
      if (path === `/api/v1/tenants/${TID}/ai-agents`) {
        return json(200, { items: ["billing_bot", "sales_bot"].map((id, i) => ({ agent_id: id, name: i ? "Sales help" : "Billing help", status: "published", draft_version: null, published_version: 1, updated_at: ago(5), languages: ["en"], profile: null, handoff_queue: "support", tools: 1 })) });
      }
      const base = `/api/v1/svc/conv-intel/tenants/${TID}/knowledge`;
      if (!path.startsWith(base + "/")) return problem(404, "not_found", "Not found", "No such route");
      const isAdmin = (session() as { user: { roles: string[] } }).user.roles.includes("tenant_admin");
      const m = path.slice(base.length + 1).split("/");
      if (m[0] === "collections" && m.length === 1 && req.method === "GET") return json(200, { items: sets.map(setRow) });
      if (m[0] === "collections" && !isAdmin && req.method !== "GET") return problem(403, "forbidden", "Forbidden", "Only company admins change knowledge sets");
      if (m[0] === "collections" && (req.method === "POST" || req.method === "PUT")) {
        const b = JSON.parse((await raw(req)).toString() || "{}") as KSet;
        savedSets.push(b);
        if (sets.some((s) => s.name.toLowerCase() === b.name.toLowerCase() && s.id !== m[1])) return problem(409, "name_taken", "Conflict", "A knowledge set with this name already exists", [{ field: "name", message: "Already used" }]);
        if (m[1]) { const s = sets.find((x) => x.id === m[1])!; Object.assign(s, b, { id: s.id, is_default: s.is_default, updated_at: new Date().toISOString() }); return json(200, setRow(s)); }
        const s: KSet = { ...b, id: uid(), is_default: false, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        sets.push(s);
        return json(201, setRow(s));
      }
      if (m[0] === "collections" && req.method === "DELETE") {
        const s = sets.find((x) => x.id === m[1]);
        if (!s) return problem(404, "not_found", "Not found", "No such knowledge set");
        if (s.is_default || docs.some((d) => d.collection_id === s.id)) return problem(409, "in_use", "Conflict", "Move or delete its documents first");
        sets = sets.filter((x) => x !== s);
        return json(204);
      }
      if (m[0] === "documents" && m.length === 1 && req.method === "GET") {
        let items = docs.filter((d) => (query.status ? d.status === query.status : d.status !== "archived"));
        if (query.collection_id) items = items.filter((d) => d.collection_id === query.collection_id);
        if (query.q) items = items.filter((d) => d.title.toLowerCase().includes(query.q!.toLowerCase()));
        return json(200, { items: items.map(docRow) });
      }
      if (m[0] === "documents" && !isAdmin && req.method !== "GET") return problem(403, "forbidden", "Forbidden", "Only company admins change the knowledge base");
      if (m[0] === "documents" && m.length === 1 && req.method === "POST") {
        const type = String(req.headers["content-type"] ?? "");
        const body = await raw(req);
        if (!type.startsWith("application/json")) {
          uploads.push({ query, type, bytes: body.length });
          const text = body.toString("utf8");
          const title = query.title || text.match(/^# (.+)$/m)?.[1] || query.file_name!.replace(/\.[^.]+$/, "");
          const d = mkDoc({ title, text, file_name: query.file_name, collection_id: query.collection_id, status: query.publish === "true" ? "published" : "draft", size_bytes: body.length, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
          docs.push(d);
          return json(201, docRow(d));
        }
        const b = JSON.parse(body.toString()) as { url?: string; text?: string; title?: string; collection_id: string; publish?: boolean; lang?: string };
        if (b.url && !/^https?:\/\//.test(b.url)) return problem(422, "validation", "Check the address", "Only http and https pages", [{ field: "url", message: "Use an http or https address" }]);
        const d = mkDoc({
          title: b.title || (b.url ? "Delivery times" : "Untitled"), text: b.text ?? "## Delivery\nOrders arrive in 2 to 4 days.", source_kind: b.url ? "web" : "text", format: b.url ? "html" : "markdown",
          source_url: b.url ?? null, collection_id: b.collection_id, status: b.publish ? "published" : "draft", lang: b.lang ?? "en", updated_at: new Date().toISOString(),
        });
        docs.push(d);
        return json(201, docRow(d));
      }
      if (m[0] === "search") {
        searches.push(query);
        const hits = docs.filter((d) => d.status === "published").slice(0, Number(query.limit ?? 5)).map((d, i) => ({
          article_id: d.article_id ?? d.id, document_id: d.id, section_id: d.sections[0]!.id, collection_id: d.collection_id, title: d.title, heading: d.sections[0]!.heading,
          snippet: d.sections[0]!.content, citation: d.sections[0]!.citation, score: Math.round((0.9 - i * 0.2) * 100) / 100, source_url: d.source_url, file_name: d.file_name,
          format: d.format, page: null, lang: d.lang, signals: i === 0 ? { keyword: 1, meaning: 1, similarity: 0.62 } : { fuzzy: 2 },
        }));
        return json(200, { items: hits });
      }
      const d = docs.find((x) => x.id === m[1]);
      if (m[0] === "documents" && !d) return problem(404, "not_found", "Not found", "No such document");
      if (d && m.length === 2 && req.method === "GET") return json(200, { document: docRow(d), sections: d.sections });
      if (d && m.length === 2 && req.method === "PATCH") {
        const b = JSON.parse((await raw(req)).toString()) as { collection_id?: string };
        if (b.collection_id) d.collection_id = b.collection_id;
        return json(200, docRow(d));
      }
      if (d && m.length === 2 && req.method === "DELETE") { docs = docs.filter((x) => x !== d); return json(204); }
      if (d && m[2] === "publish") { d.status = "published"; d.published_at = new Date().toISOString(); d.version++; return json(200, docRow(d)); }
      if (d && m[2] === "unpublish") { d.status = "draft"; return json(200, docRow(d)); }
      if (d && m[2] === "archive") {
        if (d.source_kind === "article") return problem(409, "managed_by_article", "Conflict", "Turn the article off instead");
        d.status = "archived"; return json(200, docRow(d));
      }
      if (d && m[2] === "reindex") { d.index_status = "ready"; return json(200, docRow(d)); }
      return problem(404, "not_found", "Not found", "No such route");
    }
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() })));
}

const failures: string[] = [];
const check = (ok: boolean, what: string, got?: unknown) => {
  if (ok) console.log(`PASS ${what}`);
  else { failures.push(what); console.log(`FAIL ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`); }
};
const rowText = async (page: Page, name: string) => (await page.locator("tr", { hasText: name }).first().innerText().catch(() => "")).replace(/\s+/g, " ");
const until = (page: Page, fn: () => boolean, what: string) => (async () => {
  for (let i = 0; i < 50 && !fn(); i++) await page.waitForTimeout(100);
  return fn() || (console.log(`  (waited for ${what})`), false);
})();
async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: AXE });
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
    return r.violations.map((x) => `${x.id} (${x.nodes.length}): ${(x.nodes as Array<{ html: string }>).map((n) => n.html.slice(0, 140)).join(" | ")}`);
  });
}

let session: unknown = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
reset();
const { url, close } = await serve(() => session);
const browser = await chromium.launch();
try {
  // ---- admin ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + "/ai-agents");
    await page.getByRole("button", { name: "Knowledge base" }).click();
    await page.getByRole("button", { name: "Open Returns and exchanges" }).waitFor();
    check(new URL(page.url()).pathname === "/ai-agents/knowledge", "AI agents page links to the knowledge base", page.url());
    const returns = await rowText(page, "Returns and exchanges");
    check(returns.includes("PDF") && returns.includes("returns.pdf") && returns.includes("Published") && returns.includes("2 sections") && returns.includes("General"),
      "document row: source, file, status, sections, set", returns);
    check((await rowText(page, "Northwind Plus membership")).includes("Draft"), "draft shown as a draft");
    check((await rowText(page, "سياسة الاسترداد")).includes("Web page"), "web page row");

    // Upload a Markdown file as a draft.
    await page.getByRole("button", { name: "Add knowledge" }).first().click();
    const dlg = page.getByRole("dialog");
    await dlg.locator("#kb-file").setInputFiles({ name: "old-guide.doc", mimeType: "application/msword", buffer: Buffer.from("not really") });
    check((await dlg.innerText()).includes("Save it as .docx or PDF") && await dlg.getByRole("button", { name: "Add as draft" }).isDisabled(), "old .doc refused before upload");
    const md = "# Gift cards\n\n## Balance\nCheck the balance in the app.\n\n## Expiry\nGift cards are valid for 3 years.\n";
    await dlg.locator("#kb-file").setInputFiles({ name: "gift-cards.md", mimeType: "text/markdown", buffer: Buffer.from(md) });
    await dlg.getByRole("button", { name: "Add as draft" }).click();
    await until(page, () => uploads.length === 1, "upload");
    const up = uploads[0];
    check(!!up && up.query.file_name === "gift-cards.md" && up.query.publish === "false" && up.query.collection_id === sets[0]!.id && up.type === "text/markdown" && up.bytes === Buffer.byteLength(md),
      "file sent as the raw body, details in the address, draft in the default set", up);
    await page.getByRole("button", { name: "Open Gift cards" }).waitFor();
    check((await rowText(page, "Gift cards")).includes("Draft"), "new upload listed as a draft");

    // Open it: sections with citations; publish.
    await page.getByRole("button", { name: "Open Gift cards" }).click();
    await dlg.getByText("Gift cards › Balance").waitFor();
    check((await dlg.innerText()).includes("Gift cards › Expiry") && (await dlg.innerText()).includes("Not used until it is published"), "document dialog shows cited sections and that drafts are not used");
    const v1 = await axe(page);
    check(v1.length === 0, "axe: open document (admin) has no violations", v1);
    await dlg.getByRole("button", { name: "Publish" }).click();
    await until(page, () => docs.find((d) => d.title === "Gift cards")?.status === "published", "publish");
    check(docs.find((d) => d.title === "Gift cards")?.status === "published", "published from the dialog");
    await page.keyboard.press("Escape");

    // A web page (bad address keeps the button off) and a written article published at once.
    await page.getByRole("button", { name: "Add knowledge" }).first().click();
    await dlg.getByRole("radio", { name: "Web page" }).click();
    await dlg.locator("#kb-url").fill("help.northwind.example/delivery");
    check(await dlg.getByRole("button", { name: "Add as draft" }).isDisabled(), "web page needs an http(s) address");
    await dlg.locator("#kb-url").fill("https://help.northwind.example/delivery");
    await dlg.getByRole("button", { name: "Add as draft" }).click();
    await page.getByRole("button", { name: "Open Delivery times" }).waitFor();
    check((await rowText(page, "Delivery times")).includes("Web page"), "web page added");
    await page.getByRole("button", { name: "Add knowledge" }).first().click();
    await dlg.getByRole("radio", { name: "Write" }).click();
    await dlg.locator("#kb-title").fill("Price match");
    await dlg.locator("#kb-text").fill("## How it works\nShow us a lower price from a UAE store.");
    await dlg.locator("#kb-publish").click();
    await dlg.getByRole("button", { name: "Add and publish" }).click();
    await page.getByRole("button", { name: "Open Price match" }).waitFor();
    check(docs.find((d) => d.title === "Price match")?.status === "published", "written article added and published");

    // Delete asks first.
    await page.getByRole("button", { name: "Actions for Delivery times" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await dlg.getByRole("button", { name: "Delete" }).click();
    await until(page, () => !docs.some((d) => d.title === "Delivery times"), "delete");
    check(!docs.some((d) => d.title === "Delivery times"), "deleted after confirmation");

    // Status filter.
    await page.getByRole("radio", { name: "Drafts" }).click();
    await page.waitForTimeout(300);
    check((await page.getByRole("button", { name: /^Open / }).allInnerTexts()).every((t) => t.includes("Northwind Plus")), "drafts filter shows only drafts", await page.getByRole("button", { name: /^Open / }).allInnerTexts());

    // Knowledge sets: a new one for one AI agent.
    await page.getByRole("tab", { name: "Knowledge sets" }).click();
    await page.getByText("Default for new documents").waitFor();
    check(!(await page.getByRole("button", { name: "Delete General" }).count()), "default set cannot be deleted");
    check((await page.locator("li", { hasText: "Sales" }).first().innerText()).includes("Sales help"), "set card names its AI agents", await page.locator("li", { hasText: "Sales" }).first().innerText());
    await page.getByRole("button", { name: "New knowledge set" }).click();
    await dlg.locator("#ks-name").fill("Billing");
    await dlg.getByRole("checkbox", { name: /Billing help/ }).check();
    await dlg.getByRole("button", { name: "Save" }).click();
    await page.locator("li", { hasText: "Billing" }).first().waitFor();
    const saved = savedSets.at(-1) as KSet | undefined;
    check(saved?.name === "Billing" && JSON.stringify(saved.agent_ids) === '["billing_bot"]' && saved.all_agents === false, "new set saved for the chosen AI agent", saved);

    // Try a search as one AI agent.
    await page.getByRole("tab", { name: "Try a search" }).click();
    await page.locator("#kb-q").fill("كم يوم ياخذ الاسترداد؟");
    await page.locator("#kb-as").click();
    await page.getByRole("option", { name: "Billing help" }).click();
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByRole("list", { name: "Search results" }).waitFor();
    const last = searches.at(-1);
    check(last?.q === "كم يوم ياخذ الاسترداد؟" && last.agent === "billing_bot" && !last.audience, "search sent as the chosen AI agent", last);
    const results = await page.getByRole("list", { name: "Search results" }).innerText();
    check(results.includes("Returns and exchanges › Who can return") && results.includes("Meaning"), "results show citation and why they matched", results);
    check(errors.length === 0, "no page errors (admin)", errors);
    await ctx.close();
  }

  // ---- supervisor: read-only ----
  reset();
  session = me(["agent", "supervisor"], "Sara Supervisor");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(url + "/ai-agents/knowledge");
    await page.getByRole("button", { name: "Open Returns and exchanges" }).waitFor();
    check(!(await page.getByRole("button", { name: "Add knowledge" }).count()) && !(await page.getByRole("button", { name: /^Actions for/ }).count()), "supervisor cannot add or change documents");
    await page.getByRole("button", { name: "Open Returns and exchanges" }).click();
    await page.getByRole("dialog").getByText("Returns and exchanges › How to return").waitFor();
    const buttons = await page.getByRole("dialog").getByRole("button").allInnerTexts();
    check(!buttons.some((b) => /Publish|Archive|Delete|Read again/.test(b)), "supervisor's document dialog has no actions", buttons);
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "Knowledge sets" }).click();
    await page.getByText("Default for new documents").waitFor();
    check(!(await page.getByRole("button", { name: "New knowledge set" }).count()) && !(await page.getByRole("button", { name: /^Edit / }).count()), "supervisor cannot change knowledge sets");
    await ctx.close();
  }

  // ---- axe: page, open document and add dialog, light and dark, three widths ----
  session = me(["agent", "tenant_admin", "supervisor"], "Nadia Admin");
  reset();
  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 768, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      await ctx.addInitScript((t) => { try { localStorage.setItem("zc.theme", t); } catch { /* */ } }, theme);
      const page = await ctx.newPage();
      await page.goto(url + "/ai-agents/knowledge");
      await page.getByRole("button", { name: "Open Returns and exchanges" }).waitFor();
      await page.waitForTimeout(300);
      let v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px documents: no violations`, v);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflow <= 0, `${theme} ${width}px: no sideways scroll`, overflow);
      await page.getByRole("button", { name: "Open Returns and exchanges" }).click();
      await page.getByRole("dialog").getByText("Returns and exchanges › How to return").waitFor();
      await page.waitForTimeout(200);
      v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px document dialog: no violations`, v);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Add knowledge" }).first().click();
      await page.getByRole("dialog").locator("#kb-file").waitFor();
      await page.waitForTimeout(200);
      v = await axe(page);
      check(v.length === 0, `axe ${theme} ${width}px add dialog: no violations`, v);
      await page.keyboard.press("Escape");
      for (const tab of ["Knowledge sets", "Try a search"]) {
        await page.getByRole("tab", { name: tab }).click();
        await page.waitForTimeout(250);
        v = await axe(page);
        check(v.length === 0, `axe ${theme} ${width}px ${tab}: no violations`, v);
        const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(o <= 0, `${theme} ${width}px ${tab}: no sideways scroll`, o);
      }
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  close();
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nALL PASS");
