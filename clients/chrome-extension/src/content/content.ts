// Click-to-call on web pages. Registered only when the agent turns it on and grants the
// "all sites" permission. It never edits the page's DOM: numbers are underlined with the CSS
// Custom Highlight API, and hovering one shows a small "Call" chip in a closed shadow root.
// tel:, callto: and sip: links call through ZenConnect instead of the system dialer.
import { findNumbers, formatNumber, normalizeNumber } from "../core/sip-utils";
import type { Msg, Reply } from "../core/types";

declare global {
  interface Window { __zcClickToCall?: boolean }
}

const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "OPTION", "CODE", "PRE", "SVG", "MATH", "IFRAME", "CANVAS", "TEMPLATE", "ZC-CLICK-TO-CALL"]);
const MAX_NODES = 20_000;

interface Hit { start: number; end: number; number: string; range: Range }

if (!window.__zcClickToCall && document.documentElement) {
  window.__zcClickToCall = true;
  start();
}

function dial(number: string): Promise<Reply> {
  return chrome.runtime.sendMessage({ to: "background", type: "dial", number, source: "page" } satisfies Msg) as Promise<Reply>;
}

function start() {
  const hits = new Map<Text, Hit[]>();
  const supportsHighlight = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
  const highlight = supportsHighlight ? new Highlight() : null;
  if (highlight) CSS.highlights.set("zc-phone", highlight);

  function skip(el: Element | null): boolean {
    for (let e = el; e; e = e.parentElement) {
      if (SKIP.has(e.tagName.toUpperCase())) return true;
      if ((e as HTMLElement).isContentEditable) return true;
      if (e.tagName === "A" && /^(tel|callto|sip):/i.test((e as HTMLAnchorElement).getAttribute("href") ?? "")) return false;
    }
    return false;
  }

  function scan() {
    hits.clear();
    highlight?.clear();
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const t = n.nodeValue ?? "";
        if (t.length < 7 || !/\d{2}/.test(t)) return NodeFilter.FILTER_REJECT;
        return skip(n.parentElement) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    let count = 0;
    for (let n = walker.nextNode() as Text | null; n && count < MAX_NODES; n = walker.nextNode() as Text | null, count++) {
      const found = findNumbers(n.nodeValue ?? "");
      if (!found.length) continue;
      const list: Hit[] = [];
      for (const f of found) {
        const range = document.createRange();
        range.setStart(n, f.index);
        range.setEnd(n, f.index + f.text.length);
        highlight?.add(range);
        list.push({ start: f.index, end: f.index + f.text.length, number: f.number, range });
      }
      hits.set(n, list);
    }
    // What this page offers to call, for the end-to-end test and for debugging.
    document.documentElement.dataset.zcNumbers = [...hits.values()].flat().map((h) => h.number).join(",");
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const rescan = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      scan();
    }, 700);
  };
  scan();
  new MutationObserver((records) => {
    if (records.some((r) => !(r.target instanceof Element && r.target.tagName === "ZC-CLICK-TO-CALL"))) rescan();
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // ---- the chip ----
  const host = document.createElement("zc-click-to-call");
  host.style.cssText = "all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0; display: none;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    button { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px 5px 8px;
      font: 600 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #fff; background: #0f9f6e;
      border-radius: 999px; box-shadow: 0 4px 14px rgba(15, 23, 42, .25); cursor: pointer; white-space: nowrap; }
    button:hover { background: #0b8a5f; }
    button:focus-visible { outline: 2px solid #0f172a; outline-offset: 2px; }
    button[data-state="busy"] { background: #475569; cursor: default; }
    button[data-state="error"] { background: #b91c1c; }
    svg { width: 14px; height: 14px; flex: none; }
  </style><button type="button" part="chip"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.58 2.81.7A2 2 0 0 1 22 16.92z"/></svg><span></span></button>`;
  const button = root.querySelector("button")!;
  const label = root.querySelector("span")!;
  (document.body ?? document.documentElement).appendChild(host);
  let current: Hit | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const show = (h: Hit) => {
    if (hideTimer) clearTimeout(hideTimer);
    if (current === h && host.style.display === "block") return;
    current = h;
    const r = h.range.getBoundingClientRect();
    label.textContent = `Call ${formatNumber(h.number)}`;
    button.dataset.state = "";
    host.style.display = "block";
    const w = host.getBoundingClientRect().width || 140;
    host.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, r.left))}px`;
    host.style.top = `${r.top > 34 ? r.top - 30 : r.bottom + 4}px`;
  };
  const hideSoon = () => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      host.style.display = "none";
      current = null;
    }, 600);
  };
  host.addEventListener("mouseenter", () => hideTimer && clearTimeout(hideTimer));
  host.addEventListener("mouseleave", hideSoon);

  const hitAt = (x: number, y: number): Hit | null => {
    let node: Node | null = null;
    let offset = 0;
    const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    if (d.caretPositionFromPoint) {
      const p = d.caretPositionFromPoint(x, y);
      node = p?.offsetNode ?? null;
      offset = p?.offset ?? 0;
    } else {
      const r = document.caretRangeFromPoint?.(x, y);
      node = r?.startContainer ?? null;
      offset = r?.startOffset ?? 0;
    }
    if (!(node instanceof Text)) return null;
    const list = hits.get(node);
    if (!list) return null;
    for (const h of list) {
      if (offset < h.start || offset > h.end) continue;
      const rects = h.range.getClientRects();
      for (const r of rects) if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return h;
    }
    return null;
  };

  let pending = false;
  document.addEventListener("mousemove", (e) => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (e.composedPath().includes(host)) return;
      const h = hitAt(e.clientX, e.clientY);
      if (h) show(h);
      else if (current) hideSoon();
    });
  }, { passive: true });
  window.addEventListener("scroll", () => {
    host.style.display = "none";
    current = null;
  }, { passive: true, capture: true });

  const call = async (number: string, ui: boolean) => {
    if (ui) {
      button.dataset.state = "busy";
      label.textContent = `Calling ${formatNumber(number)}…`;
    }
    const r = await dial(number).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
    if (!ui) return;
    if (r && !r.ok) {
      button.dataset.state = "error";
      label.textContent = r.error.length > 60 ? `${r.error.slice(0, 57)}…` : r.error;
      hideSoon();
      setTimeout(hideSoon, 2500);
    } else hideSoon();
  };
  button.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (current && button.dataset.state !== "busy") call(current.number, true);
  });

  // tel:, callto: and sip: links call through ZenConnect.
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    const href = a?.getAttribute("href") ?? "";
    if (!/^(tel|callto|sip):/i.test(href)) return;
    const n = normalizeNumber(href);
    if (!n) return;
    e.preventDefault();
    e.stopPropagation();
    call(n, false);
  }, true);

  document.documentElement.dataset.zcClickToCall = "on";
}
