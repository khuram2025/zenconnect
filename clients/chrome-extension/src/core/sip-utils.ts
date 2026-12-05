// Pure helpers for the softphone (no browser or extension APIs, so unit tests can load them).
// estimateMos, gradeOf and parseIdentity match services/web-admin/web/src/lib/sip-utils.ts, so the
// extension and the console grade a call the same way.

export type Grade = "excellent" | "good" | "fair" | "poor";

/** MOS from a simplified ITU-T G.107 E-model (one-way delay, jitter, loss). */
export function estimateMos(rttMs: number, jitterMs: number, lossPct: number): number {
  const latency = rttMs / 2 + jitterMs * 2 + 10;
  let r = 93.2 - (latency < 160 ? latency / 40 : (latency - 120) / 10);
  r -= lossPct * 2.5;
  r = Math.max(0, Math.min(100, r));
  const mos = 1 + 0.035 * r + 0.000007 * r * (r - 60) * (100 - r);
  return Math.round(Math.max(1, Math.min(4.5, mos)) * 10) / 10;
}
export const gradeOf = (mos: number): Grade => (mos >= 4 ? "excellent" : mos >= 3.6 ? "good" : mos >= 3.1 ? "fair" : "poor");

/** `"Name" <sip:1003@host>` or `<tel:+441632960010>` → number and display name. */
export function parseIdentity(h: string | undefined): { peer: string; peerName: string | null } | null {
  if (!h) return null;
  const m = /^\s*(?:"([^"]*)"|([^<"]*?))\s*<(?:sips?|tel):([^@;>]+)/i.exec(h);
  if (!m) return null;
  const name = (m[1] ?? m[2] ?? "").trim();
  return { peer: m[3]!, peerName: name && name !== m[3] ? name : null };
}

/**
 * What the agent typed or clicked, reduced to what the phone system dials: digits, a leading +,
 * and * or #. Returns null when nothing dialable is left. `tel:` / `sip:` / `callto:` prefixes,
 * spaces, dots, dashes, brackets and a trailing extension ("x123", ";ext=123") are dropped.
 */
export function normalizeNumber(input: string): string | null {
  let s = input.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as is */
  }
  s = s.replace(/^(tel|callto|sip|sips|zenconnect):(\/\/)?/i, "");
  s = s.replace(/@.*$/, ""); // sip:1002@acme.local -> 1002
  s = s.replace(/(;ext=|\s*(ext\.?|x)\s*)\d+$/i, "");
  s = s.replace(/;.*$/, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  const plus = s.trim().startsWith("+");
  const digits = s.replace(/[^0-9*#]/g, "");
  if (!digits || digits.length > 20) return null;
  if (/[^0-9]/.test(digits) && plus) return null;
  return plus ? `+${digits}` : digits;
}

/** Phone numbers inside page text that click-to-call offers to dial (7 to 15 digits). */
const NUMBER_RE = /(?<![\w+/.=-])(?:\+|00)?\d[\d\s().-]{5,20}\d(?![\w/=-]|\.\d)/g;

export interface FoundNumber { index: number; text: string; number: string }

/**
 * Finds phone numbers in a run of text. It skips dates, times, IP addresses, prices with
 * decimals and long ids, which look like numbers but are not dialled.
 */
export function findNumbers(text: string): FoundNumber[] {
  const out: FoundNumber[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const raw = m[0];
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) continue;
    if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(raw) || /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(raw)) continue; // dates
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) continue; // IPv4
    if (/^\d+\.\d+$/.test(raw)) continue; // decimals
    if (/^\d+$/.test(raw) && !raw.startsWith("0") && digits.length > 12) continue; // long ids
    // Unbalanced brackets mean we cut through something else.
    if ((raw.match(/\(/g)?.length ?? 0) !== (raw.match(/\)/g)?.length ?? 0)) continue;
    const number = normalizeNumber(raw);
    if (number) out.push({ index: m.index ?? 0, text: raw, number });
  }
  return out;
}

/**
 * Number for display. Only North American numbers (+1 and 10 digits) are grouped; every other
 * country groups differently, and a wrong grouping reads worse than none.
 */
export function formatNumber(n: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n);
  return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : n;
}

/** mm:ss or h:mm:ss */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** The console's origin from what the agent typed: "pbx.acme.com:9443" -> "https://pbx.acme.com:9443". */
export function normalizeServer(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** The SIP WebSocket the console would use: the server's wss_url, else wss://<console host>/sip/ws. */
export function sipSocketUrl(server: string, wssUrl: string | null): string {
  if (wssUrl) return wssUrl;
  const u = new URL(server);
  return `${u.protocol === "http:" ? "ws" : "wss"}://${u.host}/sip/ws`;
}

/** The caller's name, or null when the network only sent the number again as the name. */
export function displayName(name: string | undefined | null, number: string): string | null {
  const n = (name ?? "").trim();
  if (!n) return null;
  const digits = (x: string) => x.replace(/[^0-9+]/g, "");
  return digits(n) && digits(n) === digits(number) ? null : n;
}

/** "Alice (1001)" -> "A", "Bob Smith" -> "BS": only words that start with a letter. */
export function initialsOf(name: string): string {
  const words = name.split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  return (words.map((w) => [...w][0]).slice(0, 2).join("") || "?").toUpperCase();
}


/** Chromium's fake capture devices ("Fake Default Audio Input"): test media, not a real microphone. */
export function isTestDevice(label: string | null | undefined): boolean {
  return !!label && /^fake\b/i.test(label.trim());
}

/** Why getUserMedia failed: no input device, permission denied, device busy or off, or other. */
export type MicIssue = "missing" | "blocked" | "busy" | "other";

export function micIssue(name: string | null | undefined): MicIssue {
  switch (name) {
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "missing";
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "blocked";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "busy";
    default:
      return "other";
  }
}

/** What went wrong with the microphone and what to do, from a getUserMedia error name or a MicIssue. */
export function micProblem(name: string | null | undefined): string {
  const issue = name === "missing" || name === "blocked" || name === "busy" || name === "other" ? name : micIssue(name);
  switch (issue) {
    case "missing":
      return "No microphone found. Connect a headset, or in Remote Desktop turn on microphone redirection (Local resources, Remote audio, Record from this computer), then try again.";
    case "blocked":
      return "Microphone blocked for ZenConnect. Select Allow and give it microphone access, then try again.";
    case "busy":
      return "The microphone could not start. Another app may be using it, or Windows privacy settings (Microphone access) block it.";
    default:
      return "The microphone could not be used.";
  }
}

/** Company code as typed: lower case, no scheme or spaces ("Acme.Local " -> "acme.local"). */
export function normalizeTenant(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}
