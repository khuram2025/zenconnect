import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { describe, it } from "node:test";

import { verifyJwt } from "../src/auth/jwt.js";
import { serviceSigner } from "../src/auth/signer.js";

const SEED = "07".padEnd(64, "0");
const pub = (): KeyObject =>
  createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(SEED, "hex")]), format: "der", type: "pkcs8" }));

describe("service signer (ADR 0025)", () => {
  it("mints a 60 s token for one tenant that verifies with the service's public key", async () => {
    const sign = serviceSigner({ seedHex: SEED, kid: "ivr-studio", service: "ivr-studio", audience: "ai-gateway" });
    const tid = "11111111-1111-1111-1111-111111111111";
    const tok = sign(tid);
    const jwks = { keys: async () => new Map([["ivr-studio", pub()]]) };
    const p = await verifyJwt(tok, jwks, { audience: "ai-gateway", issuer: "zenconnect" });
    assert.equal(p.sub, "service:ivr-studio");
    assert.equal(p.tid, tid);
    const claims = JSON.parse(Buffer.from(tok.split(".")[1]!, "base64url").toString());
    assert.equal(claims.exp - claims.iat, 60);
    assert.notEqual(sign(tid), tok, "each call gets its own token");
    await assert.rejects(verifyJwt(tok, jwks, { audience: "integrations", issuer: "zenconnect" }), "wrong audience refused");
  });

  it("refuses a bad seed", () => {
    for (const seedHex of ["", "zz", "07"]) {
      assert.throws(() => serviceSigner({ seedHex, kid: "k", service: "s", audience: "a" }));
    }
  });
});
