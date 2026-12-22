import { randomUUID } from "node:crypto";
import { makeEvent } from "../events/envelope.js";
import type { Bus } from "../events/bus.js";

/**
 * Development traffic simulator. Emits the same CloudEvents the telephony bridge and the
 * ACD will emit later (call.*, agent.state_changed, ai.*), but only on the in-process bus
 * (publishLocal), so simulated calls never reach NATS or JetStream.
 *
 * Agents whose desktop is open are "human": calls ring until the person answers.
 * All other agents answer, talk and wrap up on their own.
 */

type Line = { s: "customer" | "agent"; t: string; sent?: number; sug?: { kind: string; title: string; text: string }; alert?: { severity: "warning" | "critical"; message: string } };
/** The AI agent's handover brief when a simulated call reaches the queue through it (P2-06). */
interface SimBrief { brief: string; summary: string; intent: string; sentiment: "negative" | "neutral" | "positive"; actions: Array<{ tool: string; label: string; outcome: string }>; reason: string }
interface Script { topic: string; queue: string; lang: "en" | "ar"; lines: Line[]; ai?: SimBrief }

const SCRIPTS: Script[] = [
  {
    topic: "Duplicate charge", queue: "Billing", lang: "en",
    ai: { brief: "English-speaking caller, verified, about a duplicate charge.", summary: "Charged twice for the November invoice (two payments of $89.00). Second time this has happened. Wants the refund today. A refund over $50 needs a person, so I handed over.", intent: "billing_duplicate_charge", sentiment: "negative", reason: "policy", actions: [{ tool: "verify_identity", label: "Verified the caller", outcome: "done" }, { tool: "lookup_invoice", label: "Looked up the November invoice", outcome: "done" }, { tool: "issue_refund", label: "Refund $89.00", outcome: "not approved" }] },
    lines: [
      { s: "customer", t: "Hi, I was charged twice for my November invoice.", sent: -0.2 },
      { s: "agent", t: "I'm sorry about that. Let me pull up your account." , sug: { kind: "knowledge", title: "Duplicate charges (KB-112)", text: "Duplicate charges under $500 can be refunded on the call. Confirm the last four digits of the card first." } },
      { s: "customer", t: "It's the second time this has happened. Honestly I'm getting tired of it.", sent: -0.6, alert: { severity: "warning", message: "Frustration rising on a repeat billing issue" } },
      { s: "agent", t: "I completely understand. I can see the duplicate payment of $89.00 on November 3rd.", sug: { kind: "next_action", title: "Refund $89.00", text: "Issue the refund and add a one-month 10% goodwill credit for a repeat issue." } },
      { s: "customer", t: "Can you refund it today?", sent: -0.3 },
      { s: "agent", t: "Yes. I've issued the refund and added a goodwill credit. You'll see it in 3 to 5 business days." },
      { s: "customer", t: "Okay, thank you. That's actually helpful.", sent: 0.4 },
    ],
  },
  {
    topic: "Internet outage", queue: "Support", lang: "en",
    ai: { brief: "English-speaking caller, verified, about an internet outage.", summary: "Internet down since this morning; works from home. Address confirmed: Marina Gate tower two, apartment 1804. Matches the open fibre incident in the area. Asked for a person.", intent: "internet_outage", sentiment: "negative", reason: "caller_request", actions: [{ tool: "verify_identity", label: "Verified the caller", outcome: "done" }, { tool: "check_outage", label: "Checked outages for the address", outcome: "done" }] },
    lines: [
      { s: "customer", t: "My internet has been down since this morning and I work from home.", sent: -0.4 },
      { s: "agent", t: "Let me check your line. Can you confirm your service address?", sug: { kind: "context", title: "Known outage: Dubai Marina", text: "Incident INC-2291 affects this area. Field team on site, estimated fix in 45 minutes." } },
      { s: "customer", t: "Marina Gate tower two, apartment 1804.", sent: -0.3 },
      { s: "agent", t: "Thanks. There's a fibre cut in your area and the team is already fixing it.", sug: { kind: "next_action", title: "Offer mobile data pass", text: "Customers affected by INC-2291 can get a free 20 GB mobile data pass. One click to apply." } },
      { s: "customer", t: "How long will it take?", sent: -0.2 },
      { s: "agent", t: "About 45 minutes. Meanwhile I've added a free 20 GB data pass to your mobile." },
      { s: "customer", t: "Great, that helps a lot. Thanks.", sent: 0.5 },
    ],
  },
  {
    topic: "Order status", queue: "Sales", lang: "ar",
    ai: { brief: "Arabic-speaking caller, verified, about order 4471.", summary: "Order 4471 is three days late. Courier has it; delivery expected tomorrow before 2 PM. Caller wants the delivery fee back.", intent: "order_status", sentiment: "negative", reason: "policy", actions: [{ tool: "verify_identity", label: "Verified the caller", outcome: "done" }, { tool: "track_order", label: "Tracked order 4471", outcome: "done" }, { tool: "issue_refund", label: "Refund delivery fee AED 25", outcome: "caller said no" }] },
    lines: [
      { s: "customer", t: "مرحبا، أريد أن أعرف حالة طلبي رقم 4471.", sent: 0 },
      { s: "agent", t: "أهلاً بك، لحظة من فضلك أتحقق من الطلب.", sug: { kind: "context", title: "Order 4471: out for delivery", text: "Courier picked up yesterday. Expected tomorrow before 2 PM. Two days later than promised." } },
      { s: "customer", t: "الطلب متأخر ثلاثة أيام.", sent: -0.4 },
      { s: "agent", t: "أعتذر عن التأخير. الطلب في مرحلة التوصيل وسيصل غداً قبل الساعة الثانية.", sug: { kind: "next_action", title: "Refund delivery fee", text: "Orders late by more than 48 hours qualify for a delivery-fee refund (AED 25)." } },
      { s: "customer", t: "شكراً جزيلاً.", sent: 0.5 },
    ],
  },
  {
    topic: "Plan upgrade", queue: "Sales", lang: "en",
    ai: { brief: "English-speaking caller, not verified, about adding seats.", summary: "Business customer wants 20 more seats on the business plan and a quote. Sales question, so I passed it to the team.", intent: "plan_upgrade", sentiment: "positive", reason: "other", actions: [] },
    lines: [
      { s: "customer", t: "Hello, I'd like to add twenty more seats to our business plan.", sent: 0.3 },
      { s: "agent", t: "Happy to help. Are you on the Business or the Enterprise plan today?", sug: { kind: "context", title: "Account: Business plan, 50 seats", text: "Renewal in 4 months. At 70 seats, Enterprise is 8% cheaper per seat." } },
      { s: "customer", t: "Business, I think. We're growing fast this quarter.", sent: 0.4 },
      { s: "agent", t: "At seventy seats, Enterprise works out cheaper per seat and adds the AI agent bundle.", sug: { kind: "next_action", title: "Send Enterprise quote", text: "Draft quote for 70 Enterprise seats with a co-term to the current renewal date." } },
      { s: "customer", t: "That sounds good, please send me a quote.", sent: 0.7 },
    ],
  },
  {
    topic: "Cancellation risk", queue: "Support", lang: "en",
    lines: [
      { s: "customer", t: "This is the third time I'm calling about the same dropped calls.", sent: -0.6 },
      { s: "agent", t: "I'm sorry. I can see your two previous tickets here.", sug: { kind: "context", title: "2 open tickets, 14 days", text: "Tickets #8812 and #8890: dropped calls on site B. No engineer visit booked yet." } },
      { s: "customer", t: "If it isn't fixed this week I'm going to cancel the contract.", sent: -0.85, alert: { severity: "critical", message: "Customer said they will cancel the contract" } },
      { s: "agent", t: "I understand. I'm booking an engineer visit for tomorrow morning and escalating to my supervisor.", sug: { kind: "next_action", title: "Book priority engineer visit", text: "Tomorrow 9-11 AM slot available. Escalate to retention team with case summary." } },
      { s: "customer", t: "Fine. Tomorrow morning works.", sent: -0.2 },
    ],
  },
];

