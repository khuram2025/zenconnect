// Presence and team chat in the background: holds the live stream (which keeps the person
// "online in Chrome"), reports idle, keeps the unread totals for the toolbar badge, and decides
// which new messages deserve a desktop notification. Lives in the offscreen document because the
// service worker may be stopped at any time and would drop the stream.
import { Api, ApiError } from "../core/api";
import type { ChatSummary, CollabEvent, Conversation, LinkStatus, Me, Message, Person } from "../core/collab";
import { convTitle, plainText, shouldNotify, summarize } from "../core/collab";
import { CollabLink } from "../core/collab-link";
import type { Msg } from "../core/types";

const send = (m: Msg) => chrome.runtime.sendMessage(m).catch(() => {});

interface Session { server: string; token: string; tenantId: string; userId: string }

export class CollabAgent {
  private link: CollabLink | null = null;
  private s: Session | null = null;
  private api: Api | null = null;
  private me: Me | null = null;
  private people = new Map<string, Person>();
  private convs = new Map<string, Conversation>();
  private idle = false;
  private sound = true;
  private connectionId: string | null = null;
  /** Conversations open in a popup right now (from the popup's port), so they don't notify. */
  private viewing = new Map<chrome.runtime.Port, string | null>();
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSummary = "";

  constructor() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== "chat-view") return;
      this.viewing.set(port, null);
      port.onMessage.addListener((m: { conversationId?: string | null }) => this.viewing.set(port, m.conversationId ?? null));
      port.onDisconnect.addListener(() => this.viewing.delete(port));
    });
  }

  get status(): LinkStatus {
    return this.link?.snapshot ?? { state: "off", connectionId: null, error: null };
  }

  start(s: Session & { idle: boolean }) {
    this.idle = s.idle;
    const same = this.s && this.s.server === s.server && this.s.token === s.token && this.s.tenantId === s.tenantId && this.s.userId === s.userId;
    if (same && this.link) return;
    this.stop();
    this.s = { server: s.server, token: s.token, tenantId: s.tenantId, userId: s.userId };
    this.api = new Api(s.server, s.token);
    this.link = new CollabLink({
      server: s.server,
      token: s.token,
      tenantId: s.tenantId,
      onEvent: (e) => this.onEvent(e),
      onStatus: (st) => {
        if (st.state !== "live") this.connectionId = null;
        send({ to: "background", type: "collab-link", status: st });
        send({ to: "ui", type: "collab-link", status: st });
      },
      onUnauthorized: () => send({ to: "background", type: "collab-unauthorized" }),
    });
    this.link.start();
  }

  stop() {
    this.link?.stop();
    this.link = null;
    this.s = null;
    this.api = null;
    this.me = null;
    this.people.clear();
    this.convs.clear();
    this.lastSummary = "";
  }

  setSound(on: boolean) {
    this.sound = on;
  }

  /** The person went idle or came back (chrome.idle, from the service worker). */
  setIdle(idle: boolean) {
    if (idle === this.idle) return;
    this.idle = idle;
    this.reportIdle();
  }

  private reportIdle() {
    if (!this.api || !this.s || !this.connectionId) return;
    this.api.collab(this.s.tenantId, "POST", "me/activity", { connection_id: this.connectionId, idle: this.idle }).catch(() => {});
  }

  private nameOf = (id: string) => (id === this.s?.userId ? (this.me?.user.display_name ?? "You") : this.people.get(id)?.display_name ?? "Someone");

  private onEvent(e: CollabEvent) {
    send({ to: "ui", type: "collab-event", event: e });
    switch (e.type) {
      case "hello":
        this.connectionId = e.data.connection_id;
        if (this.idle) this.reportIdle();
        void this.loadAll();
        break;
      case "me.updated":
        this.me = e.data;
        break;
      case "presence.changed":
        if (this.me && e.data.user_id === this.s?.userId) this.me = { ...this.me, presence: e.data };
        {
          const p = this.people.get(e.data.user_id);
          if (p) this.people.set(p.user_id, { ...p, presence: e.data });
        }
        break;
      case "person.updated":
        void this.loadPerson(e.data.user_id);
        break;
      case "message.created":
        void this.onMessage(e.data.message);
        this.scheduleReload();
        break;
      case "read.updated":
        if (e.data.user_id === this.s?.userId) this.scheduleReload(150);
        break;
      case "conversation.created":
      case "conversation.updated":
      case "conversation.removed":
      case "message.deleted":
        this.scheduleReload();
        break;
    }
  }

  private async loadAll() {
    if (!this.api || !this.s) return;
    const { tenantId } = this.s;
    try {
      const [me, people] = await Promise.all([
        this.api.collab<Me>(tenantId, "GET", "me"),
        this.api.collab<{ items: Person[] }>(tenantId, "GET", "people?limit=500"),
      ]);
      this.me = me;
      this.people = new Map(people.items.map((p) => [p.user_id, p]));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) send({ to: "background", type: "collab-unauthorized" });
    }
    await this.reloadConversations();
  }

  private async loadPerson(id: string) {
    if (!this.api || !this.s) return;
    try {
      const p = await this.api.collab<Person>(this.s.tenantId, "GET", `people/${id}`);
      this.people.set(id, p);
    } catch {
      this.people.delete(id);
    }
  }

  private scheduleReload(ms = 400) {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      void this.reloadConversations();
    }, ms);
  }

  private async reloadConversations() {
    if (!this.api || !this.s) return;
    try {
      const r = await this.api.collab<{ items: Conversation[] }>(this.s.tenantId, "GET", "conversations?limit=200");
      this.convs = new Map(r.items.map((c) => [c.id, c]));
      this.publishSummary(summarize(r.items));
    } catch {
      /* keep the last totals */
    }
  }

  private publishSummary(s: ChatSummary) {
    const key = JSON.stringify(s);
    if (key === this.lastSummary) return;
    this.lastSummary = key;
    send({ to: "background", type: "chat-summary", summary: s });
  }

  private viewingNow(conversationId: string): boolean {
    for (const v of this.viewing.values()) if (v === conversationId) return true;
    return false;
  }

  private async onMessage(m: Message) {
    if (!this.s || m.sender_id === this.s.userId || m.kind === "system") return;
    // Read the conversation fresh: it may be new, or just muted in another app.
    let conv = this.convs.get(m.conversation_id);
    const fresh = this.api ? await this.api.collab<Conversation>(this.s.tenantId, "GET", `conversations/${m.conversation_id}`).catch(() => undefined) : undefined;
    if (fresh) this.convs.set(fresh.id, (conv = fresh));
    if (m.sender_id && !this.people.has(m.sender_id)) await this.loadPerson(m.sender_id);
    const notify = shouldNotify({
      message: m,
      meId: this.s.userId,
      conv,
      myAvailability: this.me?.presence.availability,
      viewing: this.viewingNow(m.conversation_id) ? m.conversation_id : null,
      prefs: undefined,
    });
    if (!notify) return;
    const sender = m.sender_id ? this.nameOf(m.sender_id) : "Someone";
    const title = conv && conv.kind !== "direct" ? `${sender} in ${convTitle(conv, this.s.userId, this.nameOf)}` : sender;
    let text = m.kind === "call" ? `Shared a call${m.meta?.name || m.meta?.number ? `: ${String(m.meta.name ?? m.meta.number)}` : ""}` : plainText(m.body, this.nameOf);
    if (!text && m.files.length) text = m.files.length === 1 ? `Sent ${m.files[0]!.filename}` : `Sent ${m.files.length} files`;
    const mention = m.mentions.includes(this.s.userId);
    send({ to: "background", type: "chat-notify", conversationId: m.conversation_id, seq: m.seq, title, message: text || "New message", mention });
    if (this.sound) chime(mention);
  }
}

let audio: AudioContext | null = null;
/** A soft two-note chime (no audio file needed). */
function chime(mention: boolean) {
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime;
    const notes = mention ? [784, 1047, 1319] : [880, 1175];
    notes.forEach((f, i) => {
      const o = audio!.createOscillator();
      const g = audio!.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.11);
      g.gain.exponentialRampToValueAtTime(0.12, t + i * 0.11 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.11 + 0.25);
      o.connect(g).connect(audio!.destination);
      o.start(t + i * 0.11);
      o.stop(t + i * 0.11 + 0.3);
    });
  } catch {
    /* no audio output */
  }
}
