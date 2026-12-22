/**
 * The console's language. Screens are written in English; the build (web/i18n/plugin.ts) turns every text on them into
 * a look-up here, so most screens need no change at all. Use `t()` only where the build cannot see that something is
 * text. See docs/i18n.md.
 *
 * The language is read once, before the first screen loads (boot.ts); changing it reloads the page.
 */
import { createElement, Fragment, type ReactNode } from "react";
import { parseMessage, type Part } from "./parse";

export type Locale = "en" | "ar";
/** `xx` is for testers: English in brackets, laid out from the right, so a text nobody can translate stands out. */
type Mode = Locale | "xx";
export const LOCALES: { id: Locale; name: string }[] = [{ id: "en", name: "English" }, { id: "ar", name: "العربية" }];

const KEY = "zc.lang";
const stored = (): Mode => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "ar" || v === "xx" ? v : "en";
  } catch { return "en"; }
};

let mode: Mode = "en";
let texts: Record<string, string> = {};
let serverKeys: string[] = [];

export const locale = (): Locale => (mode === "en" ? "en" : "ar");
export const direction = (): "ltr" | "rtl" => (mode === "en" ? "ltr" : "rtl");

/** Loads the reader's language and sets the page's direction. Runs before any screen module is loaded. */
export async function startLocale() {
  mode = stored();
  if (mode === "ar") {
    try {
      const ar = await import("./ar");
      texts = ar.default;
      serverKeys = ar.server;
    } catch { mode = "en"; }
  }
  document.documentElement.lang = locale();
  document.documentElement.dir = direction();
}

/** Remembers the choice in this browser and shows the page again in that language. */
export function setLocale(to: Locale) {
  try { localStorage.setItem(KEY, to); } catch { /* the choice lasts for this page only */ }
  window.location.reload();
}

/** For unit tests. */
export function useTexts(m: Mode, t: Record<string, string> = {}, server: string[] = []) { mode = m; texts = t; serverKeys = server; patterns = null; }

// ---- messages ----------------------------------------------------------------------------------------------------

const rules = new Intl.PluralRules("ar");
const asNumber = (v: unknown) => (typeof v === "number" ? v : Number(String(v ?? "").replace(/[^\d.-]/g, "") || NaN));

function fill(parts: Part[], values: readonly unknown[], hash?: unknown): unknown[] {
  const out: unknown[] = [];
  for (const p of parts) {
    if (p === "#") out.push(hash);
    else if (typeof p === "string") out.push(p);
    else if (!p.forms) out.push(values[p.at]);
    else {
      const n = asNumber(values[p.at]);
      const form = p.forms[`=${n}`] ?? p.forms[Number.isNaN(n) ? "other" : rules.select(n)] ?? p.forms.other ?? [];
      out.push(...fill(form, values, values[p.at]));
    }
  }
  return out;
}

const find = (key: string): string | undefined => {
  if (mode === "en") return undefined;
  if (mode === "xx") return `⟦${key}⟧`;
  const hit = texts[key];
  // "Open@@status" holds a second meaning of "Open"; without its own translation the plain one is used.
  return hit ?? (key.includes("@@") ? texts[key.slice(0, key.indexOf("@@"))] : undefined);
};
const plain = (key: string) => (key.includes("@@") ? key.slice(0, key.indexOf("@@")) : key);
const show = (v: unknown) => (v === null || v === undefined || v === false || v === true ? "" : String(v));

/** A text in the reader's language: `t("Calls")`, `t("{0} of {1} calls", done, all)`, `t("Open@@status")`. */
export function t(key: string, ...values: unknown[]): string {
  const s = find(key) ?? plain(key);
  return values.length ? fill(parseMessage(s), values).map(show).join("") : s;
}

/** Used by the build for `text ${value}`: undefined and booleans print as they do in a template. */
export function _t(key: string, ...values: unknown[]): string {
  const s = find(key) ?? key;
  return values.length ? fill(parseMessage(s), values).map(String).join("") : s;
}