const CALLERS = [
  ["Fatima Al Mansoori", "+971501234567"], ["James Carter", "+14155550132"], ["Omar Haddad", "+971552223344"],
  ["Priya Nair", "+447700900123"], ["Layla Hassan", "+966501112233"], ["Daniel Kim", "+16505550199"],
  ["Aisha Rahman", "+971509876543"], ["Michael Brown", "+447700900456"], ["Yousef Khalil", "+962791234567"],
  ["Sara Ahmed", "+201001234567"], ["Noah Williams", "+12125550147"], ["Mariam Saleh", "+97333112233"],
] as const;

const DEMO_AGENTS = [
  ["2001", "Hana Yousef"], ["2002", "Liam Patel"], ["2003", "Rania Aziz"], ["2004", "Ethan Moore"],
  ["2005", "Zainab Ali"], ["2006", "Lucas Silva"], ["2007", "Noor Khan"], ["2008", "Ava Thompson"],
];

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)]!;

interface SimAgent { ext: string; name: string; state: string; until: number; call: string | null; human: boolean }
/** Share of simulated calls that an AI agent answered first and handed over with a brief. */
const AI_HANDOVER_SHARE = 0.35;

interface SimCall { id: string; script: Script; queue: string; state: "queued" | "ringing" | "talking" | "held"; agent: string | null; queuedAt: number; patience: number; ringUntil: number; line: number; nextLineAt: number; alerted: boolean }

