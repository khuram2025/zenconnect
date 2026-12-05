import { describe, expect, it } from "vitest";
import { Api, ApiError } from "../../src/core/api";

type Call = { url: string; init: RequestInit };
function fake(status: number, body: unknown, calls: Call[] = []) {
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("Api", () => {
  it("signs in with the native-client token endpoint, without cookies", async () => {
    const { f, calls } = fake(200, { access_token: "t".repeat(43), token_type: "Bearer", expires_in: 2592000, user: { extension: "1001" }, tenants: [] });
    const r = await new Api("https://pbx:9443", null, f).signIn("a@b.c", "pw", "Chrome on Linux");
    expect(r.user.extension).toBe("1001");
    expect(calls[0]!.url).toBe("https://pbx:9443/api/v1/auth/token");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "a@b.c", password: "pw", client: "chrome-extension", device_name: "Chrome on Linux" });
    expect(calls[0]!.init.credentials).toBe("omit");
    expect((calls[0]!.init.headers as Record<string, string>)["x-requested-with"]).toBe("zenconnect");
  });

  it("sends the bearer token on every call", async () => {
    const { f, calls } = fake(200, { extension: "1001", sip_domain: "acme.local", ha1: "x", display_name: "A", wss_url: null });
    await new Api("https://pbx:9443", "tok", f).sipLogin("tid-1");
    expect(calls[0]!.url).toBe("https://pbx:9443/api/v1/tenants/tid-1/agent/sip");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("turns problem+json errors into messages people can read", async () => {
    const { f } = fake(401, { code: "invalid_credentials", title: "Sign-in failed", detail: "The e-mail or password is not correct" });
    const e = await new Api("https://pbx", null, f).signIn("a", "b", "c").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 401, code: "invalid_credentials", message: "The e-mail or password is not correct" });
  });

  it("explains an unreachable server or a server that is not ZenConnect", async () => {
    const down = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    await expect(new Api("https://pbx:9443", null, down).me()).rejects.toMatchObject({ code: "unreachable", message: expect.stringContaining("certificate") });
    const html = fake(200, "<html>hello</html>").f;
    await expect(new Api("https://pbx", "t", html).me()).rejects.toMatchObject({ code: "bad_response" });
  });

  it("reads the agent's own state from the live snapshot and sets it through agent/control", async () => {
    const { f, calls } = fake(200, { agents: [{ extension: "1002", state: "away" }, { extension: "1001", state: "available", since: 5, handled: 3, talk_seconds: 60 }] });
    const api = new Api("https://pbx", "t", f);
    expect(await api.agent("tid", "1001")).toEqual({ state: "available", since: 5, handled: 3, talk_seconds: 60, reason: null });
    expect(await api.agent("tid", "1009")).toBeNull();
    await api.setAgentState("tid", "away");
    expect(calls[2]!.url).toBe("https://pbx/api/v1/tenants/tid/agent/control");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ action: "set_state", state: "away" });
  });
});
