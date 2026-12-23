/**
 * The Arabic catalogue's tools (docs/i18n.md):
 *
 *   npm run i18n                      how much is translated, per screen
 *   npm run i18n -- todo <path>       the texts of screens under web/src/<path> still in English, numbered
 *                                     (`todo server/` for what the server answers; add those to the part `server`)
 *   npm run i18n -- add <part> <file> adds "number|Arabic" lines answering the last `todo` to web/src/i18n/ar/<part>.json
 *   npm run i18n -- sync              copies sentences the server and a screen share into the part `server`
 *   npm run i18n -- check             fails on a broken translation (test: server/test/i18n.test.ts runs the same)
 *   npm run i18n -- clean             drops translations of texts no screen shows any more
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findMessages, type Message } from "../web/i18n/messages.ts";
import { readSources } from "../web/i18n/plugin.ts";
import { readServerTexts } from "../web/i18n/server-texts.ts";
import { parseMessage } from "../web/src/i18n/parse.ts";

export const SRC = resolve(import.meta.dirname, "../web/src");
const SERVER = resolve(import.meta.dirname, "../server/src");
const AR = join(SRC, "i18n/ar");

/** Texts that look the same in Arabic: names of products and standards, codes, examples of what to type. */
const SAME = /^(https?:\S+|\S+@\S+\.\S+|[A-Z0-9][A-Z0-9 .+/:-]*|[\d\s:.,%+-]+|(\{\d+(:s)?\}|[^A-Za-z])*[a-zA-Z]?)$/;

export function screenTexts() {
  const { files, identity } = readSources(SRC);
  const out = new Map<string, { files: string[]; message: Message }>();
  for (const f of files) {
    const r = findMessages(f.code, f.name, identity);
    for (const m of [...r.messages, ...r.kept.map((k) => ({ ...k, values: [] }))]) {
      const e = out.get(m.key);
      if (e) { if (!e.files.includes(f.name)) e.files.push(f.name); } else out.set(m.key, { files: [f.name], message: m });
    }
  }
  // What the server says is looked up at run time, so it is all in one part: `todo server/`, then `add server <file>`.
  for (const [key, from] of readServerTexts(SERVER)) {
    const e = out.get(key);
    if (e) e.files.push(...from); else out.set(key, { files: from, message: { key, start: 0, values: [] } });
  }
  return out;
}

export function catalogue() {
  const parts: Record<string, Record<string, string>> = {};
  for (const f of readdirSync(AR).filter((x) => x.endsWith(".json")).sort()) parts[f.slice(0, -5)] = JSON.parse(readFileSync(join(AR, f), "utf8"));
  return parts;
}

const holes = (s: string) => [...s.matchAll(/\{(\d+)(:s)?(?:\}|, plural)/g)].map((m) => ({ n: m[1]!, ending: !!m[2] }));

/** What is wrong with the catalogue; an English text without a translation is not a fault, it shows in English. */
export function problems(): string[] {
  const out: string[] = [];
  const seen = new Map<string, string>();
  const parts = catalogue();
  for (const [part, texts] of Object.entries(parts).sort(([a], [b]) => Number(a === "server") - Number(b === "server"))) {
    for (const [key, ar] of Object.entries(texts)) {
      const at = `${part}.json: "${key.slice(0, 70)}"`;
      if (seen.has(key) && !(part === "server" && ar === parts[seen.get(key)!]![key])) out.push(`${at} is also in ${seen.get(key)}.json`);
      seen.set(key, part);
      if (!ar.trim()) out.push(`${at} is empty`);
      try { parseMessage(ar); } catch (e) { out.push(`${at}: ${(e as Error).message}`); }
      const have = new Set(holes(ar).map((h) => h.n));
      const want = holes(key);
      // An English ending can also be a word of its own ("trunk is" / "trunks are"); an Arabic plural covers it.
      const plural = ar.includes(", plural,");
      // The server's templates do not say which value is an ending ("record{2}"), and zod's own words are not for readers.
      const optional = (n: string) => part === "server" && (key.startsWith("Invalid input") || new RegExp(`[a-z]\\{${n}\\}`).test(key));
      for (const h of want) if (!h.ending && !plural && !have.has(h.n) && !optional(h.n)) out.push(`${at} lost {${h.n}}`);
      for (const n of have) if (!want.some((h) => h.n === n)) out.push(`${at} has {${n}}, which the English does not`);
      if (want.length === 0 && /[?؟]$/.test(key) !== /[?؟]$/.test(ar) && /\?$/.test(key)) out.push(`${at} lost its question mark`);
    }
  }
  for (const key of patternsMissing(parts)) out.push(`server.json lacks "${key}", which a screen also shows: run \`npm run i18n -- sync\``);
  return out;
}