class TenantSim {
  agents = new Map<string, SimAgent>();
  calls = new Map<string, SimCall>();
  private clock = Date.now();

  /**
   * queues: the company's own queue names (a demo company's), so simulated calls land in its queues;
   * empty = the scripts' generic names. maxAgents: how many of its people take simulated calls.
   */
  constructor(private tid: string, private bus: Bus, agents: Array<{ ext: string; name: string }>, private queues: string[] = [], maxAgents = 14, private load = 1) {
    const list = agents.length >= 3 ? agents.slice(0, maxAgents) : DEMO_AGENTS.map(([ext, name]) => ({ ext: ext!, name: name! }));
    list.forEach((a, i) => {
      const state = i % 7 === 6 ? "away" : "available";
      this.agents.set(a.ext, { ext: a.ext, name: a.name, state, until: 0, call: null, human: false });
    });
  }

  /** The company queue for a script: an Arabic line for Arabic calls when there is one, else by name. */
  private queueFor(script: Script): string {
    if (!this.queues.length) return script.queue;
    const arabic = this.queues.find((q) => /arabic/i.test(q));
    if (script.lang === "ar" && arabic && Math.random() < 0.7) return arabic;
    // Smaller queues that no script names (order tracking, a VIP line) still get some calls.
    const extra = this.queues.filter((q) => q !== arabic && !SCRIPTS.some((x) => q.toLowerCase().includes(x.queue.toLowerCase())));
    if (extra.length && Math.random() < 0.08 * extra.length) return pick(extra);
    const want = script.queue.toLowerCase();
    const others = this.queues.filter((q) => q !== arabic);
    return this.queues.find((q) => q.toLowerCase().includes(want)) ?? pick(others.length ? others : this.queues);
  }

  private emit(domain: string, event: string, data: Record<string, unknown>, correlationId?: string) {
    const ev = makeEvent({ tenantId: this.tid, domain, event, data, correlationId, time: this.clock, source: "service/web-admin#simulator" });
    this.bus.publishLocal(ev.subject, ev.envelope);
  }

  private setAgent(a: SimAgent, state: string, call: string | null = a.call, reason: string | null = null) {
    a.state = state;
    a.call = call;
    this.emit("agent", "state_changed", { extension: a.ext, name: a.name, state, call_uuid: call, simulated_human: a.human, ...(state === "away" ? { reason: reason ?? "break" } : {}) });
  }

  announce() {
    for (const a of this.agents.values()) this.setAgent(a, a.state, null);
  }

  /** Runs the simulation from `minutes` ago up to now, so the wallboard opens with history. */
  warmUp(minutes: number) {
    const end = Date.now();
    for (this.clock = end - minutes * 60_000; this.clock < end; this.clock += 1000) this.step();
    this.clock = end;
  }

  tick() {
    this.clock = Date.now();
    this.step();
  }

