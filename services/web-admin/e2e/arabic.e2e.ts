/**
 * The console in Arabic (docs/i18n.md), against a stub server. Checks:
 *   - a new browser starts in English, left to right;
 *   - Account > Language switches to Arabic: page direction, menu on the right, Arabic headings; the choice is kept
 *     after a reload and on the next page;
 *   - Account switches back to English;
 *   - in Arabic no page scrolls sideways at 320/768/1440 px, and there are no page errors.
 *
 *   npm run build && npx tsx e2e/arabic.e2e.ts
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const TID = "4e4f5254-4857-4e44-8000-000000000001";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

const session = () => ({
  user: { id: "00000000-0000-4000-8000-000000000001", tenant_id: TID, email: "admin@northwind.demo", display_name: "Nadia Admin", roles: ["tenant_admin"], sip_subscriber_id: null, extension: null },
  tenants: [{ id: TID, slug: "northwind", name: "Northwind Demo", sip_domain: "northwind.demo", demo: true }],
  site: { deployment: "appliance", company_id: TID, setup_needed: false },
});

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(u.pathname);
    if (path.startsWith("/api/")) {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json" }).end(JSON.stringify(body));
      if (path === "/api/v1/auth/session") return json(200, session());
      if (path === "/api/v1/services") return json(200, { items: [] });
      if (path.endsWith("/users") || path.endsWith("/extensions")) return json(200, { items: [], next_cursor: null, total: 0 });
      return json(404, { type: "about:blank", title: "Not found", status: 404 });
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
const ARABIC = /[\u0600-\u06ff]/;

const { url, close } = await serve();
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const root = () => page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir }));
  const heading = () => page.locator("main h1").first();

  await page.goto(`${url}/account`);
  await heading().waitFor();
  check((await root()).lang === "en" && (await root()).dir === "ltr", "starts in English", await root());

  await page.getByRole("button", { name: "العربية" }).first().click();
  await page.locator("html[dir=rtl]").waitFor();
  await heading().waitFor();
  check((await root()).lang === "ar", "Account switches to Arabic", await root());
  check(ARABIC.test(await heading().innerText()), "the heading is Arabic", await heading().innerText());
  const nav = await page.locator("nav:visible").first().boundingBox();
  check(!!nav && nav.x > 720, "the menu is on the right", nav);

  await page.reload();
  await heading().waitFor();
  check((await root()).dir === "rtl", "Arabic is kept after a reload");
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ["/account", "/help", "/users", "/queues", "/dial-codes"]) {
      await page.goto(url + path);
      await heading().waitFor();
      check(ARABIC.test(await heading().innerText()), `${path} at ${width}px is Arabic`, await heading().innerText());
      const extra = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(extra <= 0, `${path} at ${width}px: no sideways scroll`, extra);
    }
  }

  await page.goto(`${url}/account`);
  await page.getByRole("button", { name: "English" }).first().click();
  await page.locator("html[dir=ltr]").waitFor();
  check((await root()).lang === "en", "Account switches back to English");
  check(errors.length === 0, "no page errors", errors);
} finally {
  await browser.close();
  close();
}
if (failures.length) { console.log(`\n${failures.length} FAILED`); process.exit(1); }
console.log("\nALL PASS");
