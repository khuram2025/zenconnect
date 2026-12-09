/**
 * First contact with a server whose certificate the desktop does not trust yet: read the
 * certificate chain it presents and the CA it publishes at /ca.crt, without trusting either,
 * so the user can compare the fingerprint and approve it.
 */
import { connect, type PeerCertificate, type DetailedPeerCertificate } from "node:tls";
import { request } from "node:https";
import { derToPem, splitPems } from "./trust";

export interface ProbeResult {
  chainPems: string[];
  publishedCaPems: string[];
}

function chainOf(cert: DetailedPeerCertificate): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let c: PeerCertificate | DetailedPeerCertificate | undefined = cert;
  while (c && c.raw && !seen.has(c.fingerprint256)) {
    seen.add(c.fingerprint256);
    out.push(derToPem(c.raw));
    c = (c as DetailedPeerCertificate).issuerCertificate;
  }
  return out;
}

export function readServerChain(origin: string, timeoutMs = 8000): Promise<string[]> {
  const u = new URL(origin);
  return new Promise((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const sock = connect({ host, port: Number(u.port || 443), servername: /^[0-9.:]+$/.test(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const chain = chainOf(sock.getPeerCertificate(true));
      sock.end();
      resolve(chain);
    });
    sock.on("timeout", () => {
      sock.destroy();
      reject(new Error("The server did not answer in time"));
    });
    sock.on("error", reject);
  });
}

/** GET <origin>/ca.crt without verifying the server (it is what we are about to verify). */
export function fetchPublishedCa(origin: string, timeoutMs = 8000): Promise<string[]> {
  return new Promise((resolve) => {
    const req = request(`${origin}/ca.crt`, { method: "GET", rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve([]);
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
        if (body.length > 200_000) req.destroy();
      });
      res.on("end", () => resolve(splitPems(body)));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve([]));
    req.end();
  });
}

export async function probeServer(origin: string): Promise<ProbeResult> {
  const chainPems = await readServerChain(origin);
  const publishedCaPems = await fetchPublishedCa(origin);
  return { chainPems, publishedCaPems };
}
