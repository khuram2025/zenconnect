/**
 * Finds the texts people read in a source file and says how to rewrite them so that they are looked up in the
 * Arabic catalogue when the page is shown. Used by the build (plugin.ts) and by the catalogue tools (extract.ts), so
 * the catalogue always lists exactly what the build looks up. How it decides is described in docs/i18n.md.
 */
import { parseAst } from "rolldown/parseAst";

export type Node = { type: string; start: number; end: number; [k: string]: any };

/** With start === end the text is inserted: before what starts there, or (`close`) after what ends there. */
export interface Edit { start: number; end: number; text: string; close?: boolean }
export interface Message { key: string; start: number; /** What each placeholder stands for in the source. */ values: string[] }
/** A text that is also compared or used as a key somewhere, so it must keep its English value in the program. */
export interface Kept { key: string; start: number }
export interface Found { edits: Edit[]; messages: Message[]; kept: Kept[]; uses: Set<string> }

/** Attributes and properties whose value is always shown or read out. */
const TEXT_PROPS = new Set(["title", "placeholder", "aria-label", "ariaLabel", "aria-description", "aria-roledescription", "aria-valuetext", "alt", "label", "description", "hint", "help", "sub", "subtitle", "heading", "message", "note", "empty", "emptyText", "confirmLabel", "cancelLabel", "caption", "tooltip", "blurb", "summary", "tagline", "suffix", "prefix", "unit"]);
/** Attributes and properties that never hold a text for people. */
const NEVER_PROPS = new Set(["className", "class", "id", "type", "name", "value", "defaultValue", "to", "href", "src", "key", "role", "htmlFor", "variant", "size", "side", "align", "tone", "kind", "status", "method", "path", "url", "mode", "color", "fill", "stroke", "d", "viewBox", "transform", "style", "cls", "testid", "autoComplete", "inputMode", "pattern", "accept", "target", "rel", "headers", "queryKey", "code", "lang", "dir", "shortcut", "event", "font", "fontFamily", "sound", "timeZone", "locale", "as", "xmlns", "roles", "icon", "scope", "sort", "order", "op", "field", "metric", "format", "provider", "engine", "voice", "model"]);
/** Calls whose text arguments are data, not words on the screen. */
const NEVER_CALLS = new Set(["ask", "cn", "clsx", "api", "post", "patch", "del", "fetch", "put", "get", "set", "has", "delete", "includes", "startsWith", "endsWith", "indexOf", "lastIndexOf", "split", "replace", "replaceAll", "match", "test", "getItem", "setItem", "removeItem", "addEventListener", "removeEventListener", "querySelector", "querySelectorAll", "getElementById", "closest", "matches", "createElement", "getAttribute", "setAttribute", "removeAttribute", "hasAttribute", "navigate", "RegExp", "Event", "CustomEvent", "KeyboardEvent", "Blob", "File", "URL", "Worker", "getContext", "canPlayType", "isTypeSupported", "tenantPath", "log", "warn", "debug", "lazy", "import", "require", "localeCompare", "toLocaleString", "toLocaleDateString", "toLocaleTimeString", "getPropertyValue", "setProperty", "postMessage", "dispatchEvent", "t", "tx", "raw", "td"]);
const LOCALE_CALLS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);
const LOCALE_CLASSES = new Set(["DateTimeFormat", "NumberFormat", "RelativeTimeFormat", "ListFormat", "DisplayNames"]);
/** `ROLE_LABEL[r]`: always a word to show, also when it is joined to others or put in an option. */
const labelTable = (n: Node) => n.computed && unwrap(n.object).type === "Identifier" && /^[A-Z][A-Z0-9_]*_(LABELS?|TITLES?|WORDS?|TEXTS?|NAMES?)$/.test(unwrap(n.object).name);
/** `{item.label}` and friends: shows a kept text (see Kept) in the reader's language. */
const DYNAMIC_PROPS = new Set(["label", "hint", "heading", "group"]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", middot: "·", hellip: "…", ndash: "–", mdash: "—", rarr: "→", larr: "←", times: "×", copy: "©", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", bull: "•", minus: "−", ge: "≥", le: "≤" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
  if (e[0] === "#") return String.fromCodePoint(/x/i.test(e[1]!) ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENTITIES[e] ?? all;
});

