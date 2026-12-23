import type { Bus } from "../events/bus.js";
import type { Envelope } from "../events/envelope.js";
import { makeEvent } from "../events/envelope.js";
import { audit } from "../lib/audit.js";
import type { Db, Tx } from "../lib/db.js";
import { Problem } from "../lib/problem.js";
import type { LiveHub } from "./hub.js";
import type { LiveMonitor, MonitorMode } from "./projection.js";

/**
 * Supervisors on live calls: listen, whisper, barge (ADR 0060, migration 160).
 *
 * The session's row and its audit entry are written first and only then is the phone system asked, so nobody can
 * be on a call without a record. pbx-control says what became of it (zc.<tid>.monitor.leg); what it says goes into
 * the row, into the audit log and to the live screens (zc.<tid>.monitor.updated, in this process only). Every
 * minute, and after a restart, open sessions are compared with the phone system: a row without a leg is closed, a
 * leg without a row is hung up, and people who may no longer listen are taken off the call.
 */

export const MONITOR_MODES = ["listen", "whisper", "barge"] as const;

export interface MonitorSettings {
  enabled: boolean;
  /** supervisors: supervisors and administrators. admins: administrators only. */
  who: "supervisors" | "admins";
  modes: MonitorMode[];
  notify_agent: boolean;
  include_direct_calls: boolean;
  long_call_seconds: number;
  long_away_seconds: number;
  long_wrap_seconds: number;
}

/** What applies until an administrator decides (the column defaults of migration 160). */
export const MONITOR_DEFAULTS: MonitorSettings = {
  enabled: false, who: "supervisors", modes: [...MONITOR_MODES], notify_agent: true, include_direct_calls: false,
  long_call_seconds: 600, long_away_seconds: 900, long_wrap_seconds: 180,
};
const SETTING_COLS = Object.keys(MONITOR_DEFAULTS).join(", ");

export async function readMonitorSettings(c: Tx, tid: string): Promise<MonitorSettings & { saved: boolean }> {
  const row = (await c.query<MonitorSettings>(`SELECT ${SETTING_COLS} FROM live_monitor_settings WHERE tenant_id = $1`, [tid])).rows[0];
  return row ? { ...row, saved: true } : { ...MONITOR_DEFAULTS, saved: false };
}

/** What the supervisor reads when the phone system refuses (monitor.py's codes). */
const REFUSED: Record<string, [status: number, detail: string]> = {
  call_gone: [409, "This call has already ended."],
  agent_left: [409, "The agent is no longer on this call."],
  own_call: [422, "You are on this call yourself."],
  payment: [409, "The customer is paying by card right now. Try again when the payment is finished."],
  unknown_extension: [422, "The phone system does not know your extension."],
  busy: [409, "Your phone is on another call. Finish it, then try again."],
  unregistered: [409, "Your phone is not connected. Open your phone, then try again."],
  no_answer: [409, "Your phone was not answered."],
  rejected: [409, "The call was declined on your phone."],
  not_answered: [409, "Answer your phone first, then choose how to join."],
};

export interface JoinRequest {
  callId: string;
  mode: MonitorMode;
  supervisor: { id: string; name: string; extension: string | null };
  agent: { extension: string; name: string | null };
  queue: { id: string | null; name: string | null };
  notify: boolean;
}

const COLS = `id, call_id, mode, state, supervisor_user_id, supervisor_name, agent_extension, agent_notified, simulated,
  extract(epoch FROM started_at) * 1000 AS started_ms, extract(epoch FROM joined_at) * 1000 AS joined_ms`;
interface Row {
  id: string; call_id: string; mode: MonitorMode; state: LiveMonitor["state"]; supervisor_user_id: string; supervisor_name: string;
  agent_extension: string; agent_notified: boolean; simulated: boolean; started_ms: string; joined_ms: string | null;
}
/** The live screens' copy of a session. */
const view = (r: Row): LiveMonitor => ({
  id: r.id, call_id: r.call_id, mode: r.mode, state: r.state, supervisor_user_id: r.supervisor_user_id, supervisor_name: r.supervisor_name,
  agent_extension: r.agent_extension, agent_notified: r.agent_notified, since: Math.round(Number(r.joined_ms ?? r.started_ms)),
});

export class LiveMonitoring {
  private offs: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  /** Events and checks of one company are handled one after the other. */
  private queue = new Map<string, Promise<unknown>>();

