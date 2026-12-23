/**
 * The texts the server sends for people to read: problem details, field errors and labels in its answers. The server
 * always writes English; the console translates what it recognises when the answer arrives (`fromServer` in src/i18n).
 */
import { fromServer } from "@/i18n";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { calleeName, children, isStr, parse, type Node } from "./messages.ts";

/** Calls whose text arguments are shown to the reader, by position. */
const CALLS = new Map<string, number[]>(Object.entries({ badRequest: [0], forbidden: [0], conflict: [1], fail: [0, 1, 2], Problem: [2, 3], FileError: [0], min: [1], max: [1], length: [1], regex: [1], refine: [1], gt: [1], gte: [1], lt: [1], lte: [1], int: [0], item: [1, 3], push: [0, 1], verdict: [1], email: [0], uuid: [0], nonempty: [0] }));
const PROPS = new Set(["message", "detail", "title", "hint", "label", "description", "reason", "note", "error", "summary", "warning", "text", "name"]);

/** Texts and templates in an expression: `a ? "x" : \`y ${z}\`` holds two. */
function texts(n: Node | undefined, code: string, out: string[]): void {
  if (!n) return;
  if (isStr(n)) out.push(n.value);
  else if (n.type === "TemplateLiteral") out.push(n.quasis.map((q: Node, i: number) => q.value.cooked + (i < n.expressions.length ? `{${i}}` : "")).join(""));
  else if (n.type === "ConditionalExpression") { texts(n.consequent, code, out); texts(n.alternate, code, out); }
  else if (n.type === "LogicalExpression") { texts(n.left, code, out); texts(n.right, code, out); }
  else if (n.type === "BinaryExpression" && n.operator === "+") {
    let key = "", i = 0;
    const add = (x: Node): void => {
      if (x.type === "BinaryExpression" && x.operator === "+") { add(x.left); add(x.right); }
      else if (isStr(x)) key += x.value;
      else if (x.type === "TemplateLiteral") x.quasis.forEach((q: Node, k: number) => { key += q.value.cooked + (k < x.expressions.length ? `{${i++}}` : ""); });
      else key += `{${i++}}`;
    };
    add(n);
    out.push(key);
  } else if (n.type === "ArrayExpression") n.elements.forEach((e: Node) => texts(e, code, out));
  else if (n.type === "ParenthesizedExpression" || n.type.startsWith("TS")) texts(n.expression, code, out);
}

/** A sentence for a person, not a code, a query or a header. */
const sentence = (s: string) => /^[A-Z“"{][^\n]*$/.test(s) && /[a-z]{2,}/.test(s) && (/\s/.test(s.replace(/\{\d+\}/g, "").trim()) || /^[A-Z][a-z]{3,}$/.test(s)) && !/^(NOT|EXISTS|SELECT|INSERT|UPDATE|DELETE|WITH|Bearer) /.test(s);

export function serverTexts(code: string, file: string): string[] {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.type === "CallExpression" || n.type === "NewExpression") {
      const name = calleeName(n);
      for (const i of CALLS.get(name) ?? []) texts(n.arguments[i], code, out);
      if (name === "notFound" && n.arguments[0]) { const w: string[] = []; texts(n.arguments[0], code, w); out.push(...w.map((x) => `${x} not found`)); }
    } else if (n.type === "Property" && PROPS.has(n.key.name ?? n.key.value)) texts(n.value, code, out);
    // const KIND_LABEL = { carrier: "SIP carrier", … }
    else if (n.type === "VariableDeclarator" && /^[A-Z][A-Z_]+$/.test(n.id.name ?? "") && n.init) {
      const o = n.init.type.startsWith("TS") ? n.init.expression : n.init;
      if (o.type === "ObjectExpression") for (const p of o.properties) if (p.type === "Property") texts(p.value, code, out);
    }
    else if (n.type === "ReturnStatement" && n.argument) texts(n.argument, code, out);
    children(n).forEach(walk);
  };
  walk(parse(code, file));
  return [...new Set(out.map((s) => s.trim()).filter(sentence))];
}

/** Demo data, and answers for other programs rather than people. */
const NOT_SHOWN = /^(live\/simulator|public\/)|\.gen\.ts$/;

