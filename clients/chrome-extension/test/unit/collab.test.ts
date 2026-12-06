import { describe, expect, it } from "vitest";
import type { Conversation, Message, Presence } from "../../src/core/collab";
import {
  clearUntil, collabPathOk, convTitle, decodeMentions, dotClass, encodeMentions, mentionQuery, parseSse, plainText,
  presenceLine, rows, segments, shouldNotify, sortConversations, summarize, systemText, toEvent, upsertMessage,
} from "../../src/core/collab";
import { CollabLink } from "../../src/core/collab-link";

const ME = "a11ce000-0000-4000-8000-000000000001";
const BOB = "b0b00000-0000-4000-8000-000000000002";
const names: Record<string, string> = { [ME]: "Alice Agent", [BOB]: "Bob Builder" };
const nameOf = (id: string) => names[id] ?? "Someone";

function pres(p: Partial<Presence>): Presence {
  return { user_id: BOB, extension: "1002", availability: "available", activity: null, label: "Available", status: "auto", status_until: null, message: null, message_emoji: null, message_until: null, agent_state: null, agent_reason: null, clients: ["web"], on_call_since: null, since: new Date().toISOString(), last_seen_at: null, ...p };
}
function msg(p: Partial<Message>): Message {
  return { id: crypto.randomUUID(), conversation_id: "c1", seq: 1, sender_id: BOB, kind: "text", body: "hi", reply_to: null, mentions: [], meta: {}, client_id: null, files: [], reactions: [], created_at: "2026-12-05T10:00:00Z", edited_at: null, deleted_at: null, ...p };
}
function conv(p: Omit<Partial<Conversation>, "me"> & { me?: Partial<Conversation["me"]> }): Conversation {
  const { me, ...rest } = p;
  return {
    id: "c1", kind: "direct", title: null, topic: null, created_by: ME, created_at: "2026-12-05T09:00:00Z", updated_at: "2026-12-05T09:00:00Z", last_seq: 0, last_message_at: null, last_message: null,
    members: [{ user_id: ME, role: "member", last_read_seq: 0, last_read_at: null }, { user_id: BOB, role: "member", last_read_seq: 0, last_read_at: null }],
    me: { role: "member", last_read_seq: 0, muted: false, pinned: false, hidden: false, unread: 0, mention_unread: 0, ...me },
    ...rest,
  };
}

describe("server-sent events", () => {
  it("splits complete events, keeps the rest, ignores comments, joins data lines", () => {
    const a = parseSse(': keep-alive\n\ndata: {"type":"hello","data":{"connection_id":"x"}}\r\n\r\ndata: {"type":"typ');
    expect(a.events).toEqual(['{"type":"hello","data":{"connection_id":"x"}}']);
    expect(a.rest).toBe('data: {"type":"typ');
    const b = parseSse(`${a.rest}ing","data":{}}\n\n`);
    expect(b.events).toEqual(['{"type":"typing","data":{}}']);
    expect(parseSse("event: x\ndata: one\ndata: two\n\n").events).toEqual(["one\ntwo"]);
  });
  it("accepts only {type, data} frames", () => {
    expect(toEvent('{"type":"typing","data":{"conversation_id":"c"}}')?.type).toBe("typing");
    expect(toEvent("not json")).toBeNull();
    expect(toEvent('{"type":"x"}')).toBeNull();
  });
});

describe("presence", () => {
  it("dot classes include the call ring", () => {
    expect(dotClass(pres({ availability: "busy", activity: "on_call" }))).toBe("pr-busy pr-call");
    expect(dotClass(pres({ availability: "dnd" }))).toBe("pr-dnd");
    expect(dotClass(null)).toBe("pr-offline");
  });
  it("adds how long someone has been on a call", () => {
    const now = Date.parse("2026-12-05T10:10:00Z");
    expect(presenceLine(pres({ label: "On a call", activity: "on_call", on_call_since: "2026-12-05T10:03:00Z" }), now)).toBe("On a call · 7 min");
    expect(presenceLine(pres({ label: "At lunch", activity: "break" }), now)).toBe("At lunch");
  });
  it("clear-after choices", () => {
    const now = new Date(2026, 11, 5, 10, 0, 0); // a Saturday
    expect(clearUntil("never", now)).toBeUndefined();
    expect(Date.parse(clearUntil("1h", now)!) - now.getTime()).toBe(3_600_000);
    const today = new Date(clearUntil("today", now)!);
    expect([today.getDate(), today.getHours(), today.getMinutes()]).toEqual([5, 23, 59]);
    expect(new Date(clearUntil("week", now)!).getDay()).toBe(0); // through Sunday
  });
});

