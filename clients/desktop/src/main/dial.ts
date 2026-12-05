/**
 * Click-to-dial: tel:, sip:, sips:, callto: and zenconnect:// links, plus "dial what is on the
 * clipboard". Everything ends as a plain dial string (digits, +, *, #) or null.
 */

export const DIAL_SCHEMES = ["tel", "sip", "sips", "callto", "zenconnect"] as const;

const DIALABLE = /^[0-9+*#]{1,32}$/;

/** Strips visual separators people and web pages put in numbers. */
export function cleanNumber(raw: string): string | null {
  let s = String(raw ?? "").trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as typed */
  }
  s = s.replace(/[\s().\- ‐-―/]/g, "");
  // "00" international prefix stays as dialled; the phone system's dial plan decides.
  return DIALABLE.test(s) ? s : null;
}

/** Parses one link into a dial string. Returns null for anything that is not a call link. */
export function parseDialUri(uri: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(String(uri ?? "").trim());
  if (!m) return null;
  const scheme = m[1]!.toLowerCase();
  let rest = m[2]!;
  switch (scheme) {
    case "tel":
    case "callto": {
      rest = rest.replace(/^\/\//, "");
      // tel:+1-201-555-0123;ext=22 -> the number; parameters are not dialled.
      return cleanNumber(rest.split(/[;?]/)[0]!);
    }
    case "sip":
    case "sips": {
      // sip:1002@acme.local;transport=ws -> 1002 (the user part on our own phone system).
      const user = rest.replace(/^\/\//, "").split(/[;?]/)[0]!.split("@")[0]!;
      return cleanNumber(user);
    }
    case "zenconnect": {
      // zenconnect://dial?number=1002 or zenconnect://dial/1002
      try {
        const u = new URL(uri);
        if (u.hostname !== "dial" && u.pathname.replace(/^\/+/, "").split("/")[0] !== "dial") return null;
        const n = u.searchParams.get("number") ?? u.pathname.replace(/^\/+/, "").replace(/^dial\/?/, "");
        return cleanNumber(n);
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}

/** Finds a call link among process arguments (Windows/Linux pass it on the command line). */
export function findDialArg(argv: readonly string[]): string | null {
  for (const a of argv) {
    if (DIAL_SCHEMES.some((s) => a.toLowerCase().startsWith(`${s}:`))) {
      const n = parseDialUri(a);
      if (n) return n;
    }
  }
  return null;
}

/**
 * Picks the first phone number out of copied text, e.g. "Call Dana on +971 50 123 4567 today".
 * Needs at least 3 digits so dates and stray digits are not dialled by accident.
 */
export function extractNumber(text: string): string | null {
  const t = String(text ?? "").slice(0, 2000);
  const link = /\b(?:tel|sip|sips|callto):[^\s"'<>]+/i.exec(t);
  if (link) {
    const n = parseDialUri(link[0]);
    if (n) return n;
  }
  const re = /(?:\+|\b)[0-9][0-9\s().\- ]{1,30}[0-9]|\b[0-9]{3,}\b/g;
  for (const m of t.matchAll(re)) {
    const n = cleanNumber(m[0]);
    if (n && n.replace(/\D/g, "").length >= 3) return n;
  }
  return null;
}
