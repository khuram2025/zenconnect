import { createHmac } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/app.js";
import { ValkeySessions, sessionsFull } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { iceServers } from "../src/lib/turn.js";
import { ssoRoutes } from "../src/routes/sso.js";
import { ApiError } from "../../web/src/lib/api";
import { previewFailure } from "../../web/src/lib/preview-dial";

describe("media relay for browser phones", () => {
  it("is offered only with both TURN_URLS and TURN_SECRET", () => {
    expect(loadConfig({}).turn).toBeNull();
    expect(loadConfig({ TURN_URLS: "turn:a:3478", TURN_SECRET: "" }).turn).toBeNull();
    expect(loadConfig({ TURN_URLS: "", TURN_SECRET: "s" }).turn).toBeNull();
    expect(loadConfig({ TURN_URLS: "turn:a:3478?transport=udp, turns:a:5349", TURN_SECRET: "s" }).turn)
      .toEqual({ urls: ["turn:a:3478?transport=udp", "turns:a:5349"], secret: "s" });
  });
  it("gives a login for one hour that the relay can check", () => {
    const [s] = iceServers({ urls: ["turn:a:3478"], secret: "relay" }, "user-1", 1_000_000_000_000);
    expect(s!.username).toBe("1000003600:user-1");
    expect(s!.credential).toBe(createHmac("sha1", "relay").update("1000003600:user-1").digest("base64"));
  });
});

describe("sign-in with a full session store", () => {
  const oom = "OOM command not allowed when used memory > 'maxmemory'.";
  let stop: (() => Promise<void> | void) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; });

  it("says so with a 503 instead of an internal error", async () => {
    // A Valkey that takes connections and refuses every SET.
    const srv = createServer((c) => {
      c.on("error", () => {});
      c.on("data", (b) => {
        for (const cmd of b.toString().match(/\r\n(hello|info|set|client)\r\n/gi) ?? []) {
          c.write(/set/i.test(cmd) ? `-${oom}\r\n` : /hello/i.test(cmd) ? "-ERR unknown command 'HELLO'\r\n" : /info/i.test(cmd) ? "$15\r\nredis_version:7\r\n" : "+OK\r\n");
        }
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const store = new ValkeySessions(`redis://127.0.0.1:${(srv.address() as AddressInfo).port}`, 60);
    stop = async () => { await store.close(); srv.close(); };
    await expect(store.create({ user_id: "u", created_at: 0 })).rejects.toMatchObject({ status: 503, code: "sessions_full",
      detail: "Sign-in is not possible right now because the server is out of session memory. Tell your administrator." });
  });

  it("leaves other errors alone", () => {
    const e = new Error("Connection is closed.");
    expect(sessionsFull(e)).toBe(e);
  });

  it("sends single sign-on back to the sign-in page with the reason", async () => {
    const app = Fastify();
    stop = () => app.close();
    await app.register(cookie);
    const ctx = {
      cfg: { publicUrl: "https://pbx.example.org", cookieSecure: true }, site: { appliance: true },
      db: { platform: async (f: (c: unknown) => unknown) => f({ query: async () => ({ rows: [{ id: "p", tenant_id: "t", protocol: "saml", outcome: "signed_in", user_id: "u" }] }) }) },
      sessions: { take: async () => ({ sso_result: { bind: "b".repeat(30), provider: "p", subject: "s", email: null, name: "", groups: [], next: "/" } }),
        create: vi.fn(async () => { throw sessionsFull(new Error(oom)); }) },
    } as unknown as Ctx;
    await app.register(async (api) => ssoRoutes(api, ctx));
    const r = await app.inject({ url: `/auth/sso/saml/finish?r=${"r".repeat(30)}`, cookies: { zc_sso: "b".repeat(30) } });
    expect(ctx.sessions.create).toHaveBeenCalled();
    expect([r.statusCode, r.headers.location]).toEqual([302, "/login?sso_error=busy"]);
  });
});

describe("calling a previewed contact", () => {
  const problem = (status: number, code: string, detail?: string) => Object.assign(Object.create(ApiError.prototype), { status, code, detail, title: "Conflict", errors: [] }) as ApiError;
  it("keeps the contact when all campaign lines are in use", () => {
    expect(previewFailure(problem(409, "lines_busy"))).toEqual({ message: "All lines for campaign calls are in use. Try again in a moment.", keep: true });
  });
  it("gives the contact back on the other refusals, as before", () => {
    expect(previewFailure(problem(409, "expired", "The preview has ended"))).toEqual({ message: "The preview has ended", keep: false });
    expect(previewFailure(problem(422, "compliance", "dnc"))).toEqual({ message: "This number can't be called now: it is on a do-not-call list.", keep: false });
    expect(previewFailure(problem(502, "bad_gateway", "bad request: busy")).keep).toBe(true);
  });
});