  private step() {
    const now = this.clock;
    const staffed = [...this.agents.values()].filter((a) => a.state !== "away" && a.state !== "offline").length;
    // Arrivals: a gentle daily wave, sized so occupancy stays around 70-85%.
    const rate = Math.max(0.03, staffed * 0.0135 * this.load * (1 + 0.45 * Math.sin(now / 240_000)));
    if (Math.random() < rate) this.newCall();

    for (const c of this.calls.values()) {
      if (c.state === "queued" && (now - c.queuedAt) / 1000 > c.patience) {
        this.endCall(c, "ORIGINATOR_CANCEL");
        continue;
      }
      if (c.state === "ringing" && now > c.ringUntil) {
        const a = this.agents.get(c.agent!);
        if (a?.human) {
          // Not answered in time: back to the queue, and the person is set to Away
          // (as an ACD does after a missed offer) so calls stop ringing an empty desk.
          c.state = "queued";
          c.agent = null;
          if (a) this.setAgent(a, "away", null);
          this.emit("call", "queued", { call_uuid: c.id, queue: c.queue, reason: "ring_no_answer" }, c.id);
        } else if (a) {
          this.answer(c, a);
        }
      }
      if ((c.state === "talking") && now >= c.nextLineAt) this.speak(c);
    }

    // Route the oldest waiting calls to the longest-idle available agents.
    const waiting = [...this.calls.values()].filter((c) => c.state === "queued").sort((a, b) => a.queuedAt - b.queuedAt);
    for (const c of waiting) {
      const free = [...this.agents.values()].filter((a) => a.state === "available").sort((a, b) => a.until - b.until);
      const a = free[0];
      if (!a) break;
      c.state = "ringing";
      c.agent = a.ext;
      c.ringUntil = now + (a.human ? 25_000 : rnd(2000, 5000));
      this.emit("call", "offered", { call_uuid: c.id, agent_extension: a.ext, queue: c.queue }, c.id);
      this.setAgent(a, "ringing", c.id);
    }

    for (const a of this.agents.values()) {
      if (a.human) continue;
      if (a.state === "wrap_up" && now > a.until) this.setAgent(a, "available", null);
      else if (a.state === "available" && Math.random() < 0.0008) {
        a.until = now + rnd(60_000, 180_000);
        this.setAgent(a, "away", null);
      } else if (a.state === "away" && now > a.until && a.until > 0) this.setAgent(a, "available", null);
    }
  }

  private newCall() {
    const script = pick(SCRIPTS);
    const [name, number] = script.lang === "ar" ? pick(CALLERS.filter((c) => c[1].startsWith("+9") || c[1].startsWith("+20"))) : pick(CALLERS);
    const id = randomUUID();
    const c: SimCall = { id, script, queue: this.queueFor(script), state: "queued", agent: null, queuedAt: this.clock, patience: rnd(25, 120), ringUntil: 0, line: 0, nextLineAt: 0, alerted: false };
    this.calls.set(id, c);
    this.emit("call", "started", { call_uuid: id, direction: "inbound", caller_id_number: number, caller_name: name, queue: c.queue, language: script.lang, topic: script.topic }, id);
    if (script.ai && Math.random() < AI_HANDOVER_SHARE) {
      const verified = !/not verified/.test(script.ai.brief);
      this.emit("voice", "handoff_requested", {
        call_id: id, session_id: randomUUID(), queue: c.queue, language: script.lang, ...script.ai,
        identity: verified ? { verified: true, method: "date of birth and postcode" } : { verified: false },
        agent: { id: "front-desk", name: "Front desk AI" }, handed_over_at: new Date(this.clock).toISOString(),
      }, id);
    }
    this.emit("call", "queued", { call_uuid: id, queue: c.queue }, id);
  }

  private answer(c: SimCall, a: SimAgent) {
    c.state = "talking";
    c.agent = a.ext;
    c.nextLineAt = this.clock + 2500;
    this.emit("call", "answered", { call_uuid: c.id, agent_extension: a.ext }, c.id);
    this.setAgent(a, "busy", c.id);
  }

  private speak(c: SimCall) {
    const line = c.script.lines[c.line];
    if (!line) {
      const a = this.agents.get(c.agent!);
      if (a && !a.human) this.endCall(c, "NORMAL_CLEARING");
      else c.nextLineAt = Number.POSITIVE_INFINITY; // a person ends their own call
      return;
    }
    c.line++;
    c.nextLineAt = this.clock + rnd(4500, 8000);
    this.emit("call", "transcript_segment", { call_uuid: c.id, speaker: line.s, text: line.t, lang: c.script.lang }, c.id);
    if (line.sent !== undefined) this.emit("ai", "sentiment_scored", { call_uuid: c.id, score: line.sent, model: "simulated" }, c.id);
    if (line.sug) this.emit("ai", "suggestion_made", { call_uuid: c.id, ...line.sug }, c.id);
    if (line.alert && !c.alerted && Math.random() < 0.5) {
      c.alerted = true;
      const a = this.agents.get(c.agent!);
      this.emit("ai", "alert_raised", { call_uuid: c.id, agent_extension: c.agent, severity: line.alert.severity, message: `${line.alert.message} (${a?.name ?? c.agent}, ${c.queue})` }, c.id);
    }
  }

