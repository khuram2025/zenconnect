// Renders the app, tray and badge icons from the console's logo (services/web-admin/web/public/favicon.svg)
// into assets/. Run after changing the logo: npm run icons (needs a Chromium for Playwright;
// set PW_CHROMIUM to its path if Playwright's own browser is not installed). The PNGs are committed.
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const logo = readFileSync(`${here}../../services/web-admin/web/public/favicon.svg`, "utf8");
const inner = logo.replace(/^<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");

const DOTS = { off: "#94a3b8", connecting: "#f59e0b", ready: "#22c55e", failed: "#ef4444", ringing: "#22c55e", call: "#0ea5e9" };

const app = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 36 36">${inner}</svg>`;
const tray = (color, ring) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${inner}
  ${ring ? `<circle cx="24.5" cy="24.5" r="7.5" fill="none" stroke="${color}" stroke-width="1.6" opacity=".9"/>` : ""}
  <circle cx="24.5" cy="24.5" r="6.2" fill="${color}" stroke="#fff" stroke-width="2"/></svg>`;
const badge = (text) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="#ef4444" stroke="#fff" stroke-width="2"/>
  <text x="16" y="21.5" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="${text.length > 1 ? 13 : 17}" fill="#fff">${text}</text></svg>`;

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const page = await browser.newPage();
async function render(svg, size, file) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  writeFileSync(file, await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } }));
}
mkdirSync(`${here}assets/tray`, { recursive: true });
await render(app, 1024, `${here}assets/icon.png`);
await render(app, 256, `${here}assets/icon-256.png`);
for (const [name, color] of Object.entries(DOTS)) {
  await render(tray(color, name === "ringing"), 16, `${here}assets/tray/${name}.png`);
  await render(tray(color, name === "ringing"), 32, `${here}assets/tray/${name}@2x.png`);
}
for (const t of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "9+"]) await render(badge(t), 32, `${here}assets/tray/badge-${t === "9+" ? "many" : t}.png`);
await browser.close();
console.log("icons written to assets/");