/** An answer with a name or number in it is found by its pattern, so the part `server` holds those even when a screen has them too. */
const patternsMissing = (parts: Record<string, Record<string, string>>) =>
  [...readServerTexts(SERVER).keys()].filter((k) => k.includes("{0}") && !(k in (parts.server ?? {})) && Object.values(parts).some((p) => k in p));

const TODO = join(tmpdir(), "zc-i18n-todo.json");
const save = (part: string, texts: Record<string, string>) =>
  writeFileSync(join(AR, `${part}.json`), JSON.stringify(Object.fromEntries(Object.entries(texts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1) + "\n");

function main([cmd = "status", ...args]: string[]) {
  const texts = screenTexts();
  const parts = catalogue();
  const done = new Set(Object.values(parts).flatMap((p) => Object.keys(p)));
  const missing = [...texts].filter(([k]) => !done.has(k) && !SAME.test(k));
  if (cmd === "status") {
    const per = new Map<string, [number, number]>();
    for (const [k, v] of texts) for (const f of v.files) {
      const e = per.get(f) ?? [0, 0];
      e[1]++;
      if (done.has(k) || SAME.test(k)) e[0]++;
      per.set(f, e);
    }
    for (const [f, [d, n]] of [...per].sort()) if (args.includes("--all") || d < n) console.log(`${String(Math.floor((d / n) * 100)).padStart(4)}%  ${String(n - d).padStart(4)} left  ${f}`);
    console.log(`${texts.size - missing.length} of ${texts.size} texts are translated; ${missing.length} still show in English.`);
  } else if (cmd === "todo") {
    const list = missing.filter(([, v]) => args.some((a) => v.files.some((f) => f.startsWith(a))));
    writeFileSync(TODO, JSON.stringify(list.map(([k]) => k)));
    list.forEach(([k, v], i) => console.log(`${i}|${k.replace(/\n/g, "\\n")}${v.message.values.length ? `   «${v.message.values.join("; ").slice(0, 90)}»` : ""}`));
  } else if (cmd === "add") {
    const keys = JSON.parse(readFileSync(TODO, "utf8")) as string[];
    const [part, file] = args as [string, string];
    const into = existsSync(join(AR, `${part}.json`)) ? parts[part]! : {};
    let n = 0;
    for (const line of readFileSync(file, "utf8").split("\n").filter((l) => l.trim())) {
      const m = /^(\d+)\|(.*)$/.exec(line);
      const key = m && keys[Number(m[1])];
      if (!m || key === undefined) throw new Error(`not an answer to the last todo: ${line}`);
      // "=" keeps the English (a product name, an example)
      into[key] = m[2] === "=" ? key : m[2]!.replace(/\\n/g, "\n");
      n++;
    }
    save(part, into);
    console.log(`${n} texts in ${part}.json`);
  } else if (cmd === "clean") {
    for (const [part, p] of Object.entries(parts)) {
      const kept = Object.fromEntries(Object.entries(p).filter(([k]) => texts.has(k) || part === "extra"));
      if (Object.keys(kept).length !== Object.keys(p).length) { save(part, kept); console.log(`${part}.json: ${Object.keys(p).length - Object.keys(kept).length} dropped`); }
    }
  } else if (cmd === "sync") {
    const server = parts.server ?? {};
    for (const k of patternsMissing(parts)) server[k] = Object.values(parts).find((p) => k in p)![k]!;
    save("server", server);
  } else if (cmd !== "check") throw new Error(`unknown command ${cmd}`);
  const bad = problems();
  if (bad.length) { console.error(bad.join("\n")); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) main(process.argv.slice(2));