describe("message text", () => {
  it("renders mentions, bold, italic, code and links as segments (never HTML)", () => {
    const s = segments(`Hi <@${ME}>, see **this** and \`code\` at https://example.com/x. _soon_ <b>no</b>`, nameOf, ME);
    expect(s).toEqual([
      { t: "text", v: "Hi " },
      { t: "mention", id: ME, name: "Alice Agent", me: true },
      { t: "text", v: ", see " },
      { t: "bold", v: "this" },
      { t: "text", v: " and " },
      { t: "code", v: "code" },
      { t: "text", v: " at " },
      { t: "link", v: "https://example.com/x", href: "https://example.com/x" },
      { t: "text", v: ". " },
      { t: "italic", v: "soon" },
      { t: "text", v: " <b>no</b>" },
    ]);
    // snake_case words are not italics
    expect(segments("call some_long_name now", nameOf, ME)).toEqual([{ t: "text", v: "call some_long_name now" }]);
    expect(segments("javascript:alert(1)", nameOf, ME)).toEqual([{ t: "text", v: "javascript:alert(1)" }]);
  });
  it("plain text for previews and notifications", () => {
    expect(plainText(`**Heads up** <@${BOB}>:\n\`queue 3\` is _long_`, nameOf)).toBe("Heads up @Bob Builder: queue 3 is long");
  });
  it("mentions round-trip between the composer and the wire format", () => {
    const picked = [{ id: BOB, name: "Bob Builder" }, { id: ME, name: "Alice" }];
    const body = encodeMentions("@Bob Builder and @Alice, not @Alicex or email@Bob Builder", picked);
    expect(body).toBe(`<@${BOB}> and <@${ME}>, not @Alicex or email<@${BOB}>`);
    expect(decodeMentions(`<@${BOB}> hi <@${BOB}>`, nameOf)).toEqual({ text: "@Bob Builder hi @Bob Builder", picked: [{ id: BOB, name: "Bob Builder" }] });
  });
  it("finds the @query being typed", () => {
    expect(mentionQuery("Thanks @Ca", 10)).toEqual({ start: 7, q: "Ca" });
    expect(mentionQuery("@Carol Le", 9)).toEqual({ start: 0, q: "Carol Le" });
    expect(mentionQuery("mail@host", 9)).toBeNull();
    expect(mentionQuery("Thanks @Carol Lead for", 22)).toBeNull();
  });
});

describe("conversations", () => {
  it("titles: the other person, the group title, or member first names", () => {
    expect(convTitle(conv({}), ME, nameOf)).toBe("Bob Builder");
    expect(convTitle(conv({ kind: "group", title: "Sales" }), ME, nameOf)).toBe("Sales");
    expect(convTitle(conv({ kind: "group" }), ME, nameOf)).toBe("Bob");
  });
  it("unread totals count muted chats only for mentions", () => {
    expect(summarize([conv({ me: { unread: 3, mention_unread: 1 } }), conv({ id: "c2", me: { unread: 5, mention_unread: 0, muted: true } }), conv({ id: "c3", me: { unread: 4, mention_unread: 2, muted: true } })])).toEqual({ unread: 5, mentions: 3, conversations: 2 });
  });
  it("sorts pinned first, then newest", () => {
    const a = conv({ id: "a", last_message_at: "2026-12-05T10:00:00Z" });
    const b = conv({ id: "b", last_message_at: "2026-12-05T11:00:00Z" });
    const c = conv({ id: "c", last_message_at: "2026-12-04T10:00:00Z", me: { pinned: true } });
    expect(sortConversations([a, b, c]).map((x) => x.id)).toEqual(["c", "b", "a"]);
  });
  it("rows: day lines, a New line before the first unread from someone else, sender runs", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const list = [
      msg({ seq: 1, created_at: "2026-12-04T10:00:00Z" }),
      msg({ seq: 2, sender_id: ME, created_at: "2026-12-05T10:00:00Z" }),
      msg({ seq: 3, created_at: "2026-12-05T10:01:00Z" }),
      msg({ seq: 4, created_at: "2026-12-05T10:02:00Z" }),
      msg({ seq: 5, created_at: "2026-12-05T10:30:00Z" }),
    ];
    const r = rows(list, { unreadAfter: 2, meId: ME, now });
    expect(r.map((x) => (x.kind === "msg" ? `${x.m.seq}${x.first ? "F" : ""}${x.last ? "L" : ""}` : x.kind))).toEqual(["day", "1FL", "day", "2FL", "unread", "3F", "4L", "5FL"]);
  });
  it("replaces a message being sent by its client id and keeps seq order", () => {
    const pending = msg({ id: "zc-1", seq: 0, client_id: "zc-1", sender_id: ME });
    const list = upsertMessage([msg({ seq: 1 }), pending], msg({ id: "m9", seq: 2, client_id: "zc-1", sender_id: ME }));
    expect(list.map((m) => m.id)).toEqual([list[0]!.id, "m9"]);
    expect(list).toHaveLength(2);
  });
  it("system messages", () => {
    expect(systemText(msg({ kind: "system", sender_id: ME, meta: { action: "created", title: "Sales" } }), nameOf, ME, "group")).toBe('You created the group "Sales"');
    expect(systemText(msg({ kind: "system", sender_id: BOB, meta: { action: "member_removed", user_id: ME } }), nameOf, ME)).toBe("Bob Builder removed you");
  });
});

