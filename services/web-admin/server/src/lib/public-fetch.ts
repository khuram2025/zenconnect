import { lookup as dnsLookup } from "node:dns/promises";
import { request } from "node:https";
import type { LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";

/**
 * Reads one small JSON document from a public web address that somebody else chose, without letting that somebody
 * reach the company's own network through this server: https on the usual port only, a real host name (never an
 * address), every address of the name must be public, the connection goes to the address that was checked, and a
 * redirect is an error.
 */
export const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const isPublicAddress = (ip: string): boolean => ipaddr.isValid(ip) && ipaddr.process(ip).range() === "unicast";

type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>;
const resolveAll: Resolve = (host) => dnsLookup(host, { all: true });

/** The lookup for https.request: the addresses of the name, or an error when any of them is not public. */
export function publicLookup(resolve: Resolve = resolveAll): LookupFunction {
  return (host, options, done) => {
    resolve(host).then((found) => {
      if (!found.length || !found.every((a) => isPublicAddress(a.address))) throw new Error(`${host} is not a public address`);
      if (options.all) done(null, found);
      else done(null, found[0]!.address, found[0]!.family);
    }).catch((e: Error) => done(e, "", 0));
  };
}

export interface PublicAnswer { status: number; body: string; maxAgeSeconds: number }

export function publicGet(url: string, limits: { bytes: number; ms: number }, lookup: LookupFunction = publicLookup()): Promise<PublicAnswer> {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.port || u.username || u.password || !HOST_RE.test(u.hostname)) return Promise.reject(new Error("not a public https address"));
  return new Promise((ok, fail) => {
    const req = request(u, { method: "GET", lookup, agent: false, headers: { accept: "application/json" }, signal: AbortSignal.timeout(limits.ms) }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size > limits.bytes) req.destroy(new Error("the document is too large"));
        else parts.push(b);
      });
      res.on("error", fail);
      res.on("end", () => {
        const control = String(res.headers["cache-control"] ?? "").toLowerCase();
        const age = /no-store|no-cache|private/.test(control) ? 0 : Number(/max-age=(\d{1,9})/.exec(control)?.[1] ?? 0);
        ok({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8"), maxAgeSeconds: age });
      });
    });
    req.on("error", fail);
    req.end();
  });
}
