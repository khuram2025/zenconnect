// Builds the extension into dist/ (load it with chrome://extensions -> Load unpacked).
//   node scripts/build.mjs          production build -> dist/
//   node scripts/build.mjs --test   end-to-end test build -> dist-test/ (host access granted up
//                                   front, so the test does not need to click Chrome's permission prompt)
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const test = process.argv.includes("--test");
const out = join(root, test ? "dist-test" : "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const entries = {
  "service-worker": "src/background/service-worker.ts",
  offscreen: "src/offscreen/offscreen.ts",
  popup: "src/popup/popup.tsx",
  content: "src/content/content.ts",
  mic: "src/mic/mic.ts",
};

await build({
  absWorkingDir: root,
  entryPoints: entries,
  outdir: out,
  bundle: true,
  format: "iife",
  target: ["chrome116"],
  minify: !test,
  sourcemap: test ? "inline" : false,
  legalComments: "none",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": JSON.stringify(test ? "development" : "production") },
  logLevel: "warning",
});

for (const f of ["src/popup/popup.html", "src/popup/popup.css", "src/offscreen/offscreen.html", "src/mic/mic.html", "src/content/content.css"]) {
  cpSync(join(root, f), join(out, f.split("/").pop()));
}
cpSync(join(root, "src/static/icons"), join(out, "icons"), { recursive: true });

const manifest = JSON.parse(readFileSync(join(root, "src/static/manifest.json"), "utf8"));
manifest.version = pkg.version;
if (test) {
  manifest.name = "ZenConnect (test build)";
  manifest.host_permissions = ["<all_urls>"];
}
writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`built ${manifest.name} ${manifest.version} -> ${out}`);