describe("notifications", () => {
  const base = { meId: ME, conv: conv({}), myAvailability: "available" as const, viewing: null, prefs: undefined };
  it("notify for others' messages", () => {
    expect(shouldNotify({ ...base, message: msg({}) })).toBe(true);
  });
  it("not for my own, system, the open chat, DND, or a muted chat unless I am mentioned", () => {
    expect(shouldNotify({ ...base, message: msg({ sender_id: ME }) })).toBe(false);
    expect(shouldNotify({ ...base, message: msg({ kind: "system" }) })).toBe(false);
    expect(shouldNotify({ ...base, message: msg({}), viewing: "c1" })).toBe(false);
    expect(shouldNotify({ ...base, message: msg({}), myAvailability: "dnd" })).toBe(false);
    const muted = conv({ me: { muted: true } });
    expect(shouldNotify({ ...base, conv: muted, message: msg({}) })).toBe(false);
    expect(shouldNotify({ ...base, conv: muted, message: msg({ mentions: [ME] }) })).toBe(true);
  });
});

describe("collab paths the popup may use", () => {
  const id = "0b0e7d4c-1111-4222-8333-944444444401";
  it("allows the API's own paths", () => {
    for (const p of ["me", "me/status", "people?limit=500", `people/${id}`, `favorites/${id}`, "conversations?limit=200", `conversations/${id}/messages?before=10&limit=50`, `conversations/${id}/messages/${id}/reactions/%F0%9F%91%8D`, `conversations/${id}/members/${id}`, "search?q=hello"]) {
      expect(collabPathOk(p), p).toBe(true);
    }
  });
  it("refuses anything else", () => {
    for (const p of ["stream", "../../auth/me", `conversations/${id}/../x`, "conversations/x", "admin", `conversations/${id}/files`, "me?x#y"]) {
      expect(collabPathOk(p), p).toBe(false);
    }
  });
});

describe("CollabLink", () => {
  function sse(chunks: string[], status = 200) {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } }), { status, headers: { "content-type": "text/event-stream" } });
  }
  it("streams with the bearer token, reports live, and reconnects after the stream ends", async () => {
    const urls: Array<{ url: string; auth: string | null }> = [];
    const events: string[] = [];
    const states: string[] = [];
    let n = 0;
    const f = (async (url: string, init: RequestInit) => {
      urls.push({ url, auth: new Headers(init.headers).get("authorization") });
      n++;
      return sse([`data: {"type":"hello","data":{"connection_id":"c${n}","user_id":"u","client":"chrome","server_time":""}}\n\n`, 'data: {"type":"typing","data":{"conversation_id":"x","user_id":"y"}}\n\n']);
    }) as unknown as typeof fetch;
    const link = new CollabLink({ server: "https://pbx", token: "tok", tenantId: "tid", fetch: f, retryMs: 5, onEvent: (e) => events.push(e.type), onStatus: (s) => states.push(s.state), onUnauthorized: () => {} });
    link.start();
    await new Promise((r) => setTimeout(r, 60));
    link.stop();
    expect(urls[0]).toEqual({ url: "https://pbx/api/v1/svc/collab/tenants/tid/stream?client=chrome", auth: "Bearer tok" });
    expect(urls.length).toBeGreaterThanOrEqual(2);
    expect(events.slice(0, 4)).toEqual(["hello", "typing", "hello", "typing"]);
    expect(states).toContain("live");
    expect(states.at(-1)).toBe("off");
  });
  it("stops on 401 and waits long when collab is not installed", async () => {
    let unauthorized = 0;
    const link401 = new CollabLink({ server: "https://pbx", token: "t", tenantId: "tid", fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch, onEvent: () => {}, onStatus: () => {}, onUnauthorized: () => unauthorized++ });
    link401.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(unauthorized).toBe(1);

    let calls = 0;
    const statuses: string[] = [];
    const missing = new CollabLink({
      server: "https://pbx", token: "t", tenantId: "tid", retryMs: 5, unavailableRetryMs: 10_000,
      fetch: (async () => { calls++; return new Response(JSON.stringify({ code: "service_not_installed" }), { status: 503 }); }) as unknown as typeof fetch,
      onEvent: () => {}, onStatus: (s) => statuses.push(s.state), onUnauthorized: () => {},
    });
    missing.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
    expect(missing.snapshot.state).toBe("unavailable");
    missing.stop();
  });
});

describe("lineText (phone-only extensions)", () => {
  const blf = (state: "idle" | "ringing" | "on_call" | "on_hold", registered?: boolean | null) => ({ extension: "1100", state, user_id: null, since: null, registered });
  it("shows calls first, then whether a phone is signed in", async () => {
    const { lineText } = await import("../../src/core/collab");
    expect(lineText(blf("ringing", true), true)).toBe("Ringing");
    expect(lineText(blf("on_call"), false)).toBe("On a call");
    expect(lineText(blf("on_hold"), false)).toBe("On hold");
    expect(lineText(blf("idle", true), true)).toBe("Phone online");
    expect(lineText(blf("idle", false), false)).toBe("Phone offline");
    expect(lineText(blf("idle"), true)).toBe("Phone offline");
    expect(lineText(null, true)).toBe("Phone offline");
    expect(lineText(blf("idle"), false)).toBe("Free");
  });
});
