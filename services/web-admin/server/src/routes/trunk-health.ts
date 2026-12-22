import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { isUuid } from "../lib/db.js";
import { notFound, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

// Trunk health for the Lines page (migration 028): per-trunk call stats and quality from cdrs,
// the trunk event log, live channel use from the phone system's zc.<tid>.pbx.trunk.usage event
// (every 10 s, core NATS) and "Check now" as a NATS request (zc.<tid>.pbx.cmd.trunk_check).

type P = { Params: { tid: string; id: string } };

const RANGES = { "24h": { span: "24 hours", step: "1 hour" }, "7d": { span: "7 days", step: "6 hours" }, "30d": { span: "30 days", step: "1 day" } } as const;
const HealthQuery = z.object({ range: z.enum(["24h", "7d", "30d"]).default("24h") });
const EventsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.coerce.number().int().positive().optional(),
  severity: z.enum(["info", "warning", "error"]).optional(),
});

/** Last usage the phone system reported per trunk; older than 30 s = unknown. */
export interface Usage { in: number; out: number; at: number }
const STALE_MS = 30_000;

export async function trunkHealthRoutes(api: FastifyInstance, ctx: Ctx) {
  const traceQuery=z.object({
    before:z.string().regex(/^\d{1,18}$/).optional(), trunk:z.string().uuid().optional(),
    method:z.enum(["REGISTER","INVITE","ACK","BYE","CANCEL","UPDATE","PRACK","INFO","REFER","NOTIFY","OPTIONS"]).optional(),
    call:z.string().uuid().optional(),dialog:z.string().regex(/^\d{1,18}$/).optional(),
    direction:z.enum(["sent","received"]).optional(), hop:z.enum(["peer","pbx","probe"]).optional(),
    code:z.string().regex(/^[1-6](?:xx|\d\d)$/).optional(),
    window:z.enum(["5","15","60","360","1440"]).optional(),
    q:z.string().trim().min(2).max(160).optional()
  });
  api.get<{Params:{tid:string}}>("/tenants/:tid/sip-trace", async(req,reply)=>{
    const {tid}=req.params;
    await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    reply.header("Cache-Control","private, no-store");
    const q=parse(traceQuery,req.query);
    return ctx.db.tenant(tid,async db=>{
      const args:unknown[]=[tid,Number(q.window||1440)];
      const bind=(v:unknown)=>"$"+args.push(v);
      const where=["s.tenant_id=$1","s.at>now()-$2::int*interval '1 minute'"];
      if(q.before)where.push("s.id<"+bind(q.before));
      if(q.trunk)where.push("s.trunk_id="+bind(q.trunk));
      if(q.method)where.push("s.method="+bind(q.method));
      if(q.direction)where.push("s.direction="+bind(q.direction));
      if(q.hop)where.push("s.hop="+bind(q.hop));
      if(q.dialog)where.push("s.cid=(SELECT cid FROM zc_sip_trace WHERE tenant_id=$1 AND id="+bind(q.dialog)+")");
      if(q.code)where.push(q.code.endsWith("xx")?"s.status/100="+bind(Number(q.code[0])):"s.status="+bind(Number(q.code)));
      if(q.call){
        const key=bind(q.call);
        where.push("(s.cid IN (SELECT cid FROM zc_sip_leg WHERE tenant_id=$1 AND call_uuid="+key+
          " UNION SELECT sip_call_id FROM cdrs WHERE tenant_id=$1 AND call_uuid="+key+") AND EXISTS (SELECT 1 FROM cdrs c WHERE c.tenant_id=$1 AND c.call_uuid="+key+" AND s.at BETWEEN c.start_stamp-interval '30 seconds' AND COALESCE(c.end_stamp,now())+interval '30 seconds'))");
      }
      if(q.q){
        const needle=bind(q.q.toLowerCase());
        where.push("(strpos(lower(s.cid),"+needle+")>0 OR strpos(lower(s.message),"+needle+")>0 OR strpos(s.src,"+needle+")>0 OR strpos(s.dst,"+needle+")>0)");
      }
      const result=await db.query("SELECT s.id::text,s.at,s.trunk_id,t.name AS trunk,s.cid,s.seq,s.method,s.status,s.direction,s.transport,s.src,s.dst,s.hop,s.line FROM zc_sip_trace s LEFT JOIN sip_trunks t ON t.tenant_id=s.tenant_id AND t.id=s.trunk_id WHERE "+where.join(" AND ")+" ORDER BY s.id DESC LIMIT 101",args);
      return {items:result.rows.slice(0,100),more:result.rows.length>100};
    });
  });
  api.get<P>("/tenants/:tid/sip-trace/:id",async(req,reply)=>{
    const {tid,id}=req.params;
    await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    reply.header("Cache-Control","private, no-store");
    if(!/^\d{1,18}$/.test(id))throw notFound("Message");
    const row=await ctx.db.tenant(tid,async db=>(await db.query("SELECT id::text,message FROM zc_sip_trace WHERE tenant_id=$1 AND id=$2",[tid,id])).rows[0]);
    if(!row)throw notFound("Message");
    return row;
  });

  const usage = new Map<string, Usage>(); // trunk_id -> usage
  ctx.bus.subscribe("zc.*.pbx.trunk.usage", (_subject, env) => {
    const trunks = (env.data as { trunks?: Array<{ trunk_id?: string; in?: number; out?: number }> })?.trunks;
    if (!Array.isArray(trunks)) return;
    const now = Date.now();
    for (const t of trunks) {
      if (typeof t.trunk_id === "string") usage.set(t.trunk_id, { in: Number(t.in) || 0, out: Number(t.out) || 0, at: now });
    }
  });
  const live = (id: string) => {
    const u = usage.get(id);
    return u && Date.now() - u.at < STALE_MS ? { in: u.in, out: u.out, total: u.in + u.out, at: new Date(u.at).toISOString() } : null;
  };

  const trunkExists = async (tid: string, id: string) => {
    if (!isUuid(id)) throw notFound("Trunk");
    const r = await ctx.db.tenant(tid, (c) => c.query("SELECT id, name, enabled, max_channels, max_inbound, max_outbound FROM sip_trunks WHERE id = $1", [id]));
    if (!r.rows[0]) throw notFound("Trunk");
    return r.rows[0] as { id: string; name: string; enabled:boolean; max_channels: number | null; max_inbound: number | null; max_outbound: number | null };
  };

  // One tenant-scoped read for all cards. An old reply cannot make a fresh sample look healthy.
  api.get<P>("/tenants/:tid/trunk-monitor", async (req, reply) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    reply.header("Cache-Control", "private, no-store");
    const rows = await ctx.db.tenant(tid, c => c.query<{trunk_id:string}>(`
      SELECT t.id AS trunk_id, now() AS server_time,
        h.history, last_reply.code, last_reply.rtt_ms, last_reply.at AS reply_at,
        (SELECT answer_stamp FROM cdrs WHERE tenant_id=t.tenant_id AND trunk_id=t.id AND direction='inbound'
          AND answer_stamp IS NOT NULL ORDER BY start_stamp DESC LIMIT 1) AS inbound_at,
        (SELECT answer_stamp FROM cdrs WHERE tenant_id=t.tenant_id AND trunk_id=t.id AND direction='outbound'
          AND answer_stamp IS NOT NULL ORDER BY start_stamp DESC LIMIT 1) AS outbound_at,
        -- What tells a working trunk from a faulty one when the checks do not (lib/trunk-status.ts): a call it
        -- carried (any that came in, or one we placed that was answered) and the last check that found it up.
        (SELECT max(start_stamp) FROM cdrs WHERE tenant_id=t.tenant_id AND trunk_id=t.id
          AND start_stamp > now()-interval '24 hours' AND (direction='inbound' OR answer_stamp IS NOT NULL)) AS last_call_at,
        (SELECT max(at) FROM trunk_samples WHERE tenant_id=t.tenant_id AND trunk_id=t.id AND state='up'
          AND at>=now()-interval '7 days') AS last_up_at
      FROM sip_trunks t
      LEFT JOIN LATERAL (
        SELECT json_agg(a ORDER BY a.at DESC) AS history FROM (
          SELECT at,state,detail,interface,link,code,rtt_ms,registration FROM trunk_samples
          WHERE tenant_id=t.tenant_id AND trunk_id=t.id AND at >= t.updated_at
            AND at >= now()-interval '7 days' ORDER BY at DESC LIMIT 60
        ) a
      ) h ON true
      LEFT JOIN LATERAL (
        SELECT at,code,rtt_ms FROM trunk_samples WHERE tenant_id=t.tenant_id AND trunk_id=t.id
          AND code IS NOT NULL AND at>=t.updated_at AND at>=now()-interval '7 days'
          ORDER BY at DESC LIMIT 1
      ) last_reply ON true
      WHERE t.tenant_id=$1 AND t.enabled`, [tid]));
    return {items:rows.rows.map(r=>({...r,live:live(r.trunk_id)}))};
  });

  // Live channels for every trunk, for the cards and the overview.
  api.get<P>("/tenants/:tid/trunks-usage", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const ids = (await ctx.db.tenant(tid, (c) => c.query<{ id: string }>("SELECT id FROM sip_trunks"))).rows.map((r) => r.id);
    return { items: ids.map((id) => ({ trunk_id: id, live: live(id) })), reporting: ids.some((id) => live(id) !== null) };
  });

  api.get<P>("/tenants/:tid/trunks/:id/health", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const { range } = parse(HealthQuery, req.query);
    const trunk = await trunkExists(tid, id);
    const { span, step } = RANGES[range];
    return ctx.db.tenant(tid, async (c) => {
      const series = await c.query(
        `WITH b AS (SELECT generate_series(date_bin($3::interval, now() - $2::interval, 'epoch'), now(), $3::interval) AS t)
         SELECT b.t AS at,
                count(x.*) FILTER (WHERE x.direction = 'inbound')::int AS inbound,
                count(x.*) FILTER (WHERE x.direction = 'outbound')::int AS outbound,
                count(x.*) FILTER (WHERE x.answer_stamp IS NOT NULL)::int AS answered,
                round(avg(x.mos), 2)::float AS mos,
                round(avg(x.jitter_ms), 1)::float AS jitter_ms,
                round(avg(x.loss_pct), 2)::float AS loss_pct
           FROM b LEFT JOIN cdrs x ON x.trunk_id = $1 AND x.start_stamp >= b.t AND x.start_stamp < b.t + $3::interval
          GROUP BY b.t ORDER BY b.t`,
        [id, span, step],
      );
      const t = (await c.query(
        `SELECT count(*)::int AS attempted, count(*) FILTER (WHERE answer_stamp IS NOT NULL)::int AS answered,
                count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
                count(*) FILTER (WHERE direction = 'outbound')::int AS outbound,
                round(avg(billsec) FILTER (WHERE answer_stamp IS NOT NULL))::int AS acd_sec,
                sum(billsec)::int AS talk_sec,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY pdd_ms)::int AS pdd_p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY pdd_ms)::int AS pdd_p95_ms,
                round(avg(mos), 2)::float AS mos_avg,
                round(percentile_cont(0.05) WITHIN GROUP (ORDER BY mos)::numeric, 2)::float AS mos_p5,
                round(avg(jitter_ms), 1)::float AS jitter_avg_ms,
                round(avg(loss_pct), 2)::float AS loss_avg_pct,
                count(*) FILTER (WHERE mos IS NOT NULL AND mos < 3.6)::int AS poor_calls
           FROM cdrs WHERE trunk_id = $1 AND start_stamp >= now() - $2::interval`,
        [id, span],
      )).rows[0];
      const codes = await c.query(
        `SELECT sip_code, count(*)::int AS calls FROM cdrs
          WHERE trunk_id = $1 AND start_stamp >= now() - $2::interval AND sip_code IS NOT NULL AND sip_code >= 300
          GROUP BY sip_code ORDER BY calls DESC, sip_code LIMIT 8`,
        [id, span],
      );
      const worst = await c.query(
        `SELECT call_uuid, start_stamp, caller_id_number, destination_number, direction, billsec, mos::float, jitter_ms::float, loss_pct::float
           FROM cdrs WHERE trunk_id = $1 AND start_stamp >= now() - $2::interval AND mos IS NOT NULL
          ORDER BY mos, start_stamp DESC LIMIT 5`,
        [id, span],
      );
      // Uptime: share of the range the trunk was "up", from its event log (state changes only).
      const up = (await c.query(
        `WITH ev AS (
           SELECT at, kind FROM trunk_events WHERE trunk_id = $1 AND kind IN ('up', 'down', 'register_failed', 'auth_rejected', 'options_timeout')
         ), start AS (
           SELECT (SELECT kind FROM ev WHERE at < now() - $2::interval ORDER BY at DESC LIMIT 1) AS kind
         ), seg AS (
           SELECT greatest(at, now() - $2::interval) AS from_t, lead(at, 1, now()) OVER (ORDER BY at) AS to_t, kind
             FROM ev WHERE at >= now() - $2::interval
         )
         SELECT (SELECT count(*) FROM ev)::int AS events,
                extract(epoch FROM coalesce(sum(to_t - from_t) FILTER (WHERE kind = 'up'), interval '0'))
                  + CASE WHEN (SELECT kind FROM start) = 'up'
                         THEN extract(epoch FROM coalesce((SELECT min(at) FROM ev WHERE at >= now() - $2::interval), now()) - (now() - $2::interval))
                         ELSE 0 END AS up_sec,
                extract(epoch FROM $2::interval) AS span_sec
           FROM seg`,
        [id, span],
      )).rows[0] as { events: number; up_sec: number; span_sec: number };
      return {
        trunk_id: id,
        range,
        live: live(id),
        limits: { total: trunk.max_channels, inbound: trunk.max_inbound, outbound: trunk.max_outbound },
        totals: { ...t, asr: t.attempted ? Math.round((t.answered / t.attempted) * 1000) / 10 : null },
        uptime_pct: up.events ? Math.round((Number(up.up_sec) / Number(up.span_sec)) * 1000) / 10 : null,
        series: series.rows,
        sip_codes: codes.rows,
        worst_calls: worst.rows,
      };
    });
  });

  api.get<P>("/tenants/:tid/trunks/:id/events", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const q = parse(EventsQuery, req.query);
    await trunkExists(tid, id);
    const r = await ctx.db.tenant(tid, (c) => c.query(
      `SELECT id, at, kind, severity, detail, data FROM trunk_events
        WHERE trunk_id = $1 AND ($2::bigint IS NULL OR id < $2) AND ($3::text IS NULL OR severity = $3)
        ORDER BY id DESC LIMIT $4`,
      [id, q.before ?? null, q.severity ?? null, q.limit + 1],
    ));
    const items = r.rows.slice(0, q.limit).map((e) => ({ ...e, id: Number(e.id) }));
    return { items, next_cursor: r.rows.length > q.limit ? String(items.at(-1)!.id) : null };
  });

  // "Check now": DNS, OPTIONS round trip and a registration attempt, done by the phone system.
  api.post<P>("/tenants/:tid/trunks/:id/check", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const trunk=await trunkExists(tid,id);
    if(!trunk.enabled) throw new Problem(409,"trunk_disabled","Trunk disabled","Review the settings first. No diagnostic traffic was sent.");
    if (!ctx.bus.hasNats) throw new Problem(503, "pbx_unavailable", "Phone system unavailable", "This console is not connected to the phone system.");
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "cmd.trunk_check", data: { trunk_id: id } });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 12_000);
    } catch {
      throw new Problem(504, "check_timeout", "No answer", "The phone system did not answer the check. It may not support it yet, or it is busy; try again in a moment.");
    }
    const reg = res.register as { ok?: boolean; code?: number; reason?: string } | null | undefined;
    const optionsCode=typeof res.options_status==="string"?Number(res.options_status.split(" ")[0]):null;
    const ok = (!!optionsCode && optionsCode>=200 && optionsCode<300) && res.ok !== false && (res.dns as { ok?: boolean } | undefined)?.ok !== false && res.options_rtt_ms != null && (!reg || reg.ok !== false);
    await ctx.db.tenant(tid, (c) => c.query(
      "INSERT INTO trunk_events (tenant_id, trunk_id, kind, severity, detail, data) VALUES ($1, $2, 'check_run', $3, $4, $5)",
      [tid, id, ok ? "info" : "warning", `Check run by ${principal.display_name ?? principal.email ?? "an admin"}: ${ok ? "passed" : "problems found"}`, res],
    ));
    return { ...res, ok };
  });
}
