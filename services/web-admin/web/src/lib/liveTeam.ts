import type { Alert, LiveAgent, LiveCall, LiveMonitor, TenantLive } from "@server/live/projection";
import type { MonitorSettings } from "@server/live/monitoring";

/**
 * The live team page's model: every agent who is signed in, what they are doing and for how long, and why a
 * supervisor may want to step in. Everything comes from facts of the call or from the customer's WORDS (the
 * transcript's sentiment and the supervisor AI's alerts). Nothing is read from anybody's voice.
 */

export type Limits = Pick<MonitorSettings, "long_call_seconds" | "long_away_seconds" | "long_wrap_seconds">;
/** The answer of GET .../live/monitor/settings. */
export interface MonitorRule extends MonitorSettings {
  defaults: boolean;
  simulated: boolean;
  can_change: boolean;
  me: { allowed: boolean; reason: "off" | "admins_only" | "no_extension" | null; session: LiveMonitor | null };
}

export type FlagKind = "alert" | "customer" | "long_call" | "long_away" | "long_wrap";
export interface Flag { kind: FlagKind; urgent: boolean; text: string }
export interface TeamRow {
  agent: LiveAgent;
  seconds: number;
  call: LiveCall | null;
  callSeconds: number | null;
  /** Why this row needs attention, the most urgent first; empty when all is well. */
  flags: Flag[];
  monitors: LiveMonitor[];
}
export type TeamView = "all" | "attention" | "calls" | "away";

/** The customer's words read as very negative (the console's own band, components/live.tsx). */
export const AT_RISK = -0.5;
const minutes = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;

function flagsOf(a: LiveAgent, call: LiveCall | null, callSeconds: number | null, seconds: number, alerts: Alert[], l: Limits): Flag[] {
  const out: Flag[] = [];
  if (call) {
    const own = alerts.filter((x) => x.kind !== "emergency" && x.call_uuid === call.call_uuid && x.severity !== "info");
    const worst = own.find((x) => x.severity === "critical") ?? own[0];
    if (worst) out.push({ kind: "alert", urgent: worst.severity === "critical", text: worst.message });
    if (call.sentiment !== null && call.sentiment <= AT_RISK) out.push({ kind: "customer", urgent: true, text: "The customer's words are very negative" });
    if (callSeconds !== null && callSeconds >= l.long_call_seconds) out.push({ kind: "long_call", urgent: false, text: `Long call: over ${minutes(l.long_call_seconds)}` });
  }
  if (a.state === "away" && seconds >= l.long_away_seconds) out.push({ kind: "long_away", urgent: false, text: `Away for over ${minutes(l.long_away_seconds)}` });
  if (a.state === "wrap_up" && seconds >= l.long_wrap_seconds) out.push({ kind: "long_wrap", urgent: false, text: `Wrap-up for over ${minutes(l.long_wrap_seconds)}` });
  return out.sort((x, y) => Number(y.urgent) - Number(x.urgent));
}

const STATE_ORDER: Record<string, number> = { busy: 0, ringing: 1, wrap_up: 2, away: 3, available: 4 };

export function teamRows(live: Pick<TenantLive, "agents" | "calls" | "alerts" | "monitors">, limits: Limits, now: number): TeamRow[] {
  const rows = [...live.agents.values()].filter((a) => a.state !== "offline").map((agent): TeamRow => {
    const c = agent.call_uuid ? live.calls.get(agent.call_uuid) : undefined;
    // Only a call the agent is on now: the last one stays with them through wrap-up.
    const call = c && (c.state === "talking" || c.state === "held") && agent.state === "busy" && c.agent_extension === agent.extension ? c : null;
    const seconds = Math.max(0, (now - agent.since) / 1000);
    const callSeconds = call ? Math.max(0, (now - (call.answered_at ?? call.started_at)) / 1000) : null;
    return {
      agent, seconds, call, callSeconds, flags: flagsOf(agent, call, callSeconds, seconds, live.alerts, limits),
      monitors: call ? [...live.monitors.values()].filter((m) => m.call_id === call.call_uuid && m.agent_extension === agent.extension) : [],
    };
  });
  const urgency = (r: TeamRow) => (r.flags.some((f) => f.urgent) ? 0 : r.flags.length ? 1 : 2);
  return rows.sort((a, b) => urgency(a) - urgency(b) || (STATE_ORDER[a.agent.state] ?? 9) - (STATE_ORDER[b.agent.state] ?? 9)
    || (urgency(a) < 2 ? b.seconds - a.seconds : 0) || a.agent.name.localeCompare(b.agent.name));
}

export const inView = (r: TeamRow, v: TeamView): boolean =>
  v === "all" || (v === "attention" ? r.flags.length > 0 : v === "calls" ? r.call !== null : r.agent.state === "away");

/** Why the caller cannot join calls, in words; null when they can. */
export function whyNot(rule: MonitorRule): string | null {
  switch (rule.me.reason) {
    case "off": return rule.can_change ? "Listening to live calls is switched off. You can switch it on in Settings." : "Listening to live calls is switched off for your company. An administrator can switch it on.";
    case "admins_only": return "Only administrators may listen to live calls in your company.";
    case "no_extension": return "Your account has no extension to ring. Ask an administrator to link one in Users.";
    default: return null;
  }
}

/** Whether this call may be joined under the rule; the server checks again. */
export function callBlocked(rule: MonitorRule, call: Pick<LiveCall, "queue_id" | "agent_extension">, ownExtension: string | null | undefined): string | null {
  if (ownExtension && call.agent_extension === ownExtension) return "This is your own call";
  if (!call.queue_id && !rule.simulated && !rule.include_direct_calls) return "Not a queue call: your company allows listening to queue calls only";
  return null;
}

/**
 * Whether the phone rings because of the supervisor's own click a moment ago: the phone system calls with the
 * agent's number and "Listen: 1001" as the name (services/pbx-control/monitor.py). Any other call keeps ringing.
 */
export const isMyJoinRing = (
  expected: { ext: string; until: number } | null,
  ring: { direction: string; state: string; peer: string; peerName: string | null } | null | undefined,
  now: number,
): boolean => !!expected && !!ring && now <= expected.until && ring.direction === "incoming" && ring.state === "ringing"
  && ring.peer === expected.ext && new RegExp(`^(Listen|Whisper|Barge): ${expected.ext}$`).test(ring.peerName ?? "");