  constructor(private db: Db, private bus: Bus, private live: LiveHub, private log?: { warn: (o: object, m: string) => void }) {
    this.offs.push(bus.subscribe("zc.*.monitor.leg", (subject, env) => {
      const tid = subject.split(".")[1]!;
      void this.serial(tid, () => this.onLeg(tid, env)).catch((err) => this.log?.warn({ err: String(err), tid }, "live monitoring: event not recorded"));
    }));
    // Simulated calls have no phone system to say that the supervisor is off the call.
    this.offs.push(bus.subscribe("zc.*.call.ended", (subject, env) => {
      const tid = subject.split(".")[1]!;
      const id = (env.data as { call_uuid?: string } | null)?.call_uuid;
      if (!id || !live.simulatedFor(tid)) return;
      for (const m of live.monitors(tid)) if (m.call_id === id) void this.finish(tid, m.id, "call_ended").catch(() => {});
    }));
  }

  /** Checks open sessions now and every minute. */
  start() {
    void this.check();
    this.timer = setInterval(() => void this.check(), 60_000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.offs.forEach((f) => f());
  }

  private serial<T>(tid: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queue.get(tid) ?? Promise.resolve()).then(fn, fn);
    this.queue.set(tid, run.catch(() => {}));
    return run;
  }

  private show(tid: string, m: LiveMonitor) {
    const ev = makeEvent({ tenantId: tid, domain: "monitor", event: "updated", correlationId: m.call_id, data: { ...m } });
    this.bus.publishLocal(ev.subject, ev.envelope);
  }

  private ask(tid: string, action: string, data: Record<string, unknown>, timeoutMs = 5000) {
    const ev = makeEvent({ tenantId: tid, domain: "call", event: `cmd.${action}`, data });
    return this.bus.request(ev.subject, ev.envelope, timeoutMs);
  }

  /** The supervisor's open session, if any. */
  async mine(tid: string, userId: string): Promise<LiveMonitor | null> {
    const r = await this.db.tenant(tid, (c) => c.query<Row>(`SELECT ${COLS} FROM live_monitor_sessions WHERE supervisor_user_id = $1 AND state <> 'ended'`, [userId]));
    return r.rows[0] ? view(r.rows[0]) : null;
  }

  /** Joins a call, or changes how the supervisor is on it. The caller has checked that they may. */
  async join(tid: string, j: JoinRequest): Promise<LiveMonitor> {
    const open = await this.mine(tid, j.supervisor.id);
    if (open && open.call_id === j.callId && open.agent_extension === j.agent.extension) return this.change(tid, open, j);
    if (open) await this.leave(tid, open.id, "replaced");
    const simulated = this.live.simulatedFor(tid);
    const m = await this.db.tenant(tid, async (c) => {
      const r = await c.query<Row>(
        `INSERT INTO live_monitor_sessions (tenant_id, call_id, supervisor_user_id, supervisor_name, supervisor_extension, agent_extension, agent_user_id,
                                            agent_name, queue_id, queue_name, mode, modes_used, agent_notified, simulated)
         VALUES ($1, $2, $3, left($4, 200), $5, $6,
                 (SELECT w.id FROM sip_subscribers s JOIN web_users w ON w.sip_subscriber_id = s.id WHERE s.username = $6 AND NOT w.disabled ORDER BY w.created_at LIMIT 1),
                 left($7, 200), $8, left($9, 200), $10, ARRAY[$10], $11, $12)
         RETURNING ${COLS}`,
        [tid, j.callId, j.supervisor.id, j.supervisor.name, j.supervisor.extension, j.agent.extension, j.agent.name, j.queue.id, j.queue.name, j.mode, j.notify, simulated]);
      await audit(c, tid, j.supervisor.id, "live.monitor.requested", `call:${j.callId}`,
        { session_id: r.rows[0]!.id, mode: j.mode, agent_extension: j.agent.extension, agent_told: j.notify, ...(simulated ? { simulated } : {}) });
      return view(r.rows[0]!);
    });
    this.show(tid, m);
    if (simulated) return (await this.record(tid, m.id, "active", m.mode)) ?? m;
    let res: Record<string, unknown>;
    try {
      res = await this.ask(tid, "monitor", { monitor_id: m.id, call_id: j.callId, agent_extension: j.agent.extension, supervisor_extension: j.supervisor.extension, mode: j.mode, notify_agent: j.notify });
    } catch {
      // It may still have been carried out: take it back.
      await this.ask(tid, "monitor_stop", { monitor_id: m.id }, 2000).catch(() => {});
      await this.finish(tid, m.id, "no_reply");
      throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Try again in a moment.");
    }
    if (res.ok !== true) {
      const code = String(res.code ?? "failed");
      await this.finish(tid, m.id, code);
      throw this.refusal(code);
    }
    return this.live.monitors(tid).find((x) => x.id === m.id) ?? m;
  }

