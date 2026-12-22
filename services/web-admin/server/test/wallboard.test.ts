import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AiHome, aiLiveFromVoiceAgent, buildBoard, forecastFor, moodFromText, moodOf, replayWeeks, snippet, topicLabel, WEEK_MS,
  type BoardConversation, type BoardInput, type DayRow, type ForecastWeeks, type QueueInfo,
} from "../src/live/board.js";
import { TenantLive } from "../src/live/projection.js";
import { axisFor, hourColumn, initialsOf, wallModel } from "@/lib/wallboard";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

/**
 * The live wallboard's board (server/src/live/board.ts, GET /tenants/:tid/wallboard/board) and the page model
 * that joins it with the live stream (web/src/lib/wallboard.ts). The first part needs no database.
 */

const SUPPORT = "11111111-1111-4111-8111-111111111111";
const SALES = "22222222-2222-4222-8222-222222222222";
const ARABIC = "33333333-3333-4333-8333-333333333333";
const queue = (id: string, name: string, x: Partial<QueueInfo> = {}): QueueInfo => ({
  id, name, display_name: name[0]!.toUpperCase() + name.slice(1), number: null, channels: ["voice", "chat"], sla_seconds: 20, goal_pct: 80, limit_pct: 5, ...x,
});
const QUEUES = [queue(SUPPORT, "support"), queue(SALES, "sales", { channels: ["voice"], goal_pct: null, limit_pct: null }), queue(ARABIC, "arabic", { display_name: "Arabic line" })];
const row = (x: Partial<DayRow>): DayRow => ({ source: "voice", hour: 9, queue_id: null, ai_agent: null, language: "en", cat: "people", ai_involved: false, n: 1, ...x });
const home = () => new AiHome([
  { agent: "Noor", language: "en", queue: "support", n: 40 },
  { agent: "Noor", language: "ar", queue: "arabic", n: 30 },
  { agent: "Noor", language: "en", queue: "sales", n: 5 },
  { agent: "account:acc-1", language: "en", queue: SUPPORT, n: 12 },
  { agent: "Sami", language: "en", queue: "a queue that was deleted", n: 9 },
], QUEUES);
const input = (x: Partial<BoardInput>): BoardInput => ({
  at: new Date("2026-12-17T06:30:00Z"), view: "all", time_zone: "Asia/Dubai", date: "2026-12-17", hour: 10, replay: null, queues: QUEUES, rows: [], home: home(),
  languages: new Map(), forecast: null, ai_live: [], people_live: [], waiting: [], ...x,
});
const conv = (x: Partial<BoardConversation>): BoardConversation => ({
  id: "ai:1", kind: "ai", channel: "voice", handler: "Noor", extension: null, queue_id: null, queue: null, topic: null, started_at: "2026-12-17T06:29:00.000Z", mood: null, language: "en", ...x,
});

