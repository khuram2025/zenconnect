import { Problem } from "../lib/problem.js";
import { HOST_RE, publicGet, type PublicAnswer } from "../lib/public-fetch.js";

/**
 * Who an AI tool says it is, when it signs in with OAuth (ADR 0175). Its client id is the web address of a document
 * its maker publishes (OAuth Client ID Metadata Document): the tool's name and where answers may be sent. The caller
 * checks first that the company listed the maker's address.
 */
export interface AiClient { client_id: string; host: string; name: string; redirect_uris: string[] }

const MAX_BYTES = 32 * 1024;
const MAX_CACHE_S = 3600;

/** The maker's host when `id` has the form of a client id, else null. */
export function clientHost(id: string): string | null {
  let u: URL;
  try { u = new URL(id); } catch { return null; }
  // The address must be written one way only, so that comparing text is enough: no port, user, query or fragment.
  if (u.protocol !== "https:" || id.length > 500 || u.href !== id || u.port || u.username || u.password || u.search || u.hash) return null;
  return u.pathname.length > 1 && HOST_RE.test(u.hostname) ? u.hostname : null;
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
/** https anywhere, or http to a program on the person's own computer. */
export function redirectTarget(uri: string): { url: URL; loopback: boolean } | null {
  let url: URL;
  try { url = new URL(uri); } catch { return null; }
  if (uri.length > 1000 || url.username || url.password || uri.includes("#")) return null;
  const loopback = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  return loopback || url.protocol === "https:" ? { url, loopback } : null;
}

/** The same text; a program on the person's own computer may pick its port (RFC 8252 section 7.3). */
export function redirectMatches(listed: string, asked: string): boolean {
  if (listed === asked) return true;
  const a = redirectTarget(listed), b = redirectTarget(asked);
  if (!a?.loopback || !b?.loopback) return false;
  a.url.port = ""; b.url.port = "";
  return a.url.href === b.url.href;
}

const unreadable = (host: string, why: string) =>
  new Problem(502, "ai_tool_unreadable", "The AI tool could not be checked", `${host} did not say properly who is asking: ${why}. Nothing was approved`);

export function readClient(id: string, host: string, text: string): AiClient {
  let d: Record<string, unknown>;
  try { d = JSON.parse(text); } catch { throw unreadable(host, "its document is not JSON"); }
  if (!d || typeof d !== "object" || Array.isArray(d)) throw unreadable(host, "its document is not JSON");
  if (d.client_id !== id) throw unreadable(host, "its document is about another address");
  // A document anybody can read cannot hold a secret.
  if ("client_secret" in d) throw unreadable(host, "its document holds a secret");
  const name = typeof d.client_name === "string" ? d.client_name.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 80).trim() : "";
  if (!name) throw unreadable(host, "its document has no name");
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter((x): x is string => typeof x === "string" && !!redirectTarget(x)).slice(0, 50) : [];
  if (!uris.length) throw unreadable(host, "its document names no address to return to");
  const methods = Array.isArray(d.token_endpoint_auth_methods_supported) ? d.token_endpoint_auth_methods_supported : [d.token_endpoint_auth_method ?? "none"];
  if (!methods.includes("none")) throw unreadable(host, "it wants a way of signing in that ZenConnect does not offer");
  return { client_id: id, host, name, redirect_uris: uris };
}

/** Reads and briefly keeps these documents, for as long as their maker allows and at most an hour. */
export class ClientDocs {
  private cache = new Map<string, { until: number; client: AiClient }>();
  constructor(private get: (url: string) => Promise<PublicAnswer> = (url) => publicGet(url, { bytes: MAX_BYTES, ms: 5000 }), private now: () => number = Date.now) {}

  async load(id: string, host: string): Promise<AiClient> {
    const hit = this.cache.get(id);
    if (hit && hit.until > this.now()) return hit.client;
    let r: PublicAnswer;
    try { r = await this.get(id); } catch { throw unreadable(host, "it could not be reached"); }
    if (r.status !== 200) throw unreadable(host, `it answered ${r.status}`);
    const client = readClient(id, host, r.body);
    if (this.cache.size > 200) this.cache.clear();
    if (r.maxAgeSeconds > 0) this.cache.set(id, { until: this.now() + Math.min(r.maxAgeSeconds, MAX_CACHE_S) * 1000, client });
    return client;
  }
}
