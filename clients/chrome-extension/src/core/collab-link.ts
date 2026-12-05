// The live presence and chat stream (GET .../svc/collab/tenants/{tid}/stream?client=chrome).
// EventSource cannot send a bearer token, so this reads the server-sent events with fetch.
// It reconnects by itself: 3 s after a drop (growing to 30 s while it keeps failing), and every
// 2 minutes while the server says collab is not installed. A stream that goes quiet for longer
// than the server's 25 s keep-alive allows is treated as dropped.
import type { CollabEvent, LinkStatus } from "./collab";
import { parseSse, toEvent } from "./collab";

type Fetch = typeof fetch;

export interface LinkOptions {
  server: string;
  token: string;
  tenantId: string;
  fetch?: Fetch;
  onEvent: (e: CollabEvent) => void;
  onStatus: (s: LinkStatus) => void;
  /** The token was refused: the session ended. */
  onUnauthorized: () => void;
  retryMs?: number;
  maxRetryMs?: number;
  unavailableRetryMs?: number;
  /** No bytes for this long means the connection is dead. */
  silenceMs?: number;
}

export class CollabLink {
  private stopped = false;
  private ac: AbortController | null = null;
  private wake: (() => void) | null = null;
  private status: LinkStatus = { state: "off", connectionId: null, error: null };
  private failures = 0;
  readonly key: string;

  constructor(private o: LinkOptions) {
    this.key = `${o.server}|${o.tenantId}|${o.token}`;
  }

  get snapshot(): LinkStatus {
    return this.status;
  }

  start() {
    this.stopped = false;
    void this.loop();
  }

  stop() {
    this.stopped = true;
    this.ac?.abort();
    this.wake?.();
    this.set({ state: "off", connectionId: null, error: null });
  }

  /** Reconnect now (for example when the network comes back). */
  kick() {
    this.failures = 0;
    this.wake?.();
  }

  private set(s: LinkStatus) {
    this.status = s;
    this.o.onStatus(s);
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    }).finally(() => {
      this.wake = null;
    });
  }

  private async loop() {
    const f = this.o.fetch ?? ((...a: Parameters<Fetch>) => fetch(...a));
    const url = `${this.o.server}/api/v1/svc/collab/tenants/${this.o.tenantId}/stream?client=chrome`;
    while (!this.stopped) {
      this.set({ state: this.failures ? "retrying" : "connecting", connectionId: null, error: this.status.error });
      const ac = new AbortController();
      this.ac = ac;
      let wait = Math.min((this.o.retryMs ?? 3000) * 2 ** Math.min(this.failures, 4), this.o.maxRetryMs ?? 30_000);
      try {
        const res = await f(url, {
          headers: { authorization: `Bearer ${this.o.token}`, accept: "text/event-stream" },
          credentials: "omit",
          cache: "no-store",
          signal: ac.signal,
        });
        if (res.status === 401) {
          this.stopped = true;
          this.set({ state: "off", connectionId: null, error: "Signed out" });
          this.o.onUnauthorized();
          return;
        }
        if (!res.ok || !res.body) {
          let code = "";
          try {
            code = ((await res.json()) as { code?: string }).code ?? "";
          } catch {
            /* not JSON */
          }
          // Not installed (503 service_not_installed), or an older console without the route (404).
          const missing = code === "service_not_installed" || res.status === 404;
          this.set({ state: missing ? "unavailable" : "retrying", connectionId: null, error: missing ? "Chat and presence are not installed on this server." : `The server answered ${res.status}` });
          if (missing) wait = this.o.unavailableRetryMs ?? 120_000;
          this.failures++;
        } else {
          await this.read(res.body, ac);
          // A stream that ran and then ended: reconnect quickly.
          this.failures = 0;
          wait = this.o.retryMs ?? 3000;
        }
      } catch (e) {
        if (this.stopped) return;
        this.failures++;
        this.set({ state: "retrying", connectionId: null, error: e instanceof Error && e.name !== "AbortError" ? `Can't reach ${this.o.server}` : this.status.error });
      } finally {
        this.ac = null;
      }
      if (this.stopped) return;
      if (this.status.state === "live") this.set({ state: "retrying", connectionId: null, error: null });
      await this.sleep(wait);
    }
  }

  private async read(body: ReadableStream<Uint8Array>, ac: AbortController) {
    const reader = body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const silence = this.o.silenceMs ?? 70_000;
    let timer = setTimeout(() => ac.abort(), silence);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        clearTimeout(timer);
        timer = setTimeout(() => ac.abort(), silence);
        buf += dec.decode(value, { stream: true });
        const { events, rest } = parseSse(buf);
        buf = rest;
        for (const data of events) {
          const e = toEvent(data);
          if (!e) continue;
          if (e.type === "hello") {
            this.failures = 0;
            this.set({ state: "live", connectionId: e.data.connection_id, error: null });
          }
          try {
            this.o.onEvent(e);
          } catch {
            /* a handler's problem must not end the stream */
          }
        }
      }
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => {});
    }
  }
}