/** The text React shows for a JSX text: lines trimmed and joined with one space. */
export function jsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  if (lines.length === 1) return decode(raw.replace(/\t/g, " "));
  const kept: string[] = [];
  lines.forEach((l, i) => {
    let s = l.replace(/\t/g, " ");
    if (i > 0) s = s.replace(/^ +/, "");
    if (i < lines.length - 1) s = s.replace(/ +$/, "");
    if (s) kept.push(s);
  });
  return decode(kept.join(" "));
}

const hasWord = (s: string) => /\p{Script=Latin}/u.test(s.replace(/\{\d+(:s)?\}/g, ""));
/** Tailwind-like: every word in lower case and at least one with a dash, colon or bracket. */
const looksLikeClasses = (s: string) => /[-:[\]/]/.test(s) && s.trim().split(/\s+/).every((w) => /^[!\-a-z0-9:[\]().,/_%#&>~*+='"]+$/.test(w)) && /(^|\s)[!a-z[\]&>:]+[-:[]/.test(s);
/** Text in a place that may also hold data: a sentence, or a word with a capital. */
const looksHuman = (s: string) => {
  const x = s.replace(/\{\d+(:s)?\}/g, "").trim();
  if (/^[A-Z]{2,}s$/.test(x)) return true; // plural of an abbreviation, such as IVRs
  if (/^[A-Z][a-z]+ \(\)$/.test(x)) return true; // a tab with its count: "Away ({0})"
  if (!/[A-Za-z]{2}/.test(x) || looksLikeClasses(x)) return false;
  if (/^[A-Z][a-z]+([ ’'-][A-Za-z]|$|[.?!…:,])/.test(x)) return true;
  if (/^[A-Z][a-z]+ [a-z]/.test(s.replace(/\{\d+(:s)?\}|\d[\d.,:]*/g, "").replace(/\s+/g, " "))) return true; // a number between: "In 30 days"
  return /^\W*[A-Z0-9“]/.test(x) && /[A-Za-z]{2,}[^\w]* \S*[A-Za-z]/.test(x) && !/^[A-Z]+ \//.test(x);
};
/** "{0} min", "{0} of {1}", "last {0} days": a number with its unit, wherever it is put together. */
const amount = (s: string) => /\{\d+\}/.test(s) && /(^|\s)(of|in|out|min|mins|h|hr|s|sec|ms|days?|hours?|minutes?|seconds?|weeks?|months?|calls?|last|ago|left|more)(\s|$)/.test(s)
  && /^(\{\d+(:s)?\}|of|in|out|min|mins|h|hr|s|sec|ms|days?|hours?|minutes?|seconds?|weeks?|months?|calls?|last|ago|left|more|[\s·,()+–-])+$/.test(s);
const plainWord = (s: string) => /^[a-z0-9_./:#-]+$/.test(s.trim()) && /[_./:#-]|\d/.test(s.trim());

export const isStr = (n: Node | null | undefined): n is Node => !!n && n.type === "Literal" && typeof n.value === "string";
const isTpl0 = (n: Node | null | undefined) => !!n && n.type === "TemplateLiteral" && n.expressions.length === 0;
const strOf = (n: Node): string => (n.type === "TemplateLiteral" ? n.quasis[0].value.cooked : n.value);
const unwrap = (n: Node): Node => (["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"].includes(n.type) ? unwrap(n.expression) : n);
export const calleeName = (n: Node): string => {
  const c = unwrap(n.callee);
  return c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed ? c.property.name : c.type === "ChainExpression" ? calleeName({ ...n, callee: c.expression }) : "";
};
const keyName = (k: Node): string => (k.type === "Identifier" || k.type === "JSXIdentifier" ? k.name : k.type === "Literal" ? String(k.value) : k.type === "JSXNamespacedName" ? `${k.namespace.name}:${k.name.name}` : "");
const isNode = (v: unknown): v is Node => !!v && typeof (v as Node).type === "string" && typeof (v as Node).start === "number";
export function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const k in n) {
    const v = n[k];
    if (Array.isArray(v)) { for (const x of v) if (isNode(x)) out.push(x); } else if (isNode(v)) out.push(v);
  }
  return out;
}
const containsJsx = (n: Node): boolean => n.type === "JSXElement" || n.type === "JSXFragment" || children(n).some(containsJsx);
const suffix = (n: Node): boolean => {
  const c = unwrap(n);
  return c.type === "ConditionalExpression" && [c.consequent, c.alternate].every((x: Node) => isStr(unwrap(x)) && /^[a-z]{0,3}$/.test(unwrap(x).value)) && [c.consequent, c.alternate].some((x: Node) => ["s", "es", "ies", "y", ""].includes(unwrap(x).value));
};

export const parse = (code: string, file: string) => parseAst(code, { lang: file.endsWith("x") ? "tsx" : "ts" }, file) as unknown as Node;

/**
 * Texts a file compares with, switches on, uses as an object key or lists in a type. Translating them where they are
 * defined would break the program, so they are translated where they are shown instead.
 */
export function identityTexts(code: string, file: string): Set<string> {
  const out = new Set<string>();
  const add = (n: Node | null | undefined) => { if (n && (isStr(unwrap(n)) || isTpl0(unwrap(n)))) out.add(strOf(unwrap(n))); };
  const walk = (n: Node) => {
    switch (n.type) {
      case "BinaryExpression": if (["===", "!==", "==", "!=", "in"].includes(n.operator)) { add(n.left); add(n.right); } break;
      case "SwitchCase": add(n.test); break;
      case "TSLiteralType": add(n.literal); break;
      case "Property": if (n.key.type === "Literal") add(n.key); break;
      case "MemberExpression": if (n.computed) add(n.property); break;
      case "CallExpression": {
        const c = calleeName(n);
        if (["includes", "has", "indexOf", "startsWith", "endsWith"].includes(c)) {
          for (const a of n.arguments) add(a);
          const o = unwrap(n.callee.object ?? n.callee);
          if (o.type === "ArrayExpression") for (const e of o.elements) add(e);
        }
        break;
      }
    }
    for (const c of children(n)) walk(c);
  };
  walk(parse(code, file));
  return out;
}

/** The declarations after an `@i18n-keep` comment: their texts are sent or stored in English, and shown with td(). */
function keptRanges(program: Node, code: string): [number, number][] {
  const marks = [...code.matchAll(/@i18n-keep\b/g)].map((m) => m.index);
  if (!marks.length) return [];
  const all: Node[] = [];
  const walk = (n: Node) => { if (n.type === "VariableDeclaration") all.push(n); children(n).forEach(walk); };
  walk(program);
  all.sort((a, b) => a.start - b.start);
  return marks.flatMap((at) => all.find((n) => n.start > at) ?? []).map((n) => [n.start, n.end]);
}

type Ctx = "text" | "maybe" | "never";

export function findMessages(code: string, file: string, identity: Set<string>): Found {
  const found: Found = { edits: [], messages: [], kept: [], uses: new Set() };
  if (code.includes("@i18n-ignore-file")) return found;
  const src = (n: Node) => code.slice(n.start, n.end);
  const q = JSON.stringify;
  const edit = (start: number, end: number, text: string, close = false) => found.edits.push({ start, end, text, close });
  const use = (f: string) => (found.uses.add(f), f);

  /** Replaces one literal; `wrap` for a JSX attribute value, which needs braces. */
  const literal = (n: Node, wrap = false) => {
    const s = strOf(n);
    const key = s.trim();
    found.messages.push({ key, start: n.start, values: [] });
    const lead = s.slice(0, s.indexOf(key)), tail = s.slice(s.indexOf(key) + key.length);
    let call = `${use("_t")}(${q(key)})`;
    if (lead) call = `${q(lead)}+${call}`;
    if (tail) call = `${call}+${q(tail)}`;
    if (lead || tail) call = `(${call})`;
    edit(n.start, n.end, wrap ? `{${call}}` : call);
  };

  /** Replaces a run of texts and values with one message with numbered placeholders. */
  const run = (start: number, end: number, parts: (string | { n: Node; from: number; to: number; s?: boolean })[], fn: "_t" | "_x", braces: boolean) => {
    let key = "", i = 0;
    const values: { n: Node; from: number; to: number }[] = [];
    for (const p of parts) {
      if (typeof p === "string") key += p;
      else { key += `{${i++}${p.s ? ":s" : ""}}`; values.push(p); }
    }
    const lead = /^\s*/.exec(key)![0], tail = /\s*$/.exec(key.slice(lead.length))![0];
    key = key.slice(lead.length, key.length - tail.length);
    found.messages.push({ key, start, values: values.map((v) => src(v.n).replace(/\s+/g, " ").slice(0, 60)) });
    const open = `${lead ? `${q(lead)}+` : ""}${use(fn)}(${q(key)}`, close = `)${tail ? `+${q(tail)}` : ""}`;
    // `" " + element` would print [object Object]: outer spaces of a JSX run become their own children.
    const o = braces ? `${lead ? `{${q(lead)}}` : ""}{${use(fn)}(${q(key)}` : `(${open}`;
    const c = braces ? `)}${tail ? `{${q(tail)}}` : ""}` : `${close})`;
    if (!values.length) return edit(start, end, `${o}${c}`);
    let at = start;
    values.forEach((v, k) => { edit(at, v.from, k === 0 ? `${o}, ` : ", "); at = v.to; });
    edit(at, end, c, true);
  };

  const wantsText = (s: string, ctx: Ctx, n: Node): boolean => {
    if (ctx === "never" || !s.trim()) return false;
    const key = s.trim();
    if (keep.some(([from, to]) => n.start >= from && n.end <= to)) {
      if (looksHuman(s)) found.kept.push({ key, start: n.start });
      return false;
    }
    if (ctx === "text") return hasWord(key) && !plainWord(key) && !looksLikeClasses(key);
    if (!looksHuman(s) && !amount(s)) return false;
    if (identity.has(s) || identity.has(key)) { found.kept.push({ key, start: n.start }); return false; }
    return true;
  };

  /** "a" + b + "c" as parts, or null when it holds no text. */
  const concat = (n: Node): Node[] | null => {
    const flat = (x: Node): Node[] => (x.type === "BinaryExpression" && x.operator === "+" ? [...flat(x.left), x.right] : [x]);
    const parts = flat(n);
    return parts.some((p) => isStr(p) || p.type === "TemplateLiteral") ? parts : null;
  };

  const locale = (n: Node, arg: Node | undefined) => {
    if (arg && isStr(arg) && ["en", "en-GB", "en-US"].includes(arg.value)) edit(arg.start, arg.end, `${use("_loc")}(${q(arg.value)})`);
    else if (!arg) edit(n.end - 1, n.end, `${use("_loc")}())`);
    else if (arg.type === "Identifier" && arg.name === "undefined" || arg.type === "ArrayExpression" && !arg.elements.length) edit(arg.start, arg.end, `${use("_loc")}()`);
  };

  const visit = (n: Node | null | undefined, ctx: Ctx): void => {
    if (!n) return;
    switch (n.type) {
      case "ImportDeclaration": case "ExportAllDeclaration": case "TSTypeAliasDeclaration": case "TSInterfaceDeclaration": case "TSTypeAnnotation": case "TSTypeParameterInstantiation": case "TSTypeParameterDeclaration": case "TSEnumDeclaration": case "TSLiteralType":
        return;
      case "ExpressionStatement":
        return visit(n.expression, "never");
      case "Literal":
        if (isStr(n) && wantsText(n.value, ctx, n)) literal(n);
        return;
      case "TemplateLiteral": {
        const text = n.quasis.map((x: Node, i: number) => x.value.cooked + (i < n.expressions.length ? `{${i}}` : "")).join("");
        if (n.expressions.length === 0) { if (wantsText(text, ctx, n)) literal(n); return; }
        // A template is data unless it is shown (text) or reads like a sentence.
        if (wantsText(text, ctx, n) && (ctx === "text" ? /[A-Za-z]{2}/.test(text) || / [A-Za-z]|[A-Za-z] /.test(text) : true)) {
          const parts: any[] = [];
          n.quasis.forEach((x: Node, i: number) => {
            if (x.value.cooked) parts.push(x.value.cooked);
            const e = n.expressions[i];
            if (e) parts.push({ n: e, from: e.start, to: e.end, s: suffix(e) });
          });
          run(n.start, n.end, parts, "_t", false);
          for (const e of n.expressions) if (!suffix(e)) visit(e, "text");
        } else for (const e of n.expressions) visit(e, ctx === "text" ? "text" : "never"); // `${on ? "On" : "Off"} · ${n}`
        return;
      }
      case "BinaryExpression": {
        const parts = n.operator === "+" ? concat(n) : null;
        if (!parts) { visit(n.left, "never"); visit(n.right, "never"); return; }
        const text = parts.map((p, i) => (isStr(p) ? p.value : `{${i}}`)).join("");
        if (parts.some((p) => p.type === "TemplateLiteral") || !wantsText(text, ctx, n) || (ctx === "text" && !/[A-Za-z]{2}/.test(text))) {
          for (const p of parts) visit(p, ctx === "never" ? "never" : isStr(p) ? "never" : ctx);
          return;
        }
        // Values before the first text are added up first, as the program does: 1 + 2 + " calls".
        const first = parts.findIndex(isStr);
        const out: any[] = [];
        if (first > 0) {
          let sum: Node = n;
          for (let i = parts.length; i > first; i--) sum = sum.left;
          out.push({ n: sum, from: sum.start, to: sum.end });
        }
        for (const p of parts.slice(first)) out.push(isStr(p) ? p.value : { n: p, from: p.start, to: p.end, s: suffix(p) });
        run(n.start, n.end, out, "_t", false);
        for (const p of parts) if (!isStr(p) && !suffix(p)) visit(p, "text");
        return;
      }
      case "ConditionalExpression":
        visit(n.test, "never"); visit(n.consequent, ctx); visit(n.alternate, ctx); return;
      case "LogicalExpression":
        visit(n.left, n.operator === "&&" ? "never" : ctx); visit(n.right, ctx); return;
      case "UnaryExpression": case "UpdateExpression": case "AwaitExpression": case "SpreadElement": case "YieldExpression":
        return visit(n.argument, n.type === "SpreadElement" ? ctx : "never");
      case "ArrayExpression":
        for (const e of n.elements) visit(e, ctx === "never" ? "never" : ctx); return;
      case "ObjectExpression":
        for (const p of n.properties) {
          if (p.type !== "Property") { visit(p, "maybe"); continue; }
          if (p.computed) visit(p.key, "never");
          const k = keyName(p.key);
          visit(p.value, NEVER_PROPS.has(k) || k.startsWith("data-") ? (isStr(p.value) || p.value.type === "TemplateLiteral" ? "never" : "maybe") : TEXT_PROPS.has(k) && ctx !== "never" ? "maybe" : ctx === "text" ? "maybe" : ctx);
        }
        return;
      case "VariableDeclarator":
        return visit(n.init, "maybe");
      case "AssignmentExpression":
        visit(n.left, "never"); return visit(n.right, "maybe");
      case "AssignmentPattern":
        visit(n.left, "never"); return visit(n.right, "maybe");
      case "ReturnStatement":
        return visit(n.argument, "maybe");
      case "ArrowFunctionExpression":
        for (const p of n.params) visit(p, "never");
        return visit(n.body, n.body.type === "BlockStatement" ? "never" : ctx === "text" ? "text" : "maybe");
      case "FunctionExpression": case "FunctionDeclaration":
        for (const p of n.params) visit(p, "never");
        return visit(n.body, "never");
      case "PropertyDefinition":
        return visit(n.value, "maybe");
      case "SwitchCase":
        for (const s of n.consequent) visit(s, "never"); return;
      case "SwitchStatement": case "IfStatement": case "WhileStatement": case "ThrowStatement":
        for (const c of children(n)) visit(c, n.type === "ThrowStatement" ? "maybe" : "never"); return;
      case "NewExpression": case "CallExpression": {
        const name = calleeName(n);
        if (n.type === "CallExpression" && LOCALE_CALLS.has(name)) { visit(n.callee, "never"); locale(n, n.arguments[0]); return; }
        if (LOCALE_CLASSES.has(name)) { locale(n, n.arguments[0]); return; }
        const over = unwrap(n.callee).type === "MemberExpression" ? unwrap(unwrap(n.callee).object) : null;
        // {["First do this", "Then that"].map((step) => <li>{step}</li>)}
        if (ctx !== "never" && name === "map" && over?.type === "ArrayExpression") visit(over, "maybe");
        else visit(n.callee, "never");
        if (["t", "tx"].includes(name) && isStr(n.arguments[0])) { found.messages.push({ key: n.arguments[0].value, start: n.start, values: n.arguments.slice(1).map((a: Node) => src(a).slice(0, 60)) }); for (const a of n.arguments.slice(1)) visit(a, "never"); return; }
        const quiet = NEVER_CALLS.has(name);
        for (const a of n.arguments) {
          const u = unwrap(a);
          const fn = u.type === "ArrowFunctionExpression" || u.type === "FunctionExpression";
          visit(a, fn && ctx === "text" && ["map", "flatMap"].includes(name) ? "text" : quiet && !fn ? (u.type === "ObjectExpression" || containsJsx(u) ? "maybe" : "never") : "maybe");
        }
        return;
      }
      case "MemberExpression":
        visit(n.object, n.computed && ctx !== "never" ? "maybe" : ["join", "filter", "concat"].includes(n.property?.name) ? "maybe" : "never");
        if (n.computed) visit(n.property, "never");
        if (ctx === "text" && (n.computed ? unwrap(n.object).type === "Identifier" && /^[A-Z][A-Z0-9_]+$/.test(unwrap(n.object).name) || unwrap(n.object).type === "ObjectExpression" : DYNAMIC_PROPS.has(n.property.name)) || ctx === "maybe" && labelTable(n)) {
          edit(n.start, n.start, `${use("_d")}(`); edit(n.end, n.end, ")", true);
        }
        return;
      case "ChainExpression": case "ParenthesizedExpression": case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression":
        return visit(n.expression, ctx);
      case "JSXElement": case "JSXFragment": {
        if (n.type === "JSXElement") {
          for (const a of n.openingElement.attributes) {
            if (a.type === "JSXSpreadAttribute") { visit(a.argument, "never"); continue; }
            if (!a.value) continue;
            const k = keyName(a.name);
            const never = NEVER_PROPS.has(k) || k.startsWith("data-") || k.startsWith("on");
            const c: Ctx = TEXT_PROPS.has(k) ? "text" : never ? "never" : "maybe";
            if (isStr(a.value)) {
              // JSX attribute values are HTML, not JavaScript strings.
              const s = decode(a.value.value);
              if (wantsText(s, c, a.value)) literal({ ...a.value, value: s } as Node, true);
            } else if (a.value.type === "JSXExpressionContainer") visit(a.value.expression, never && ["ArrowFunctionExpression", "ObjectExpression", "ArrayExpression"].includes(a.value.expression.type) ? "maybe" : c);
            else visit(a.value, "never");
          }
          const tag = src(n.openingElement.name);
          if (["code", "kbd", "Kbd", "style", "pre"].includes(tag)) { for (const c of n.children) if (c.type !== "JSXText") visit(c, "never"); return; }
        }
        return jsxChildren(n.children);
      }
      case "JSXExpressionContainer":
        return visit(n.expression, "text");
      default:
        for (const c of children(n)) visit(c, "never");
    }
  };

  const jsxChildren = (kids: Node[]) => {
    // "maybe" text parts: consecutive children from the first to the last text, elements in between as placeholders.
    const items = kids.map((k) => {
      if (k.type === "JSXText") return { k, text: jsxText(k.raw ?? k.value) };
      if (k.type === "JSXExpressionContainer") {
        const e = k.expression;
        if (e.type === "JSXEmptyExpression") return { k, empty: true };
        const u = unwrap(e);
        if (isStr(u) && !u.value.trim()) return { k, text: u.value };
        if (isStr(u)) return { k, text: u.value };
        return { k, value: e, own: containsJsx(e) };
      }
      return { k, value: k, own: true };
    }) as { k: Node; text?: string; empty?: boolean; value?: Node; own?: boolean }[];
    const isWord = (i: (typeof items)[number]) => i.text !== undefined && hasWord(i.text);
    const joins = (i: (typeof items)[number]) => i.text !== undefined || (i.value !== undefined && !i.own) || i.empty;
    let first = items.findIndex(isWord), last = items.length - 1 - [...items].reverse().findIndex(isWord);
    if (first < 0) { for (const k of kids) if (k.type !== "JSXText") visit(k, "text"); return; }
    while (first > 0 && joins(items[first - 1]!)) first--;
    while (last < items.length - 1 && joins(items[last + 1]!)) last++;
    // Outer blanks and comments are not part of the message.
    const blank = (i: (typeof items)[number]) => i.empty || (i.text !== undefined && !i.text.trim());
    while (blank(items[first]!)) first++;
    while (blank(items[last]!)) last--;
    items.forEach((i, x) => { if ((x < first || x > last) && i.k.type !== "JSXText") visit(i.k, "text"); });
    const inside = items.slice(first, last + 1);
    const parts: any[] = [];
    for (const i of inside) {
      if (i.empty || i.text === "") continue;
      if (i.text !== undefined) { parts.push(i.text); continue; }
      const from = i.value!.start, to = i.value!.end;
      parts.push({ n: i.value!, from, to, s: suffix(i.value!) });
      if (!suffix(i.value!)) visit(i.value!, "text");
    }
    run(inside[0]!.k.start, inside[inside.length - 1]!.k.end, parts, parts.some((p) => typeof p !== "string") ? "_x" : "_t", true);
  };

  const program = parse(code, file);
  const keep = keptRanges(program, code);
  visit(program, "never");
  return found;
}