  private refusal(code: string) {
    const [status, detail] = REFUSED[code] ?? [502, "The phone system could not do this. Try again in a moment."];
    return new Problem(status, code, "Not joined", detail);
  }

  private async change(tid: string, m: LiveMonitor, j: JoinRequest): Promise<LiveMonitor> {
    if (m.mode === j.mode) return m;
    // Recorded before it happens, and taken back in the record when the phone system refuses.
    const set = (mode: MonitorMode, action: string, detail: Record<string, unknown>) => this.db.tenant(tid, async (c) => {
      const r = await c.query<Row>(
        `UPDATE live_monitor_sessions SET mode = $2, modes_used = CASE WHEN $2 = ANY (modes_used) THEN modes_used ELSE modes_used || $2::text END
          WHERE id = $1 AND state <> 'ended' RETURNING ${COLS}`, [m.id, mode]);
      if (r.rows[0]) await audit(c, tid, j.supervisor.id, action, `call:${m.call_id}`, { session_id: m.id, agent_extension: m.agent_extension, ...detail });
      return r.rows[0] ? view(r.rows[0]) : null;
    });
    const next = await set(j.mode, "live.monitor.mode_changed", { from: m.mode, to: j.mode });
    if (!next) throw this.refusal("call_gone");
    if (!this.live.simulatedFor(tid)) {
      let code: string | null;
      try {
        const res = await this.ask(tid, "monitor", { monitor_id: m.id, call_id: m.call_id, agent_extension: m.agent_extension, supervisor_extension: j.supervisor.extension, mode: j.mode, notify_agent: m.agent_notified });
        code = res.ok === true ? null : String(res.code ?? "failed");
      } catch {
        code = "no_reply";
      }
      if (code === "no_reply") {
        // Nobody knows in which mode the supervisor is now: off the call.
        await this.leave(tid, m.id, "no_reply");
        throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer, so you were taken off the call.");
      }
      if (code) {
        await set(m.mode, "live.monitor.mode_refused", { asked: j.mode, stays: m.mode, code });
        throw this.refusal(code);
      }
    }
    this.show(tid, next);
    return next;
  }

  /** Takes a supervisor off the call. */
  async leave(tid: string, id: string, reason: string): Promise<void> {
    if (!this.live.simulatedFor(tid)) {
      const res = await this.ask(tid, "monitor_stop", { monitor_id: id }, 3000).catch(() => null);
      if (res?.ok !== true) {
        // Not known to be off: the row stays open and the check of every minute finds out.
        throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Hang up your phone to leave the call.");
      }
    }
    await this.finish(tid, id, reason);
  }

  /** Writes down what the phone system said. */
  private async onLeg(tid: string, env: Envelope) {
    const d = (env.data ?? {}) as { monitor_id?: string; state?: string; mode?: string; reason?: string };
    if (!d.monitor_id || !/^[0-9a-f-]{36}$/.test(d.monitor_id)) return;
    if (d.state === "ended") return void (await this.finish(tid, d.monitor_id, d.reason ?? "ended"));
    if (d.state !== "active" && d.state !== "paused") return;
    const known = await this.record(tid, d.monitor_id, d.state, (MONITOR_MODES as readonly string[]).includes(d.mode ?? "") ? (d.mode as MonitorMode) : null);
    if (!known) await this.ask(tid, "monitor_stop", { monitor_id: d.monitor_id }, 3000); // nobody may listen without a record
  }

