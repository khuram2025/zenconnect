// Bundles the main process, the preload and the app's own pages into dist/ with esbuild.
import { build } from "esbuild";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dev = process.argv.includes("--dev");
rmSync(`${root}dist`, { recursive: true, force: true });

const common = { bundle: true, sourcemap: dev ? "inline" : false, minify: false, target: "es2023", logLevel: "warning", legalComments: "none" };

await build({ ...common, entryPoints: [`${root}src/main/main.ts`], outfile: `${root}dist/main/main.js`, platform: "node", format: "cjs", external: ["electron", "electron-updater"] });
await build({ ...common, entryPoints: [`${root}src/preload/preload.ts`], outfile: `${root}dist/preload/preload.js`, platform: "node", format: "cjs", external: ["electron"] });
const pages = readdirSync(`${root}src/renderer`).filter((f) => f.endsWith(".ts") && f !== "common.ts");
await build({ ...common, entryPoints: pages.map((p) => `${root}src/renderer/${p}`), outdir: `${root}dist/renderer`, platform: "browser", format: "iife" });

mkdirSync(`${root}dist/renderer`, { recursive: true });
for (const f of readdirSync(`${root}src/renderer`)) if (/\.(html|css|svg)$/.test(f)) cpSync(`${root}src/renderer/${f}`, `${root}dist/renderer/${f}`);
console.log("built dist/");
