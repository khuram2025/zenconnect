// Client for the ZenConnect console API (services/web-admin, /api/v1) with a bearer token
// from POST /auth/token. Used by the service worker; works with any fetch (tests pass a fake).
import type { AgentProfile, AwayReason, Credentials, DirectoryResult, SettableState, SipLogin, Tenant, User, VoicemailBox } from "./types";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface TokenResponse { access_token: string; token_type: "Bearer"; expires_in: number; user: User; tenants: Tenant[] }

type Fetch = typeof fetch;

/** Friendly text for a fetch that never reached the server. */
export function unreachable(server: string): string {
  return `Can't reach ${server}. Check the address, that this computer is on the same network, and that Chrome trusts the server's certificate (install the appliance's CA certificate).`;
}

export class Api {
  constructor(private server: string, private token: string | null, private f: Fetch = (...a) => fetch(...a)) {}

  private async call<T>(method: string, path: string, body?: unknown, raw?: { bytes: ArrayBuffer | Uint8Array; type: string }): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (raw) headers["content-type"] = raw.type || "application/octet-stream";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    else headers["x-requested-with"] = "zenconnect";
    let res: Response;
    try {
      res = await this.f(`${this.server}/api/v1${path}`, {
        method,
        headers,
        body: raw ? (raw.bytes as BodyInit) : body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(raw ? 120_000 : 15_000),
      });
    } catch {
      throw new ApiError(0, "unreachable", unreachable(this.server));
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const code = typeof json?.code === "string" ? json.code : res.status === 401 ? "unauthorized" : "error";
      const msg = typeof json?.detail === "string" ? json.detail : typeof json?.title === "string" ? json.title : `The server answered ${res.status}`;
      throw new ApiError(res.status, code, msg);
    }
    if (json === null) throw new ApiError(res.status, "bad_response", "This does not look like a ZenConnect server.");
    return json as T;
  }

  signIn(c: Credentials, deviceName: string) {
    const who = "email" in c ? { email: c.email.trim() } : { ...(c.tenant ? { tenant: c.tenant } : {}), extension: c.extension.trim() };
    return this.call<TokenResponse>("POST", "/auth/token", { ...who, password: c.password, client: "chrome-extension", device_name: deviceName });
  }
  signOut() {
    return this.call<void>("POST", "/auth/token/revoke", {});
  }
  me() {
    return this.call<{ user: User; tenants: Tenant[] }>("GET", "/auth/me");
  }
  sipLogin(tid: string) {
    return this.call<SipLogin>("GET", `/tenants/${tid}/agent/sip`);
  }
  /** Call-center profile: eligible, ACD state, own queues (services/web-admin routes/phone.ts). */
  agentProfile(tid: string) {
    return this.call<AgentProfile>("GET", `/tenants/${tid}/agent/profile`);
  }
  /** Availability; `available` also finishes wrap-up. */
  setAcdState(tid: string, state: SettableState, reason?: AwayReason) {
    return this.call<{ ok: boolean; pending: boolean; state: string | null }>("PUT", `/tenants/${tid}/agent/state`, state === "away" ? { state, reason: reason ?? "other" } : { state });
  }
  directory(tid: string, q: string) {
    const s = q.trim();
    return this.call<DirectoryResult>("GET", `/tenants/${tid}/directory${s ? `?q=${encodeURIComponent(s)}` : ""}`);
  }
  voicemail(tid: string) {
    return this.call<VoicemailBox>("GET", `/tenants/${tid}/me/voicemail`);
  }
  voicemailAction(tid: string, id: string, action: "read" | "unread" | "delete") {
    const path = `/tenants/${tid}/me/voicemail/${encodeURIComponent(id)}`;
    return action === "delete" ? this.call<void>("DELETE", path) : this.call<unknown>("POST", path, { action });
  }
  /** One voicemail message's audio (the popup cannot hold the token, so the worker fetches it). */
  voicemailAudio(tid: string, id: string): Promise<{ type: string; bytes: ArrayBuffer }> {
    return this.binary(`/tenants/${tid}/me/voicemail/${encodeURIComponent(id)}/audio`, "audio/wav");
  }

  // -------------------------------------------------------------------------------------------
  // Presence and team chat: services/collab through the console (/api/v1/svc/collab/...).
  // -------------------------------------------------------------------------------------------

  /** A collab call; `path` is relative to tenants/{tid}/ (for example "people?q=ann"). */
  collab<T>(tid: string, method: string, path: string, body?: unknown) {
    return this.call<T>(method, `/svc/collab/tenants/${tid}/${path}`, body);
  }
  /** Uploads a file to a conversation (sent later with a message's file_ids). */
  collabUpload<T>(tid: string, conversationId: string, filename: string, type: string, bytes: Uint8Array) {
    return this.call<T>("POST", `/svc/collab/tenants/${tid}/conversations/${conversationId}/files?filename=${encodeURIComponent(filename)}`, undefined, { bytes, type });
  }
  collabFile(tid: string, conversationId: string, fileId: string) {
    return this.binary(`/svc/collab/tenants/${tid}/conversations/${conversationId}/files/${fileId}`, "application/octet-stream");
  }

  private async binary(path: string, fallbackType: string): Promise<{ type: string; bytes: ArrayBuffer }> {
    let res: Response;
    try {
      res = await this.f(`${this.server}/api/v1${path}`, {
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new ApiError(0, "unreachable", unreachable(this.server));
    }
    if (!res.ok) {
      let msg = `The server answered ${res.status}`;
      let code = res.status === 401 ? "unauthorized" : "error";
      try {
        const j = (await res.json()) as { detail?: string; title?: string; code?: string };
        msg = j.detail ?? j.title ?? msg;
        code = j.code ?? code;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, code, msg);
    }
    return { type: res.headers.get("content-type") ?? fallbackType, bytes: await res.arrayBuffer() };
  }
}
