import { Fragment, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Renders a chat message body safely (React nodes, never HTML): <@user> mentions as chips, links and
 * [named links](https://...), **bold**, _italic_ or *italic*, ~~strikethrough~~, `code`, ```code blocks```,
 * and lines starting "- " (bullets), "1. " (numbered) or "> " (quote). Everything else is plain text.
 */
export function MessageText({ body, names, myId, onMention }: { body: string; names: (id: string) => string; myId: string; onMention?: (id: string) => void }) {
  const parts = body.split(/```/);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-1 overflow-x-auto whitespace-pre rounded-md bg-muted px-2.5 py-1.5 font-mono text-[12.5px] leading-relaxed scroll-thin">{part.replace(/^\n/, "")}</pre>
        ) : (
          <Fragment key={i}>{blocks(part, (t) => inline(t, names, myId, onMention))}</Fragment>
        ),
      )}
    </>
  );
}

type Block = { kind: "text" | "ul" | "ol" | "quote"; lines: string[] };
const BULLET = /^\s*[-*•]\s+/;
const NUMBER = /^\s*\d{1,3}[.)]\s+/;
const QUOTE = /^\s*>\s?/;

/** Groups lines into paragraphs, bulleted and numbered lists and quotes. */
function blocks(text: string, render: (t: string) => ReactNode[]): ReactNode[] {
  const out: Block[] = [];
  for (const line of text.split("\n")) {
    const kind: Block["kind"] = BULLET.test(line) ? "ul" : NUMBER.test(line) ? "ol" : QUOTE.test(line) ? "quote" : "text";
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.lines.push(line);
    else out.push({ kind, lines: [line] });
  }
  return out.map((b, i) => {
    if (b.kind === "ul" || b.kind === "ol") {
      const items = b.lines.map((l, j) => <li key={j} className="pl-0.5">{render(l.replace(b.kind === "ul" ? BULLET : NUMBER, ""))}</li>);
      return b.kind === "ul"
        ? <ul key={i} className="my-0.5 list-disc space-y-0.5 whitespace-normal pl-5">{items}</ul>
        : <ol key={i} className="my-0.5 list-decimal space-y-0.5 whitespace-normal pl-5">{items}</ol>;
    }
    if (b.kind === "quote") {
      return (
        <blockquote key={i} className="my-1 whitespace-pre-wrap border-l-[3px] border-primary/40 pl-2.5 text-muted-fg">
          {render(b.lines.map((l) => l.replace(QUOTE, "")).join("\n"))}
        </blockquote>
      );
    }
    // Plain lines keep their line breaks; drop the break that only separated this paragraph from a list.
    let t = b.lines.join("\n");
    if (i > 0 && out[i - 1]!.kind !== "text") t = t.replace(/^\n/, "");
    if (i < out.length - 1) t = t.replace(/\n$/, "");
    return <Fragment key={i}>{render(t)}</Fragment>;
  });
}

const TOKEN =
  /(<@[0-9a-f-]{36}>)|(\[[^\]\n]{1,200}\]\(https?:\/\/[^\s()<>]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(~~[^~\n]+~~)|(\b_[^_\n]+_\b)|((?<![*\w])\*[^*\s][^*\n]*\*(?![*\w]))/g;

function inline(text: string, names: (id: string) => string, myId: string, onMention?: (id: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const tok = m[0];
    if (m[1]) {
      const id = tok.slice(2, -1);
      out.push(
        <button
          key={k++}
          type="button"
          onClick={() => onMention?.(id)}
          className={cn("rounded px-0.5 font-medium", id === myId ? "bg-amber-200/70 text-amber-900 dark:bg-amber-400/25 dark:text-amber-200" : "bg-primary/10 text-primary hover:underline")}
        >
          @{names(id)}
        </button>,
      );
    } else if (m[2]) {
      const split = tok.indexOf("](");
      const href = tok.slice(split + 2, -1);
      out.push(
        <a key={k++} href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 hover:no-underline" title={href}>
          {tok.slice(1, split)}
        </a>,
      );
    } else if (m[3]) {
      out.push(
        <a key={k++} href={tok} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline underline-offset-2 hover:no-underline">
          {tok}
        </a>,
      );
    } else if (m[4]) {
      out.push(<code key={k++} className="rounded bg-muted px-1 py-px font-mono text-[0.92em]">{tok.slice(1, -1)}</code>);
    } else if (m[5]) {
      out.push(<strong key={k++} className="font-semibold">{tok.slice(2, -2)}</strong>);
    } else if (m[6]) {
      out.push(<s key={k++}>{tok.slice(2, -2)}</s>);
    } else if (m[7] || m[8]) {
      out.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    }
    last = at + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Turns "@Display Name" mentions the composer inserted back into <@id> tokens. */
export function encodeMentions(text: string, picked: Map<string, string>) {
  let out = text;
  // Longest names first, so "@Ann Lee" wins over "@Ann".
  for (const [name, id] of [...picked.entries()].sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(`@${name}`).join(`<@${id}>`);
  }
  return out;
}

/** The reverse, for editing a sent message. */
export function decodeMentions(body: string, names: (id: string) => string): { text: string; picked: Map<string, string> } {
  const picked = new Map<string, string>();
  const text = body.replace(/<@([0-9a-f-]{36})>/g, (_m, id: string) => {
    const n = names(id);
    picked.set(n, id);
    return `@${n}`;
  });
  return { text, picked };
}

export function fileSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function dayLabel(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  const sameYear = d.getFullYear() === today.getFullYear();
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) });
}

export const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Compact time for lists: 14:05 today, "Mon" this week, "3 Dec" otherwise. */
export function listTime(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clock(iso);
  if (now.getTime() - d.getTime() < 6 * 86400_000) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}