describe("wallboard board: helpers", () => {
  it("replays the fewest whole weeks that put now inside a sample company's history", () => {
    const now = Date.parse("2026-12-17T06:30:00Z");
    expect(replayWeeks(now, null)).toBe(0);
    expect(replayWeeks(now, now - 5 * 60_000)).toBe(0); // history is current: nothing to replay
    expect(replayWeeks(now, now - 16 * 60_000)).toBe(1);
    expect(replayWeeks(now, now - WEEK_MS)).toBe(1);
    expect(replayWeeks(now, now - WEEK_MS - 1000)).toBe(2);
    expect(replayWeeks(now, now - 200 * WEEK_MS)).toBe(0); // far too old to stand in for today
  });

  it("reads topics and moods", () => {
    expect(topicLabel("order_status")).toBe("Order status");
    expect(topicLabel("Where is my delivery")).toBe("Where is my delivery");
    expect(topicLabel("")).toBeNull();
    expect(snippet("  I'd like to return the earbuds from order NW-440680 because they arrived damaged  ")).toBe("I'd like to return the earbuds from order…");
    expect(snippet("Short one")).toBe("Short one");
    // The live sentiment bar's bands: its red band is "At risk".
    expect([-0.85, -0.5, -0.4, 0, 0.15, 0.2].map((v) => moodOf(v))).toEqual(["at_risk", "at_risk", "neutral", "neutral", "neutral", "positive"]);
    expect(["negative", "neutral", "positive", "other", null].map((v) => moodOf(v))).toEqual(["at_risk", "neutral", "positive", null, null]);
    expect(moodFromText(["My order is late and the box was damaged."])).toBe("at_risk");
    expect(moodFromText(["Thanks, that was helpful!"])).toBe("positive");
    expect(moodFromText(["الطلب متأخر"])).toBe("at_risk");
    expect(moodFromText(["Where is my order?"])).toBe("neutral");
    expect(moodFromText([])).toBeNull();
  });

  it("gives an AI agent's own conversations to the queue it hands that language to", () => {
    const h = home();
    expect(h.queue("Noor", "en")).toBe(SUPPORT);
    expect(h.queue("noor", "ar-AE")).toBe(ARABIC);
    expect(h.queue("Noor", "fr")).toBe(SUPPORT); // no habit for the language: the queue it hands over to most
    expect(h.queue("Sami", "en")).toBeNull(); // its queue no longer exists
    expect(h.queue(null, "en")).toBeNull();
    expect(h.named("Arabic line")).toBe(ARABIC);
    expect(h.named("nope")).toBeNull();
  });

  it("forecasts an hour as the mean of the same weekday's hour, from four weeks of history", () => {
    const week = (voice: number, voiceAi: number, messaging: number) => {
      const z = () => Array.from({ length: 24 }, () => 0);
      const w = { voice: z(), voice_ai: z(), messaging: z(), messaging_ai: z() };
      w.voice[10] = voice;
      w.voice_ai[10] = voiceAi;
      w.messaging[10] = messaging;
      return w;
    };
    const f: ForecastWeeks = { history_weeks: 6, weeks: [week(10, 4, 2), week(20, 6, 4), week(30, 8, 0), week(40, 2, 2), week(50, 0, 0), week(60, 0, 0), week(0, 0, 0), week(0, 0, 0)] };
    expect(forecastFor("voice", f).hours![10]).toBe(35); // six weeks of history: the two empty weeks before it are not counted
    expect(forecastFor("all", f)).toMatchObject({ weeks_used: 6 });
    expect(forecastFor("all", f).hours![10]).toBe(36.3);
    expect(forecastFor("messaging", f).hours![10]).toBe(1.3);
    expect(forecastFor("ai", f).hours![10]).toBe(3.3);
    expect(forecastFor("all", { ...f, history_weeks: 3 })).toMatchObject({ hours: null, weeks_used: 0 });
    expect(forecastFor("all", { ...f, history_weeks: 3 }).reason).toContain("4 weeks");
    expect(forecastFor("all", null).hours).toBeNull();
  });

  it("takes the voice agent's sessions as live AI conversations", () => {
    const out = aiLiveFromVoiceAgent([
      { session_id: "s1", agent_name: "Noor", language: "ar-AE", started_at: "2026-12-17T06:00:00Z", sentiment: "negative", intent: "order_status", queue: "support" },
      { agent_name: "no id" },
    ]);
    expect(out).toEqual([{
      id: "ai:s1", kind: "ai", channel: "voice", handler: "Noor", extension: null, queue_id: null, queue: "support", topic: "Order status",
      started_at: "2026-12-17T06:00:00.000Z", mood: "at_risk", language: "ar",
    }]);
  });
});

