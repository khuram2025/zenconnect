import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { findMessages, identityTexts } from "./messages.ts";

export const sourceFiles = (src: string) =>
  (readdirSync(src, { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/")).filter((f) => /\.tsx?$/.test(f) && !f.startsWith("i18n/") && f !== "boot.ts" && !f.endsWith(".d.ts")).sort();

export function readSources(src: string) {
  const files = sourceFiles(src).map((name) => ({ name, code: readFileSync(join(src, name), "utf8") }));
  const identity = new Set<string>();
  for (const f of files) for (const s of identityTexts(f.code, f.name)) identity.add(s);
  return { files, identity };
}

/** Rewrites one source file; null when it shows no text. */
export function rewrite(code: string, name: string, identity: Set<string>): MagicString | null {
  const { edits, uses } = findMessages(code, name, identity);
  if (!uses.size) return null;
  const out = new MagicString(code);
  // Outer texts are found before the ones inside them: outer openings go first, inner closings go first.
  for (const e of edits) {
    if (e.start !== e.end) out.update(e.start, e.end, e.text);
    else if (e.close) out.prependLeft(e.start, e.text);
    else out.appendRight(e.start, e.text);
  }
  out.prepend(`import { ${[...uses].sort().join(", ")} } from "@/i18n"; `);
  return out;
}

/** Every text on the console's screens becomes a look-up in the reader's language (docs/i18n.md). */
export function translateScreens(src: string): Plugin {
  let identity = new Set<string>();
  const root = src.replaceAll("\\", "/").replace(/\/?$/, "/");
  return {
    name: "zc-translate-screens",
    enforce: "pre",
    buildStart() { identity = readSources(src).identity; },
    transform(code, id) {
      const file = id.split("?")[0]!.replaceAll("\\", "/");
      if (!file.startsWith(root) || !/\.tsx?$/.test(file) || id.includes("?raw")) return null;
      const name = file.slice(root.length);
      if (name.startsWith("i18n/") || name === "boot.ts") return null;
      const out = rewrite(code, name, identity);
      return out && { code: out.toString(), map: out.generateMap({ source: id, hires: "boundary" }) };
    },
  };
}