  private endCall(c: SimCall, cause: string) {
    this.calls.delete(c.id);
    this.emit("call", "ended", { call_uuid: c.id, hangup_cause: cause }, c.id);
    const a = c.agent ? this.agents.get(c.agent) : undefined;
    if (!a || a.call !== c.id) return;
    if (c.state === "talking" || c.state === "held") {
      a.until = this.clock + (a.human ? 0 : rnd(5000, 12000));
      this.setAgent(a, "wrap_up", a.human ? c.id : null);
    } else {
      this.setAgent(a, "available", null);
    }
  }

  // ----- actions from a person's agent desktop -----

  human(ext: string, name: string): SimAgent {
    let a = this.agents.get(ext);
    if (!a) {
      a = { ext, name, state: "offline", until: 0, call: null, human: true };
      this.agents.set(ext, a);
    }
    a.human = true;
    return a;
  }

  control(ext: string, name: string, action: string, arg: { call_uuid?: string; state?: string; reason?: string; disposition?: string; notes?: string; target?: string }) {
    this.clock = Date.now();
    const a = this.human(ext, name);
    const c = arg.call_uuid ? this.calls.get(arg.call_uuid) : undefined;
    switch (action) {
      case "set_state": {
        const s = arg.state!;
        if (a.state === "wrap_up" && a.call && s !== "wrap_up") {
          this.emit("call", "wrapped_up", { call_uuid: a.call, agent_extension: ext, disposition: arg.disposition ?? null, notes: arg.notes ?? null }, a.call);
        }
        if (a.state === "busy" || a.state === "ringing") return false;
        this.setAgent(a, s, null, arg.reason ?? "other");
        return true;
      }
      case "answer":
        if (!c || c.state !== "ringing" || c.agent !== ext) return false;
        this.answer(c, a);
        return true;
      case "hold":
      case "resume":
        if (!c || c.agent !== ext) return false;
        c.state = action === "hold" ? "held" : "talking";
        if (action === "resume") c.nextLineAt = this.clock + 2000;
        this.emit("call", action === "hold" ? "held" : "resumed", { call_uuid: c.id, agent_extension: ext }, c.id);
        return true;
      case "hangup":
        if (!c || c.agent !== ext) return false;
        this.endCall(c, "NORMAL_CLEARING");
        return true;
      case "transfer": {
        if (!c || c.agent !== ext || !arg.target) return false;
        const target = this.agents.get(arg.target);
        this.emit("call", "transferred", { call_uuid: c.id, from_extension: ext, to: arg.target }, c.id);
        if (target && target.state === "available" && !target.human) {
          c.agent = target.ext;
          this.emit("call", "answered", { call_uuid: c.id, agent_extension: target.ext }, c.id);
          this.setAgent(target, "busy", c.id);
        } else {
          c.state = "queued";
          c.agent = null;
          this.emit("call", "queued", { call_uuid: c.id, queue: c.queue, reason: "transfer" }, c.id);
        }
        a.until = 0;
        this.setAgent(a, "wrap_up", c.id);
        return true;
      }
    }
    return false;
  }
}

export class Simulator {
  private tenants = new Map<string, TenantSim>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private bus: Bus) {}

  has(tid: string) {
    return this.tenants.has(tid);
  }

  start(tid: string, agents: Array<{ ext: string; name: string }>, opts: { queues?: string[]; maxAgents?: number; load?: number } = {}) {
    if (this.tenants.has(tid)) return;
    const t = new TenantSim(tid, this.bus, agents, opts.queues, opts.maxAgents, opts.load);
    this.tenants.set(tid, t);
    t.announce();
    t.warmUp(20);
    this.timer ??= setInterval(() => {
      for (const s of this.tenants.values()) s.tick();
    }, 1000);
  }

  control(tid: string, ext: string, name: string, action: string, arg: Record<string, string | undefined>) {
    return this.tenants.get(tid)?.control(ext, name, action, arg) ?? false;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
