import { describe, expect, it } from "vitest";
import { describeCert, formatFingerprint, pickOfferedCa, sha256Hex, splitPems, verifyChain } from "../../src/main/trust";
import { testCa } from "../support/certs";

describe("trust for the appliance's own CA", () => {
  const pki = testCa();
  const other = testCa({ fresh: true });

  it("accepts a chain signed by an approved CA, for the right host only", () => {
    const store = { caPems: [pki.caPem], pinnedSha256: [] };
    expect(verifyChain([pki.leafPem], "127.0.0.1", store)).toEqual({ trusted: true, via: "ca" });
    expect(verifyChain([pki.leafPem], "zen.acme.local", store)).toEqual({ trusted: true, via: "ca" });
    expect(verifyChain([pki.leafPem, pki.caPem], "localhost", store).trusted).toBe(true);
    expect(verifyChain([pki.leafPem], "10.9.9.9", store)).toMatchObject({ trusted: false, reason: expect.stringMatching(/not for/) });
    expect(verifyChain([pki.leafPem], "127.0.0.1", { caPems: [other.caPem], pinnedSha256: [] })).toMatchObject({ trusted: false });
    expect(verifyChain([pki.leafPem], "127.0.0.1", { caPems: [], pinnedSha256: [] })).toMatchObject({ trusted: false });
  });

  it("does not let a server's own leaf act as a CA", () => {
    expect(verifyChain([other.leafPem], "127.0.0.1", { caPems: [other.leafPem], pinnedSha256: [] }).trusted).toBe(false);
  });

  it("walks intermediates up to the approved CA", () => {
    const p = testCa({ withIntermediate: true });
    const store = { caPems: [p.caPem], pinnedSha256: [] };
    expect(verifyChain([p.leafPem, p.interPem!], "127.0.0.1", store).trusted).toBe(true);
    expect(verifyChain([p.leafPem], "127.0.0.1", store).trusted).toBe(false);
  });

  it("accepts a pinned server certificate until it expires", () => {
    const fp = sha256Hex(other.leafPem);
    expect(verifyChain([other.leafPem], "anything", { caPems: [], pinnedSha256: [formatFingerprint(fp)] })).toEqual({ trusted: true, via: "pin" });
    const later = new Date(Date.now() + 40 * 86400_000);
    expect(verifyChain([other.leafPem], "127.0.0.1", { caPems: [], pinnedSha256: [fp] }, later).trusted).toBe(false);
    expect(verifyChain([pki.leafPem], "127.0.0.1", { caPems: [pki.caPem], pinnedSha256: [] }, later)).toMatchObject({ trusted: false, reason: expect.stringMatching(/expired/) });
  });

  it("offers the CA the server publishes only if it really signed the server", () => {
    expect(pickOfferedCa([pki.leafPem], [pki.caPem], "127.0.0.1")).toBe(pki.caPem);
    expect(pickOfferedCa([pki.leafPem], [other.caPem], "127.0.0.1")).toBeNull();
    expect(pickOfferedCa([pki.leafPem, pki.caPem], [], "127.0.0.1")).toBe(pki.caPem);
    expect(pickOfferedCa([pki.leafPem], [], "127.0.0.1")).toBeNull();
  });

  it("reads PEM bundles and shows fingerprints the way openssl does", () => {
    expect(splitPems(`junk\n${pki.caPem}\r\n${pki.leafPem}`)).toHaveLength(2);
    const d = describeCert(pki.caPem);
    expect(d).toMatchObject({ subject: "ZenConnect Test CA", isCa: true });
    expect(d.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });
});
