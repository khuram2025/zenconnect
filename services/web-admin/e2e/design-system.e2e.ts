/**
 * Design-system checks (build plan P0-02): the /design-system gallery, which shows every component the
 * deck's screens use, is opened in light and dark at 320, 768 and 1440 px wide.
 *   - axe-core (WCAG 2.1 A and AA rules) must report no violations;
 *   - no horizontal page overflow (only the labelled table region may scroll sideways);
 *   - a full-page screenshot is compared with the baseline in e2e/visual/ (pixelmatch). A change above
 *     MAX_DIFF (default 0.2% of pixels) fails and writes the actual image and a diff next to it.
 *
 *   npm run build && npx tsx e2e/design-system.e2e.ts            check
 *   UPDATE_BASELINE=1 npx tsx e2e/design-system.e2e.ts           write new baselines (review them in git)
 *
 * Serves dist/web itself (no database, no API: the gallery needs neither). OUT=<dir> keeps the images.
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist/web");
const BASE = join(ROOT, "e2e/visual");
const OUT = process.env.OUT ?? join(ROOT, "e2e/visual/.actual");
const UPDATE = process.env.UPDATE_BASELINE === "1";
const MAX_DIFF = Number(process.env.MAX_DIFF ?? 0.002);
const WIDTHS = [320, 768, 1440];
const THEMES = ["light", "dark"] as const;

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm" };

function serve(): Promise<{ url: string; close: () => void }> {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/web is missing: run npm run build first");
  const srv = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    let file = join(DIST, path);
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(DIST, "index.html");
    if (path.startsWith("/api/")) { res.writeHead(401, { "content-type": "application/json" }).end("{}"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() })));
}

const failures: string[] = [];
const fail = (m: string) => { failures.push(m); console.log(`FAIL ${m}`); };

const { url, close } = await serve();
const browser = await chromium.launch();
mkdirSync(OUT, { recursive: true });
try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const name = `design-system-${theme}-${width}`;
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: theme, bypassCSP: true });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${url}/design-system?theme=${theme}`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Design system" }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (errors.length) fail(`${name}: page errors: ${errors.join("; ")}`);

      // Accessibility
      await page.addScriptTag({ content: AXE });
      const axe = await page.evaluate(async () => {
        const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } })
          .axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } });
        return r.violations.map((v) => `${v.id} (${v.impact}) x${v.nodes.length}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`);
      });
      if (axe.length) fail(`${name}: axe: ${axe.join(" | ")}`);

      // No sideways page scroll
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) fail(`${name}: page is ${overflow}px wider than the screen`);

      // Visual regression
      const shot = await page.screenshot({ fullPage: true, animations: "disabled" });
      const basePath = join(BASE, `${name}.png`);
      if (UPDATE || !existsSync(basePath)) {
        mkdirSync(BASE, { recursive: true });
        writeFileSync(basePath, shot);
        console.log(`${UPDATE ? "UPDATED" : "NEW"} baseline ${name}.png`);
      } else {
        const a = PNG.sync.read(readFileSync(basePath));
        const b = PNG.sync.read(shot);
        if (a.width !== b.width) {
          writeFileSync(join(OUT, `${name}.actual.png`), shot);
          fail(`${name}: width changed ${a.width} -> ${b.width}`);
        } else {
          // A browser build with other font metrics can make the page a few pixels taller or shorter:
          // compare the common height and count the rows only one image has as changed.
          const w = a.width, h = Math.min(a.height, b.height);
          const crop = (p: PNG) => p.data.subarray(0, w * h * 4);
          const diff = new PNG({ width: w, height: h });
          const n = pixelmatch(crop(a), crop(b), diff.data, w, h, { threshold: 0.1 }) + Math.abs(a.height - b.height) * w;
          const share = n / (w * Math.max(a.height, b.height));
          if (share > MAX_DIFF) {
            writeFileSync(join(OUT, `${name}.actual.png`), shot);
            writeFileSync(join(OUT, `${name}.diff.png`), PNG.sync.write(diff));
            fail(`${name}: ${(share * 100).toFixed(2)}% of pixels changed (limit ${(MAX_DIFF * 100).toFixed(2)}%)`);
          }
        }
      }
      console.log(`${failures.some((f) => f.startsWith(name)) ? "    " : "PASS"} ${name}: axe ${axe.length} violations, overflow ${Math.max(0, overflow)}px`);
      await ctx.close();
    }
  }

  // Keyboard: the segmented control is one tab stop and arrows change the value.
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto(`${url}/design-system?theme=light`, { waitUntil: "networkidle" });
  const period = page.getByRole("radiogroup", { name: "Period" });
  await period.getByRole("radio", { name: "Today" }).focus();
  await page.keyboard.press("ArrowRight");
  const checked = await period.getByRole("radio", { checked: true }).textContent();
  const focused = await page.evaluate(() => document.activeElement?.textContent);
  if (checked !== "7 days" || focused !== "7 days") fail(`keyboard: segmented control arrow -> checked ${checked}, focus ${focused}`);
  // Sorting announces its order.
  const th = page.getByRole("columnheader", { name: /Service level/ });
  await th.getByRole("button").click();
  const sortAttr = await th.getAttribute("aria-sort");
  if (sortAttr !== "descending") fail(`table: aria-sort after sorting is ${sortAttr}`);
  await ctx.close();
  if (!failures.some((f) => f.startsWith("keyboard") || f.startsWith("table"))) console.log("PASS keyboard and sorting: segmented control arrows, aria-sort");
} finally {
  await browser.close();
  close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nALL PASS");
process.exit(failures.length ? 1 : 0);
