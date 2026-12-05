// Client for the ZenConnect console API (services/web-admin, /api/v1) with a bearer token
// from POST /auth/token. Used by the service worker; works with any fetch (tests pass a fake).
import type { AgentInfo, AgentState, SipLogin, Tenant, User } from "./types";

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

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    else headers["x-requested-with"] = "zenconnect";
    let res: Response;
    try {
      res = await this.f(`${this.server}/api/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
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

  signIn(email: string, password: string, deviceName: string) {
    return this.call<TokenResponse>("POST", "/auth/token", { email, password, client: "chrome-extension", device_name: deviceName });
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
  async agent(tid: string, ext: string): Promise<AgentInfo | null> {
    const s = await this.call<{ agents?: Array<AgentInfo & { extension: string }> }>("GET", `/tenants/${tid}/live/snapshot`);
    const a = s.agents?.find((x) => x.extension === ext);
    return a ? { state: a.state, since: a.since, handled: a.handled, talk_seconds: a.talk_seconds, reason: a.reason ?? null } : null;
  }
  setAgentState(tid: string, state: AgentState) {
    return this.call<{ accepted: boolean }>("POST", `/tenants/${tid}/agent/control`, { action: "set_state", state });
  }
}