describe("wallboard board: buildBoard", () => {
  const rows: DayRow[] = [
    row({ hour: 8, queue_id: SUPPORT, cat: "people", n: 10 }),
    row({ hour: 9, queue_id: SUPPORT, ai_agent: "Noor", ai_involved: true, cat: "people", n: 4 }), // AI handed over, a person answered
    row({ hour: 9, ai_agent: "Noor", ai_involved: true, cat: "ai", n: 6 }), // AI finished: counts for Noor's English queue
    row({ hour: 9, ai_agent: "Noor", ai_involved: true, cat: "ai", language: "ar", n: 3 }),
    row({ hour: 9, queue_id: SALES, cat: "abandoned", n: 2 }),
    row({ hour: 10, queue_id: SALES, cat: "open", n: 1 }),
    row({ hour: 10, ai_agent: "Sami", ai_involved: true, cat: "abandoned", n: 1 }), // no queue: in the totals only
    row({ source: "messaging", hour: 9, queue_id: SUPPORT, cat: "people", n: 5, replies: 4, reply_seconds: 480 }),
    row({ source: "messaging", hour: 9, cat: "ai", ai_involved: true, home_key: "account:acc-1", n: 2 }), // bot finished: the account's usual queue
    row({ source: "messaging", hour: 10, queue_id: SALES, cat: "people", n: 1, replies: 1, reply_seconds: 30 }), // a voice queue that got a chat today
  ];

  it("counts today for all queues", () => {
    const b = buildBoard(input({ rows, languages: new Map([[SUPPORT, new Map([["en", 90], ["ar", 9], ["fr", 1], ["", 5]])]]) }));
    expect(b.noun).toBe("conversations");
    expect(b.totals).toMatchObject({ offered: 35, answered: 31, ai: 11, people: 20, abandoned: 3, open: 1, ai_involved: 16, handed_over: 4, ai_share_pct: 35.5, abandon_pct: 8.6, first_reply_seconds: 102 });
    const q = Object.fromEntries(b.queues.map((x) => [x.name, x]));
    expect(q.support).toMatchObject({ offered: 27, ai: 8, people: 19, answered: 27, ai_share_pct: 29.6, first_reply_seconds: 120, languages: ["en", "ar"] });
    expect(q.arabic).toMatchObject({ offered: 3, ai: 3, ai_share_pct: 100 });
    expect(q.sales).toMatchObject({ offered: 4, people: 1, abandoned: 2, open: 1, ai_share_pct: 0 });
    expect(b.hours[9]).toMatchObject({ ai: 11, people: 9, abandoned: 2, open: 0, forecast: null });
    expect(b.hours[10]).toMatchObject({ people: 1, abandoned: 1, open: 1 });
    expect(b.forecast).toMatchObject({ available: false, total: null });
    expect(b.ai_agents).toEqual([{ name: "Noor", live: 0, today: 13, resolved: 9 }, { name: "Sami", live: 0, today: 1, resolved: 0 }]);
  });

  it("counts callers who only reached the menu apart from the calls people could take", () => {
    const b = buildBoard(input({ rows: [...rows, row({ hour: 9, cat: "menu", n: 7 })] }));
    expect(b.totals).toMatchObject({ offered: 35, answered: 31, abandoned: 3, menu: 7, abandon_pct: 8.6 });
    expect(b.hours[9]).toMatchObject({ abandoned: 2, menu: 7 });
  });

  it("keeps each view to its own conversations and wording", () => {
    const voice = buildBoard(input({ rows, view: "voice" }));
    expect(voice.noun).toBe("calls");
    expect(voice.totals).toMatchObject({ offered: 27, ai: 9, people: 14, first_reply_seconds: null });
    expect(voice.queues.map((x) => x.name)).toEqual(["support", "sales", "arabic"]);

    const msg = buildBoard(input({ rows, view: "messaging" }));
    expect(msg.totals).toMatchObject({ offered: 8, ai: 2, people: 6, first_reply_seconds: 102 });
    // Sales takes calls only, but a chat reached it today: it shows, so the table adds up to the tiles.
    expect(msg.queues.map((x) => [x.name, x.offered])).toEqual([["support", 7], ["sales", 1], ["arabic", 0]]);

    const ai = buildBoard(input({ rows, view: "ai" }));
    expect(ai.totals).toMatchObject({ offered: 16, ai: 11, people: 4, abandoned: 1, ai_involved: 16, handed_over: 4 });
    expect(ai.queues.find((x) => x.name === "support")).toMatchObject({ offered: 12, ai: 8, people: 4 });

    // Nothing but calls today: the board says "calls", as a phone-only company expects.
    expect(buildBoard(input({ rows: rows.filter((r) => r.source === "voice") })).noun).toBe("calls");
  });

  it("places live conversations, waiting customers and the day's service level on their queues", () => {
    const b = buildBoard(input({
      rows,
      ai_live: [conv({ id: "ai:1", handler: "Noor", language: "ar" }), conv({ id: "ai:2", handler: "Huda", queue: "Sales" }), conv({ id: "msg:9", channel: "chat", handler: "Noor", queue_id: SUPPORT })],
      people_live: [conv({ id: "msg:1", kind: "agent", channel: "whatsapp", handler: "Omar Khalid", queue_id: SUPPORT, queue: "support" })],
      waiting: [{ queue_id: SUPPORT, waiting: 2, since: "2026-12-17T06:28:00.000Z" }],
      sl: [{ queue_id: SUPPORT, answered: 14, within: 12, abandoned: 1 }],
    }));
    expect(b.ai_live.map((c) => [c.id, c.queue])).toEqual([["ai:1", "Arabic line"], ["ai:2", "Sales"], ["msg:9", "Support"]]);
    expect(b.people_live[0]).toMatchObject({ queue: "Support", queue_id: SUPPORT });
    expect(b.queues.find((x) => x.id === SUPPORT)).toMatchObject({ msg_waiting: 2, msg_waiting_since: "2026-12-17T06:28:00.000Z", msg_in_progress: 1, sl_answered: 14, sl_within: 12, sl_abandoned: 1 });
    expect(b.ai_agents.find((a) => a.name === "Noor")!.live).toBe(2);
    const voice = buildBoard(input({ rows, view: "voice", ai_live: [conv({}), conv({ id: "msg:9", channel: "chat" })], waiting: [{ queue_id: SUPPORT, waiting: 2, since: null }] }));
    expect(voice.ai_live.map((c) => c.id)).toEqual(["ai:1"]);
    expect(voice.queues.find((x) => x.id === SUPPORT)!.msg_waiting).toBe(0);
  });

  it("shows a queue-scoped supervisor only their queues, with no company forecast", () => {
    const z = () => Array.from({ length: 24 }, () => 5);
    const forecast: ForecastWeeks = { history_weeks: 9, weeks: Array.from({ length: 8 }, () => ({ voice: z(), voice_ai: z(), messaging: z(), messaging_ai: z() })) };
    const b = buildBoard(input({ rows, forecast, scope: new Set([SALES]), ai_live: [conv({ handler: "Noor" })] }));
    expect(b.queues.map((x) => x.name)).toEqual(["sales"]);
    expect(b.totals).toMatchObject({ offered: 4, people: 1, abandoned: 2, open: 1, ai: 0 });
    expect(b.ai_live).toEqual([]);
    expect(b.forecast.available).toBe(false);
    expect(buildBoard(input({ rows, forecast })).forecast).toMatchObject({ available: true, weeks_used: 8, total: 240 });
  });
});

