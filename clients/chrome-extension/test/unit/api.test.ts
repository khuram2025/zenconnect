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
    const r = await new Api("https://pbx:9443", null, f).signIn({ email: " a@b.c ", password: "pw" }, "Chrome on Linux");
    expect(r.user.extension).toBe("1001");
    expect(calls[0]!.url).toBe("https://pbx:9443/api/v1/auth/token");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "a@b.c", password: "pw", client: "chrome-extension", device_name: "Chrome on Linux" });
    expect(calls[0]!.init.credentials).toBe("omit");
    expect((calls[0]!.init.headers as Record<string, string>)["x-requested-with"]).toBe("zenconnect");
  });

  it("signs in with company + extension (no e-mail field sent)", async () => {
    const { f, calls } = fake(200, { access_token: "t", token_type: "Bearer", expires_in: 1, user: { extension: "1002" }, tenants: [] });
    await new Api("https://pbx", null, f).signIn({ tenant: "acme", extension: " 1002 ", password: "pw" }, "Chrome");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ tenant: "acme", extension: "1002", password: "pw", client: "chrome-extension", device_name: "Chrome" });
  });

  it("sends the bearer token on every call", async () => {
    const { f, calls } = fake(200, { extension: "1001", sip_domain: "acme.local", ha1: "x", display_name: "A", wss_url: null });
    await new Api("https://pbx:9443", "tok", f).sipLogin("tid-1");
    expect(calls[0]!.url).toBe("https://pbx:9443/api/v1/tenants/tid-1/agent/sip");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("turns problem+json errors into messages people can read", async () => {
    const { f } = fake(401, { code: "invalid_credentials", title: "Sign-in failed", detail: "The e-mail or password is not correct" });
    const e = await new Api("https://pbx", null, f).signIn({ email: "a", password: "b" }, "c").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 401, code: "invalid_credentials", message: "The e-mail or password is not correct" });
  });

  it("explains an unreachable server or a server that is not ZenConnect", async () => {
    const down = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    await expect(new Api("https://pbx:9443", null, down).me()).rejects.toMatchObject({ code: "unreachable", message: expect.stringContaining("certificate") });
    const html = fake(200, "<html>hello</html>").f;
    await expect(new Api("https://pbx", "t", html).me()).rejects.toMatchObject({ code: "bad_response" });
  });

  it("reads the call-center profile and sets availability with a reason only for away", async () => {
    const { f, calls } = fake(200, { eligible: false, reason: "not_an_agent" });
    const api = new Api("https://pbx", "t", f);
    expect(await api.agentProfile("tid")).toEqual({ eligible: false, reason: "not_an_agent" });
    expect(calls[0]!.url).toBe("https://pbx/api/v1/tenants/tid/agent/profile");
    await api.setAcdState("tid", "away", "lunch");
    await api.setAcdState("tid", "available");
    expect(calls[1]!.init.method).toBe("PUT");
    expect(calls[1]!.url).toBe("https://pbx/api/v1/tenants/tid/agent/state");
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ state: "away", reason: "lunch" });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ state: "available" });
  });

  it("searches the directory and acts on own voicemail only through /me", async () => {
    const { f, calls } = fake(200, { items: [], truncated: false });
    const api = new Api("https://pbx", "t", f);
    await api.directory("tid", " bo b ");
    await api.directory("tid", "");
    await api.voicemailAction("tid", "0b0e7d4c-1111-4222-8333-944444444444", "read");
    expect(calls[0]!.url).toBe("https://pbx/api/v1/tenants/tid/directory?q=bo%20b");
    expect(calls[1]!.url).toBe("https://pbx/api/v1/tenants/tid/directory");
    expect(calls[2]!.url).toBe("https://pbx/api/v1/tenants/tid/me/voicemail/0b0e7d4c-1111-4222-8333-944444444444");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ action: "read" });
    const del = fake(204, undefined);
    await new Api("https://pbx", "t", del.f).voicemailAction("tid", "x", "delete");
    expect(del.calls[0]!.init.method).toBe("DELETE");
  });

  it("fetches voicemail audio with the bearer token and reports server problems", async () => {
    const ok = (async () => new Response(new Uint8Array([82, 73, 70, 70]), { status: 200, headers: { "content-type": "audio/wav" } })) as unknown as typeof fetch;
    const r = await new Api("https://pbx", "t", ok).voicemailAudio("tid", "id");
    expect(r.type).toBe("audio/wav");
    expect(new Uint8Array(r.bytes)).toEqual(new Uint8Array([82, 73, 70, 70]));
    const gone = fake(404, { code: "audio_missing", detail: "The recording is gone" });
    await expect(new Api("https://pbx", "t", gone.f).voicemailAudio("tid", "id")).rejects.toMatchObject({ status: 404, code: "audio_missing" });
  });
});

describe("Api: collab through the console", () => {
  it("calls /svc/collab/tenants/{tid}/ with the bearer token", async () => {
    const { f, calls } = fake(200, { items: [] });
    await new Api("https://pbx", "tok", f).collab("tid", "GET", "people?limit=500");
    expect(calls[0]!.url).toBe("https://pbx/api/v1/svc/collab/tenants/tid/people?limit=500");
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer tok");
  });
  it("uploads files as raw bytes with their type, and downloads them", async () => {
    const { f, calls } = fake(201, { id: "f1", filename: "a b.png", content_type: "image/png", size: 3 });
    const r = await new Api("https://pbx", "tok", f).collabUpload<{ id: string }>("tid", "conv", "a b.png", "image/png", new Uint8Array([1, 2, 3]));
    expect(r.id).toBe("f1");
    expect(calls[0]!.url).toBe("https://pbx/api/v1/svc/collab/tenants/tid/conversations/conv/files?filename=a%20b.png");
    expect(new Headers(calls[0]!.init.headers).get("content-type")).toBe("image/png");
    expect(calls[0]!.init.body).toBeInstanceOf(Uint8Array);
    const get = (async () => new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    const file = await new Api("https://pbx", "tok", get).collabFile("tid", "conv", "f1");
    expect(file.type).toBe("image/png");
    expect(file.bytes.byteLength).toBe(2);
  });
  it("reports a missing collab service with its code", async () => {
    const { f } = fake(503, { code: "service_not_installed", detail: "The collab service is not part of this installation yet." });
    await expect(new Api("https://pbx", "tok", f).collab("tid", "GET", "me")).rejects.toMatchObject({ status: 503, code: "service_not_installed" });
  });
});
