// Helpers shared by the popup's views: messaging with the service worker, list keyboard
// handling, loading and error states, and short times.
import { useEffect, useState, type KeyboardEvent } from "react";
import type { Msg, Reply } from "../core/types";

// ---------------------------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------------------------

/** An error from the worker, with the server's problem code when there was one. */
export class SendError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

export async function send<T>(m: Msg): Promise<T> {
  const r = (await chrome.runtime.sendMessage(m)) as Reply<T> | undefined;
  if (!r) throw new SendError("ZenConnect is starting. Try again.");
  if (!r.ok) throw new SendError(r.error, r.code);
  return r.data as T;
}
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const errCode = (e: unknown) => (e instanceof SendError ? e.code : undefined);

export function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export const cls = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

/** Arrow-key handling for a row of buttons with one tab stop (tabs, radio groups). */
export function rovingKey<T>(e: KeyboardEvent, items: T[], current: number, go: (item: T, index: number) => void) {
  let n = -1;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") n = (current + 1) % items.length;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = (current - 1 + items.length) % items.length;
  else if (e.key === "Home") n = 0;
  else if (e.key === "End") n = items.length - 1;
  if (n < 0) return;
  e.preventDefault();
  go(items[n]!, n);
}

// ---------------------------------------------------------------------------------------------
// Shared states
// ---------------------------------------------------------------------------------------------

export function Skeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className="skeleton" role="status" aria-label={label} data-testid="loading">
      {Array.from({ length: rows }, (_, i) => <div key={i} className="sk-row"><span className="sk-dot" /><span className="sk-line" /></div>)}
    </div>
  );
}

export function ErrorState({ text, onRetry, denied }: { text: string; onRetry?: () => void; denied?: boolean }) {
  return (
    <div className={cls("state-msg", denied ? "denied" : "bad")} role="alert" data-testid={denied ? "access-denied" : "load-error"}>
      <p>{denied ? "You do not have access to this." : "Could not load this."}</p>
      <p className="fine">{text}</p>
      {onRetry && !denied && <button className="btn" onClick={onRetry}>Try again</button>}
    </div>
  );
}

/** Up/Down moves between the rows' main buttons; Up from the first row goes back to `back`. */
export function listKeys(e: KeyboardEvent<HTMLElement>, back?: HTMLElement | null) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-row]"));
  const i = rows.indexOf(document.activeElement as HTMLElement);
  e.preventDefault();
  if (e.key === "ArrowDown") rows[Math.min(i + 1, rows.length - 1)]?.focus();
  else if (i <= 0) back?.focus();
  else rows[i - 1]?.focus();
}


export function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const y = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}