describe("wallboard page model", () => {
  const live = () => {
    const now = Date.now();
    return TenantLive.fromSnapshot({
      server_time: now,
      calls: [
        { call_uuid: "c1", caller_id_number: "1", caller_name: null, queue: "Support", queue_id: SUPPORT, language: "en", direction: "inbound", state: "talking", agent_extension: "2001",
          started_at: now - 90_000, queued_at: now - 88_000, answered_at: now - 60_000, ended_at: null, sentiment: -0.7, topic: "cancellation_risk" },
        { call_uuid: "c2", caller_id_number: "2", caller_name: null, queue: "Support", queue_id: SUPPORT, language: "en", direction: "inbound", state: "queued", agent_extension: null,
          started_at: now - 30_000, queued_at: now - 30_000, answered_at: null, ended_at: null, sentiment: null, topic: null },
      ],
      agents: [
        { extension: "2001", name: "Aisha Rahman", state: "busy", since: now - 60_000, call_uuid: "c1", handled: 1, talk_seconds: 60, simulated_human: false },
        { extension: "2002", name: "Omar Khalid", state: "available", since: now, call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false },
        { extension: "2003", name: "Priya Menon", state: "offline", since: now, call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false },
      ],
      queues: [
        { id: SUPPORT, name: "Support", waiting: 1, longest_wait_since: now - 30_000, offered: 50, answered: 45, abandoned: 5, answered_in_sla: 30, sla_seconds: 20, handle_seconds: 0, external: true,
          service_level_pct: 60, service_level_goal_pct: 80, abandon_limit_pct: 5, abandon_rate_pct: 10, below_target: ["service_level", "abandon"] },
      ],
      alerts: [],
    } as unknown as ReturnType<TenantLive["snapshot"]>);
  };
  const rows: DayRow[] = [row({ queue_id: SUPPORT, cat: "people", n: 30 }), row({ queue_id: SUPPORT, cat: "ai", ai_agent: "Noor", ai_involved: true, n: 10 }), row({ queue_id: SALES, cat: "people", n: 12 })];
  const board = (x: Partial<BoardInput> = {}) => buildBoard(input({
    rows, waiting: [{ queue_id: SUPPORT, waiting: 2, since: new Date(Date.now() - 120_000).toISOString() }],
    people_live: [conv({ id: "msg:1", kind: "agent", channel: "chat", handler: "Omar Khalid", queue_id: SUPPORT, mood: "neutral" })],
    ai_live: [conv({ id: "ai:1", handler: "Noor", mood: "positive" })],
    sl: [{ queue_id: SUPPORT, answered: 36, within: 33, abandoned: 4 }, { queue_id: SALES, answered: 12, within: 6, abandoned: 0 }], ...x,
  }));

  it("joins live queues with the day's counts: a real company is judged on the ACD's live figures", () => {
    const m = wallModel(live(), board(), "all");
    const support = m.queues.find((q) => q.id === SUPPORT)!;
    expect(support).toMatchObject({ name: "Support", waiting: 3, serviceLevel: 60, goal: 80, below: ["service_level", "abandon"], inProgress: 2, aiShare: 25 });
    expect(Date.now() - support.longestSince!).toBeGreaterThan(119_000); // the chat has waited longer than the caller
    expect(m.queues.find((q) => q.id === SALES)).toMatchObject({ waiting: 0, serviceLevel: null, goal: null, below: [], aiShare: 0 });
    expect(m).toMatchObject({ waiting: 3, serviceLevel: 60, target: 80, targetIsGoal: true, answerSeconds: [20, 20], abandonLimit: 5, queuesOverLimit: 1, withAi: 1, withPeople: 2 });
    expect(m.below.map((q) => q.name)).toEqual(["Support"]);
    // At risk first, then neutral, then positive.
    expect(m.conversations.map((c) => [c.handler, c.mood, c.callId])).toEqual([["Aisha Rahman", "at_risk", "c1"], ["Omar Khalid", "neutral", null], ["Noor", "positive", null]]);
    expect(m.conversations[0]).toMatchObject({ topic: "Cancellation risk", queue: "Support", channel: "voice" });
    expect(m.shift).toEqual({ on_call: 1, available: 1, wrap_up: 0, away: 0 });
    expect(m.agents.map((a) => a.extension)).toEqual(["2001", "2002"]); // signed-out people are not on shift
  });

  it("judges a sample company's replayed day on that day's calls", () => {
    const m = wallModel(live(), board({ replay: { date: "2026-12-10", weeks: 1 } }), "all");
    expect(m.queues.find((q) => q.id === SUPPORT)).toMatchObject({ serviceLevel: 82.5, abandonRate: 10, below: ["abandon"] });
    // Sales has no goal: 50% is shown, never flagged.
    expect(m.queues.find((q) => q.id === SALES)).toMatchObject({ serviceLevel: 50, goal: null, below: [] });
    expect(m).toMatchObject({ serviceLevel: 75, target: 80, targetIsGoal: true });
  });

  it("keeps views apart and still shows the live floor before the board arrives", () => {
    const messaging = wallModel(live(), board({ view: "messaging" }), "messaging");
    expect(messaging.queues.find((q) => q.id === SUPPORT)).toMatchObject({ waiting: 2, serviceLevel: null, inProgress: 1, below: [] });
    expect(messaging.conversations.map((c) => c.handler)).toEqual(["Omar Khalid"]);
    expect(messaging.serviceLevel).toBeNull();
    const voice = wallModel(live(), board({ view: "voice" }), "voice");
    expect(voice).toMatchObject({ noun: "calls", waiting: 1, withPeople: 1 });
    const none = wallModel(live(), undefined, "all");
    expect(none.queues.map((q) => [q.name, q.waiting, q.serviceLevel])).toEqual([["Support", 1, 60]]);
    expect(none.conversations.map((c) => c.handler)).toEqual(["Aisha Rahman"]);
    const fresh = new TenantLive();
    expect(wallModel(fresh, undefined, "all")).toMatchObject({ waiting: 0, serviceLevel: null, target: 80, targetIsGoal: false });
  });

  it("lays out the hourly chart", () => {
    expect(axisFor(0)).toEqual({ top: 4, step: 1 });
    expect(axisFor(127)).toEqual({ top: 150, step: 50 });
    expect(axisFor(290)).toEqual({ top: 300, step: 100 });
    expect(axisFor(7)).toEqual({ top: 10, step: 5 });
    const h = { hour: 9, ai: 10, people: 20, abandoned: 2, open: 3, forecast: 50 };
    expect(hourColumn(h, 12)).toEqual({ ai: 10, people: 20, abandoned: 2, forecast: 0, total: 32 }); // a past hour: as it went
    expect(hourColumn(h, 9)).toEqual({ ai: 10, people: 20, abandoned: 2, forecast: 15, total: 32 }); // this hour: what is still expected
    expect(hourColumn(h, 8)).toEqual({ ai: 0, people: 0, abandoned: 0, forecast: 50, total: 0 }); // a coming hour: the forecast
    expect(hourColumn({ ...h, forecast: null }, 8).forecast).toBe(0);
    expect([initialsOf("Aisha Rahman"), initialsOf("Reem Al Suwaidi"), initialsOf("noor"), initialsOf(" ")]).toEqual(["AR", "RS", "NO", "?"]);
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("GET /tenants/:tid/wallboard/board", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let real: Awaited<ReturnType<typeof makeApp>>;
  let demo: Awaited<ReturnType<typeof makeApp>>;
  let stub: Server;
  let acme = "";
  let support = "";
  let sales = "";
  // A fixed-offset zone in which it is about midday now, so "today" does not depend on when the test runs.
  const off = 12 - new Date().getUTCHours();
  const tz = off >= 0 ? `Etc/GMT-${off}` : `Etc/GMT+${-off}`;
  const sup = () => client(real.app);

  beforeAll(async () => {
    stub = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/voice/sessions")) {
        res.end(JSON.stringify({ items: [{ session_id: "live-1", agent_name: "Noor", language: "en", started_at: new Date(Date.now() - 45_000).toISOString(), sentiment: "positive" }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    process.env.VOICE_AGENT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    dbi = await freshDatabase();
    real = await makeApp(dbi);
    demo = await makeApp(dbi, { simulate: true });
    const creds = await bootstrapAdmin(real.db);
    const root = client(real.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, roles] of [["sup@acme.test", ["supervisor"]], ["agent@acme.test", ["agent"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email, roles, password: "Wallboard-Passw0rd!" })).status).toBe(201);
    }
    const q = await dbi.admin.query<{ id: string; name: string }>(
      `INSERT INTO acd_queues (tenant_id, name, display_name, number, channels, sla_seconds, service_level_goal_pct, abandon_limit_pct) VALUES
         ($1, 'support', 'Support', '8001', '{voice,chat}', 30, 80, 5), ($1, 'sales', 'Sales', '8002', '{voice}', 20, NULL, NULL)
       RETURNING id, name`, [acme]);
    support = q.rows.find((x) => x.name === "support")!.id;
    sales = q.rows.find((x) => x.name === "sales")!.id;
    await dbi.admin.query("INSERT INTO rpt_settings (tenant_id, time_zone) VALUES ($1, $2) ON CONFLICT (tenant_id) DO UPDATE SET time_zone = excluded.time_zone", [acme, tz]);

    // Today's calls, a few minutes old (wk = 0), and the same hour on the same weekday in each of the five
    // weeks before (the forecast's history; a sample company replays wk = 1):
    //   A  an AI agent finished it            B  through Support to a person
    //   C  gave up waiting for Sales          D  a call an agent placed (never counted)
    await dbi.admin.query(
      `WITH w AS (SELECT k, now() - make_interval(days => 7 * k) AS t FROM generate_series(0, 5) AS k),
       c AS (
         INSERT INTO rpt_conversations (tenant_id, conversation_id, channel, direction, started_at, ended_at, handled_by, resolved_by, language)
         SELECT $1, gen_random_uuid(), 'voice', x.dir, w.t - x.ago, w.t - x.ago + interval '2 minutes', x.handled, x.resolved, 'en'
           FROM w, (VALUES ('A', 'inbound', interval '9 minutes', 'ai', 'ai'), ('B', 'inbound', interval '8 minutes', 'agent', 'agent'),
                           ('C', 'inbound', interval '7 minutes', 'none', 'none'), ('D', 'outbound', interval '6 minutes', 'agent', 'agent')) AS x(tag, dir, ago, handled, resolved)
         RETURNING conversation_id, started_at, handled_by, resolved_by, direction
       )
       INSERT INTO rpt_conversation_segments (tenant_id, conversation_id, kind, source_id, seq, started_at, handler)
       SELECT $1, c.conversation_id, s.kind, s.kind || '-1', s.seq, c.started_at + s.after, CASE s.kind WHEN 'ai' THEN 'Noor' WHEN 'queue' THEN s.queue ELSE 'agent-1' END
         FROM c JOIN (VALUES ('ai', 'ai', 'inbound', 'ai', 1, interval '0', NULL),
                             ('agent', 'agent', 'inbound', 'queue', 1, interval '0', $2), ('agent', 'agent', 'inbound', 'agent', 2, interval '20 seconds', NULL),
                             ('none', 'none', 'inbound', 'queue', 1, interval '0', $3)) AS s(handled, resolved, dir, kind, seq, after, queue)
           ON s.handled = c.handled_by AND s.resolved = c.resolved_by AND s.dir = c.direction`,
      [acme, support, sales],
    );
    // The newest call once today's are gone (the replay test): the history ends six days ago.
    await dbi.admin.query(
      `INSERT INTO rpt_conversations (tenant_id, conversation_id, channel, direction, started_at, ended_at, handled_by, resolved_by, language)
       VALUES ($1, gen_random_uuid(), 'voice', 'inbound', now() - interval '6 days', now() - interval '6 days' + interval '2 minutes', 'agent', 'agent', 'en')`, [acme]);
    // Noor's habit (English callers go to Support), a session in progress a week ago, and today's queue calls.
    await dbi.admin.query(
      `INSERT INTO rpt_ai_sessions (tenant_id, session_id, agent_name, language, intent, started_at, ended_at, outcome, handoff_queue) VALUES
         ($1, 'h1', 'Noor', 'en', 'order_status', now() - interval '10 days', now() - interval '10 days' + interval '1 minute', 'handoff', 'support'),
         ($1, 'h2', 'Noor', 'en', 'order_status', now() - interval '11 days', now() - interval '11 days' + interval '1 minute', 'handoff', 'support'),
         ($1, 'w1', 'Noor', 'en', 'delivery_date', now() - interval '7 days 1 minute', now() - interval '7 days' + interval '3 minutes', 'contained', NULL)`,
      [acme],
    );
    await dbi.admin.query(
      `INSERT INTO rpt_queue_legs (tenant_id, contact_id, queue_id, channel, leg_started_at, contact_enqueued_at, answered_at, wait_seconds, within_sla, ended_at, outcome, short_abandon) VALUES
         ($1, gen_random_uuid(), $2, 'voice', now() - interval '8 minutes', now() - interval '8 minutes', now() - interval '8 minutes' + interval '20 seconds', 20, true, now() - interval '6 minutes', 'completed', false),
         ($1, gen_random_uuid(), $3, 'voice', now() - interval '7 minutes', now() - interval '7 minutes', NULL, 90, false, now() - interval '5 minutes', 'abandoned', false),
         ($1, gen_random_uuid(), $3, 'voice', now() - interval '4 minutes', now() - interval '4 minutes', NULL, 2, false, now() - interval '4 minutes', 'abandoned', true)`,
      [acme, support, sales],
    );
    // Messaging: one chat the bot finished (no queue: the account's usual queue), one a person is in, one waiting.
    const acct = (await dbi.admin.query<{ id: string }>("INSERT INTO chn_accounts (tenant_id, kind, name, public_key) VALUES ($1, 'chat', 'Website chat', 'pk-wallboard-test-0001') RETURNING id", [acme])).rows[0]!.id;
    const cust = (await dbi.admin.query<{ id: string }>("INSERT INTO chn_customers (tenant_id) VALUES ($1) RETURNING id", [acme])).rows[0]!.id;
    const chats = await dbi.admin.query<{ id: string; status: string }>(
      `INSERT INTO chn_conversations (id, tenant_id, account_id, channel, customer_id, status, language, queue_id, bot_turns, created_at, assigned_at, first_response_at, closed_at, close_reason, last_message_at) VALUES
         (gen_random_uuid(), $1, $2, 'chat', $3, 'closed', 'en', NULL, 3, now() - interval '9 minutes', NULL, NULL, now() - interval '7 minutes', 'bot_resolved', now() - interval '7 minutes'),
         (gen_random_uuid(), $1, $2, 'chat', $3, 'assigned', 'en', $4, 0, now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '3 minutes', NULL, NULL, now() - interval '1 minute'),
         (gen_random_uuid(), $1, $2, 'chat', $3, 'queued', 'en', $4, 0, now() - interval '2 minutes', NULL, NULL, NULL, NULL, now() - interval '2 minutes'),
         (gen_random_uuid(), $1, $2, 'chat', $3, 'closed', 'en', $4, 0, now() - interval '10 days', now() - interval '10 days', now() - interval '10 days', now() - interval '10 days', 'closed_by_agent', now() - interval '10 days')
       RETURNING id, status`, [acme, acct, cust, support]);
    const assigned = chats.rows.find((x) => x.status === "assigned")!.id;
    await dbi.admin.query(
      `INSERT INTO chn_messages (id, tenant_id, conversation_id, account_id, direction, author, text, status, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'in', 'customer', 'My parcel is late and the box arrived damaged, I am really upset', 'received', now() - interval '2 minutes')`,
      [acme, assigned, acct],
    );
  });
  afterAll(async () => {
    delete process.env.VOICE_AGENT_URL;
    await real?.close();
    await demo?.close();
    await dbi?.drop();
    await new Promise((ok) => stub?.close(ok));
  });

  it("is for supervisors and administrators", async () => {
    const agent = sup();
    expect((await agent.login("agent@acme.test", "Wallboard-Passw0rd!")).status).toBe(200);
    expect((await agent.get(`/tenants/${acme}/wallboard/board`)).status).toBe(403);
    expect((await client(real.app).get(`/tenants/${acme}/wallboard/board`)).status).toBe(401);
  });

  it("builds a real company's board from today's facts and the voice agent's live sessions", async () => {
    const s = sup();
    expect((await s.login("sup@acme.test", "Wallboard-Passw0rd!")).status).toBe(200);
    const r = await s.get(`/tenants/${acme}/wallboard/board`);
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b).toMatchObject({ view: "all", time_zone: tz, replay: null, noun: "conversations" });
    expect(b.totals).toMatchObject({ offered: 6, answered: 4, ai: 2, people: 2, abandoned: 1, open: 1, ai_involved: 2, ai_share_pct: 50, first_reply_seconds: 120 });
    const q = Object.fromEntries((b.queues as Array<Record<string, unknown>>).map((x) => [x.name, x]));
    // Support: the call a person answered and the chat a person is in, Noor's call (her English callers go to
    // Support) and the bot's chat (that account's chats go to Support), and the chat still waiting.
    expect(q.support).toMatchObject({ offered: 5, ai: 2, people: 2, open: 1, ai_share_pct: 50, msg_waiting: 1, msg_in_progress: 1, sl_answered: 1, sl_within: 1, sl_abandoned: 0, goal_pct: 80, limit_pct: 5, sla_seconds: 30 });
    expect(q.sales).toMatchObject({ offered: 1, abandoned: 1, ai_share_pct: null, sl_answered: 0, sl_abandoned: 1, goal_pct: null }); // the short abandon is left out
    expect((b.hours as Array<Record<string, number>>).reduce((a, h) => a + h.ai + h.people + h.abandoned + h.open, 0)).toBe(6);
    // Four whole weeks of history lie before today's midnight: each had the same three calls in this hour, and no chats.
    expect(b.forecast).toMatchObject({ available: true, weeks_used: 4, total: 3 });
    expect(b.ai_live).toEqual([expect.objectContaining({ id: "ai:live-1", handler: "Noor", queue: "Support", mood: "positive", channel: "voice" })]);
    expect(b.people_live).toEqual([expect.objectContaining({ kind: "agent", channel: "chat", queue: "Support", mood: "at_risk", topic: "My parcel is late and the box arrived…" })]);
    expect(b.ai_agents).toEqual([{ name: "Noor", live: 1, today: 1, resolved: 1 }]);

    const voice = (await s.get(`/tenants/${acme}/wallboard/board?view=voice`)).body;
    expect(voice).toMatchObject({ view: "voice", noun: "calls" });
    expect(voice.totals).toMatchObject({ offered: 3, ai: 1, people: 1, abandoned: 1 });
    expect(voice.people_live).toEqual([]);
    const messaging = (await s.get(`/tenants/${acme}/wallboard/board?view=messaging`)).body;
    expect(messaging.totals).toMatchObject({ offered: 3, ai: 1, people: 1, open: 1 });
    expect(messaging.ai_live).toEqual([]);
    const ai = (await s.get(`/tenants/${acme}/wallboard/board?view=ai`)).body;
    expect(ai.totals).toMatchObject({ offered: 2, ai: 2, ai_involved: 2 });
    expect((await s.get(`/tenants/${acme}/wallboard/board?view=nonsense`)).body.view).toBe("all");
  });

  it("replays last week's same weekday for a sample company whose history has ended", async () => {
    // A simulated company: its newest stored call is older than a quarter of an hour once today's are gone.
    await dbi.admin.query("DELETE FROM rpt_conversations WHERE tenant_id = $1 AND started_at > now() - interval '1 day'", [acme]);
    await dbi.admin.query("DELETE FROM chn_conversations WHERE tenant_id = $1 AND created_at > now() - interval '1 day'", [acme]);
    const s = client(demo.app);
    expect((await s.login("sup@acme.test", "Wallboard-Passw0rd!")).status).toBe(200);
    const b = (await s.get(`/tenants/${acme}/wallboard/board`)).body;
    expect(b.replay).toMatchObject({ weeks: 1 });
    expect(b.replay.date).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(b.noun).toBe("calls");
    expect(b.totals).toMatchObject({ offered: 3, ai: 1, people: 1, abandoned: 1 });
    // The AI conversation that was in progress at this time a week ago, shown as in progress now.
    expect(b.ai_live).toEqual([expect.objectContaining({ id: "ai:w1", handler: "Noor", topic: "Delivery date", mood: "positive", queue: "Support" })]);
    expect(Date.now() - Date.parse(b.ai_live[0].started_at)).toBeLessThan(5 * 60_000);
  });
});