/** Names, numbers and addresses keep their own direction inside an Arabic sentence. */
const isolate = (v: string) => (mode !== "en" && /[A-Za-z+@/]/.test(v) ? `\u2068${v}\u2069` : v);

/** Used by the build for a sentence with values or elements in it. */
export function _x(key: string, ...values: ReactNode[]): ReactNode {
  const parts = fill(parseMessage(find(key) ?? key), values);
  if (values.every((v) => v === null || v === undefined || typeof v !== "object")) return parts.map((v) => (typeof v === "string" && values.includes(v) ? isolate(v) : show(v))).join("");
  return createElement(Fragment, null, ...(parts as ReactNode[]));
}

/** Used by the build where a stored label is shown (`{item.label}`): translated when it is one of the console's own. */
export function _d<T>(v: T): T {
  if (mode === "en" || typeof v !== "string") return v;
  return (texts[v] ?? v) as T;
}
/** A text that arrives at run time but belongs to the console (a group name, a status): translated when known. */
export const td = _d;

let patterns: { key: string; re: RegExp }[] | null = null;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What stands in a sentence's gap: "3 lines" and the server's own phrases ("a queue", "Menu 2 is not in the files")
 *  are translated too; a name stays as it is, so only whole phrases in small letters or with enough words of their own count. */
function part(x: string): string {
  if (/^\d+ [a-z]/.test(x) || (/^[a-z]/.test(x) && serverKeys.includes(x))) return fromServer(x);
  const phrase = patterns!.some(({ key, re }) => key.replace(/\{\d+\}/g, "").trim().length >= 12 && re.test(x));
  return phrase ? fromServer(x) : isolate(x);
}

/**
 * A sentence the server wrote (it always writes English): an error, a hint, a set-up step. Translated when the
 * catalogue knows it, also with names and numbers in it: "Room 7002 already exists" is "Room {0} already exists".
 */
export function fromServer<T>(v: T): T {
  if (mode === "en" || typeof v !== "string" || !v) return v;
  if (mode === "xx") return `⟦${v}⟧` as T;
  if (texts[v]) return texts[v] as T;
  const count = /^([\d.,]+) ([a-z].*)$/.exec(v);
  const phrase = count && texts[`{0} ${count[2]}`];
  if (phrase) return fill(parseMessage(phrase), [count[1]]).map(show).join("") as T;
  patterns ??= serverKeys.filter((k) => k.includes("{0}"))
    // The most literal text first, so a general sentence never takes the place of an exact one.
    .sort((a, b) => b.replace(/\{\d+\}/g, "").length - a.replace(/\{\d+\}/g, "").length)
    .map((key) => ({ key, re: new RegExp(`^${key.split(/\{\d+\}/).map(escape).join("([\\s\\S]*?)")}$`) }));
  for (const { key, re } of patterns) {
    const m = re.exec(v);
    if (!m) continue;
    const values: string[] = [];
    [...key.matchAll(/\{(\d+)\}/g)].forEach((h, i) => { values[Number(h[1])] = part(m[i + 1]!); });
    return fill(parseMessage(texts[key]!), values).map(show).join("") as T;
  }
  // "users.csv: It is empty": what it is about, then a sentence of its own.
  const [, about, rest] = /^([^:]+): (.+)$/s.exec(v) ?? [];
  const said = rest && fromServer(rest);
  if (said && said !== rest) return `${isolate(about!)}: ${said}` as T;
  return v;
}

const ARABIC = "ar-SA-u-ca-gregory-nu-latn";
/** The language dates and numbers are written in: Arabic month names, but the digits and calendar used at work. */
export function _loc(asked?: string): string | undefined {
  return mode === "en" ? asked : ARABIC;
}
export const dateLocale = (english = "en-GB") => _loc(english)!;