/** Texts the finder cannot see: counts put together from words, texts kept in the database, and zod's own messages. */
const EXTRA = [
  ...["administrator", "line", "number", "queue", "schedule", "published menu", "connection", "channel", "provider key", "published document", "published AI agent", "call", "agent", "alert channel"].flatMap((w) => [`{0} ${w}`, `{0} ${w}s`]),
  "{0} people",
  "At least {0} characters",
  // Ends of sentences that take a phrase of the server's own (fromServer translates those inside the sentence).
  ...["listen", "whisper", "join calls", "has another shift at that time", "has time off at that time", "an extension", "a queue",
    "a ring group", "a phone menu", "a paging group", "a dial code", "a menu that is not in the file", "a task that is not in the file",
    "a queue chosen while the call runs", "a person chosen while the call runs", "a number worked out while the call runs",
    "another call flow", "ends the call", "plays the menu again", "it points at itself", "that kind of destination isn't available here",
    "the outside number {0} needs a country code", "voicemail of {0} ({1})"],
  "There is no extension and no e-mail address: type an extension",
  // server/src/public/ai-tools.ts: what an outside AI tool may do, on the page where an administrator approves it.
  "Queues now", "Call totals", "Find a colleague", "Call list", "Callback requests", "Ask for a callback", "Cancel a callback",
  "See each queue: callers waiting, agents available, today's totals",
  "Count calls for a period: answered, missed, talk time, by queue",
  "Look up staff names, extensions and departments",
  "Read the call list, with callers' names and phone numbers",
  "Read callback requests, with customers' names and phone numbers",
  "Ask for a customer to be called back",
  "Cancel a callback request",
  // server/src/routes/ai-tool-sign-in.ts and server/src/public/client-docs.ts: why an AI tool cannot sign in.
  "Only response_type=code is supported", "PKCE with S256 is required", "Only {0} can be opened here",
  "The AI tool could not be checked",
  "{0} did not say properly who is asking: {1}. Nothing was approved",
  "{0} did not say properly who is asking: it answered {1}. Nothing was approved",
  "its document is not JSON", "its document is about another address", "its document holds a secret", "its document has no name",
  "its document names no address to return to", "it wants a way of signing in that ZenConnect does not offer", "it could not be reached",
  // Field errors that continue the name of the field.
  "list at least one", "a web address without https://, such as chatgpt.com",
  "choose at least one", "digits only", "handoff is reserved",
  // deploy/compose/migrations/048_feature_codes.sql and 056_conference_access.sql
  "Listen to your own voicemail",
  "Leave a voicemail for an extension: code + extension",
  "Operator: your department receptionist, else the company operator",
  "Pick up a call ringing in your department",
  "Pick up a call ringing at an extension: code + extension",
  "Park in the next free orbit 7001-7099 (retrieve by dialling the orbit)",
  "Park the call in a slot: code + slot 0-9",
  "Take a parked call back: code + slot 0-9",
  "Change your status: code + status digit",
  "Log in to your queues",
  "Log out of your queues",
  "Call without showing your number: code + number",
  "Bill a call to a code: number + code + billing code",
  "Hot desking: code + extension to log in (asks for the voicemail PIN), code alone to log out",
  "Conference rooms: dial, then the room number and #, then the PIN and #",
  "Invalid input: expected {0}, received undefined",
  "Invalid input: expected {0}, received {1}",
  "Invalid email address",
  "Invalid URL",
  "Invalid UUID",
  "Invalid input",
  "Too small: expected string to have >={0} characters",
  "Too big: expected string to have <={0} characters",
  "Too small: expected number to be >={0}",
  "Too big: expected number to be <={0}",
];

export function readServerTexts(server: string) {
  const out = new Map<string, string[]>();
  for (const f of (readdirSync(server, { recursive: true }) as string[]).map((x) => x.replaceAll("\\", "/")).filter((x) => /\.ts$/.test(x) && !NOT_SHOWN.test(x)).sort())
    for (const s of serverTexts(readFileSync(join(server, f), "utf8"), f)) out.set(s, [...(out.get(s) ?? []), `server/${f}`]);
  for (const s of EXTRA) if (!out.has(s)) out.set(s, ["server/"]);
  return out;
}
