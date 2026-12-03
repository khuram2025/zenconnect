// Pure helpers for the browser phone (no browser or app imports, so tests can load them).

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