  private async record(tid: string, id: string, state: "active" | "paused", mode: MonitorMode | null): Promise<LiveMonitor | null> {
    const m = await this.db.tenant(tid, async (c) => {
      const before = (await c.query<{ joined: boolean }>("SELECT joined_at IS NOT NULL AS joined FROM live_monitor_sessions WHERE id = $1 AND state <> 'ended' FOR UPDATE", [id])).rows[0];
      if (!before) return null;
      const r = await c.query<Row>(
        `UPDATE live_monitor_sessions SET state = $2, mode = coalesce($3, mode), joined_at = coalesce(joined_at, now()) WHERE id = $1 RETURNING ${COLS}`, [id, state, mode]);
      const x = r.rows[0]!;
      if (!before.joined) await audit(c, tid, x.supervisor_user_id, "live.monitor.joined", `call:${x.call_id}`, { session_id: id, mode: x.mode, agent_extension: x.agent_extension });
      return view(x);
    });
    if (m) this.show(tid, m);
    return m;
  }

  /** Closes the record once, whoever says it first. */
  private async finish(tid: string, id: string, reason: string): Promise<void> {
    const m = await this.db.tenant(tid, async (c) => {
      const r = await c.query<Row & { secs: number; modes_used: string[] }>(
        `UPDATE live_monitor_sessions SET state = 'ended', ended_at = now(), end_reason = left($2, 40) WHERE id = $1 AND state <> 'ended'
          RETURNING ${COLS}, coalesce(round(extract(epoch FROM now() - joined_at)), 0)::int AS secs, modes_used`, [id, reason]);
      const x = r.rows[0];
      if (!x) return null;
      await audit(c, tid, x.supervisor_user_id, "live.monitor.ended", `call:${x.call_id}`,
        { session_id: id, agent_extension: x.agent_extension, reason, seconds_on_call: x.secs, modes_used: x.joined_ms ? x.modes_used : [] });
      return view(x);
    });
    if (m) this.show(tid, m);
  }

  private async check() {
    try {
      const r = await this.db.platform((c) => c.query<{ t: string }>("SELECT t FROM live_monitor_open_tenants() AS t"));
      for (const { t } of r.rows) await this.serial(t, () => this.reconcile(t));
    } catch (err) {
      this.log?.warn({ err: String(err) }, "live monitoring: open sessions could not be checked");
    }
  }

  /** Compares a company's open sessions with its rules and with the phone system. */
  async reconcile(tid: string): Promise<void> {
    await this.live.ensure(tid);
    const simulated = this.live.simulatedFor(tid);
    const { rows, settings } = await this.db.tenant(tid, async (c) => ({
      settings: await readMonitorSettings(c, tid),
      rows: (await c.query<Row & { roles: string[] | null; young: boolean }>(
        `SELECT ${COLS.replace(/\b(id|state|mode)\b/g, "m.$1")}, u.roles, m.started_at > now() - interval '30 seconds' AS young
           FROM live_monitor_sessions m LEFT JOIN web_users u ON u.id = m.supervisor_user_id AND NOT u.disabled WHERE m.state <> 'ended'`)).rows,
    }));
    const s = simulated && !settings.saved ? { ...settings, enabled: true } : settings;
    const shown = new Set(this.live.monitors(tid).map((m) => m.id));
    let legs: Set<string> | null = null;
    if (!simulated && rows.length) {
      const res = await this.ask(tid, "monitor_list", {}, 4000).catch(() => null);
      if (res?.ok === true && Array.isArray(res.monitors)) legs = new Set((res.monitors as Array<{ monitor_id: string }>).map((m) => m.monitor_id));
    }
    for (const r of rows) {
      const call = this.live.callDetail(tid, r.call_id)?.call;
      if (simulated ? !call || call.state === "ended" : legs && !legs.has(r.id) && !r.young) await this.finish(tid, r.id, simulated ? "call_ended" : "lost");
      else if (simulated ? !s.enabled : !mayListen(s, r.roles ?? []) || !s.modes.includes(r.mode)) await this.leave(tid, r.id, "not_allowed").catch(() => {});
      else if (!shown.has(r.id)) this.show(tid, view(r)); // after a restart
    }
    for (const id of legs ?? []) if (!rows.some((r) => r.id === id)) await this.ask(tid, "monitor_stop", { monitor_id: id }, 3000).catch(() => {});
  }
}

/** Whether someone with these roles may join calls under the company's rule. */
export const mayListen = (s: MonitorSettings, roles: string[]) =>
  s.enabled && (roles.includes("tenant_admin") || (s.who === "supervisors" && roles.includes("supervisor")));
