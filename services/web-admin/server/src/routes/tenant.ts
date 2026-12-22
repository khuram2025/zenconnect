import { callInScopeSql, supervisorScope } from "../auth/scope.js";
import { sharedAnswer } from "../lib/shared-answer.js";
import {parse,z} from "../lib/validate.js";
import {badRequest,notFound} from "../lib/problem.js";
import { recordedSql } from "../lib/recording-status.js";
import { MENU_ONLY, OUTCOME_JOIN } from "../lib/call-outcome.js";
import { companyZone, validZone } from "../lib/company-zone.js";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { decodeCursor, encodeCursor, limitOf } from "../lib/audit.js";

type P = { Params: { tid: string } };
type Q = { Querystring: { limit?: string; cursor?: string; q?: string; direction?: string } };

// FreeSWITCH can end a call in a named routing step. Present the dialled
// number for these calls while retaining the original value for diagnostics.
const displayDestination = `CASE WHEN c.destination_number ~ '^(zc_|zxd_[0-9]+$|zx_cause$)'
  THEN coalesce(nullif(r.destination_number, ''), c.destination_number) ELSE c.destination_number END`;
const callsWithReport = `FROM cdrs c LEFT JOIN rpt_calls r ON r.tenant_id=c.tenant_id AND r.call_id=c.call_uuid::text`;

export async function tenantRoutes(api: FastifyInstance, ctx: Ctx) {
  // Overview: tenant, counts, and today's call stats from CDRs. A supervisor limited to their own queues gets the
  // figures of those calls only. Everyone who may see the same calls shares one answer for a few seconds, because it
  // goes through all calls of the day.
  const overview = sharedAnswer<object>(ctx.cfg.sharedAnswerMs);
  // The day and its hours are the company's (lib/company-zone.ts); ?time_zone= is the viewer's, for a company without one.
  api.get<P & { Querystring: { time_zone?: string } }>("/tenants/:tid/overview", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "developer"]);
    const viewerZone = validZone(req.query.time_zone);
    const scope = await supervisorScope(ctx.db, tid, principal);
    const sees = scope ? [[...scope.queueIds].sort(), [...scope.extensions].sort()] : "company";
    const inScope = (args: unknown[]) => (scope ? ` AND ${callInScopeSql(scope, (v) => "$" + args.push(v))}` : "");
    return overview(JSON.stringify([tid, viewerZone, sees]), () => ctx.db.tenant(tid, async (c) => {
      const t = await c.query("SELECT id, slug, name, sip_domain, created_at FROM tenants WHERE id = $1", [tid]);
      const counts = await c.query(
        `SELECT (SELECT count(*) FROM sip_subscribers)::int AS extensions,
                (SELECT count(*) FROM web_users)::int AS users,
                (SELECT count(*) FROM web_users WHERE 'agent' = ANY(roles))::int AS agents`,
      );
      const zone = (await companyZone(c, tid)) ?? viewerZone ?? "UTC";
      const todayArgs: unknown[] = [tid, zone], hourlyArgs: unknown[] = [zone], recentArgs: unknown[] = [];
      const today = await c.query(
        `SELECT count(*)::int AS calls,
                count(*) FILTER (WHERE outcome.answered)::int AS answered,
                count(*) FILTER (WHERE ${MENU_ONLY})::int AS menu_only,
                coalesce(round(avg(outcome.talk_seconds) FILTER (WHERE outcome.answered)), 0)::int AS avg_talk_seconds,
                coalesce(sum(outcome.talk_seconds), 0)::int AS talk_seconds
           FROM cdrs c ${OUTCOME_JOIN}
          WHERE c.tenant_id = $1 AND c.start_stamp >= date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2${inScope(todayArgs)}`,
        todayArgs,
      );
      const hourly = await c.query(
        `WITH now_hour AS (SELECT date_trunc('hour', now() AT TIME ZONE $1) AT TIME ZONE $1 AS at)
         SELECT extract(hour FROM h AT TIME ZONE $1)::int AS hour, count(c.id)::int AS calls
           FROM now_hour, generate_series(at - interval '23 hours', at, interval '1 hour') h
           LEFT JOIN cdrs c ON c.start_stamp >= h AND c.start_stamp < h + interval '1 hour'${inScope(hourlyArgs)}
          GROUP BY h ORDER BY h`,
        hourlyArgs,
      );
      const recent = await c.query(
        `SELECT c.id::text, c.caller_id_number, ${displayDestination} AS destination_number, c.start_stamp,
                outcome.talk_seconds AS billsec, c.hangup_cause, outcome.answered, ${MENU_ONLY} AS menu_only
           ${callsWithReport} ${OUTCOME_JOIN} WHERE true${inScope(recentArgs)} ORDER BY c.start_stamp DESC LIMIT 6`,
        recentArgs,
      );
      return { time_zone: zone, tenant: t.rows[0], counts: counts.rows[0], today: today.rows[0], hourly: hourly.rows, recent_calls: recent.rows };
    }));
  });

  // Apply every predicate before pagination. Local calendar dates arrive as explicit ISO instants.
  api.get<P & Q>("/tenants/:tid/cdrs", async (req) => {
    const { tid }=req.params;
    const {roles,principal}=await requireTenant(req,ctx.db,tid,["tenant_admin","supervisor"]);
    const admin=roles.includes("tenant_admin");
    const query=parse(z.object({
      limit:z.string().optional(),cursor:z.string().optional(),q:z.string().trim().max(150).default(""),
      from:z.string().datetime().optional(),until:z.string().datetime().optional(),
      outcome:z.enum(["answered","unanswered","menu_only","all","recordings"]).default("all"),
      direction:z.enum(["inbound","outbound","internal"]).optional(),
      route:z.string().max(150).optional(),trunk:z.string().uuid().optional(),
      code:z.string().regex(/^(?:[1-6][0-9]{2}|[1-6]xx|none)$/).optional(),
      signal:z.string().regex(/^(?:[1-6][0-9]{2}|[1-6]xx|any)$/).optional(),
      cause:z.string().max(120).optional(),metrics:z.literal("1").optional()
    }),req.query);
    if(query.from&&query.until&&Date.parse(query.from)>=Date.parse(query.until))throw badRequest("Invalid date range");
    const limit=limitOf(query.limit);
    const cursor=decodeCursor(query.cursor);
    const args:unknown[]=[tid];
    const predicates=["c.tenant_id=$1"];
    const bind=(v:unknown)=>"$"+args.push(v);
    // A supervisor limited to their own queues (migration 115) sees those queues' calls and their agents'.
    const scope=await supervisorScope(ctx.db,tid,principal);
    if(scope)predicates.push(callInScopeSql(scope,bind));
    if(query.q){
      const q=bind(query.q);
      predicates.push("(strpos(lower(c.caller_id_number),lower("+q+"))>0 OR strpos(lower(c.destination_number),lower("+q+"))>0 OR strpos(lower(r.destination_number),lower("+q+"))>0 OR c.call_uuid::text="+q+(admin?" OR c.sip_call_id="+q:"")+")");
    }
    const signalMatch="s.tenant_id=c.tenant_id AND s.call_uuid=c.call_uuid AND s.at>now()-interval '7 days'";
    if(query.signal){
      if(!admin)throw badRequest("Signaling filters require a company administrator.");
      const cond=query.signal==="any"?"":query.signal.endsWith("xx")?" AND s.sip_status/100="+bind(Number(query.signal[0])):" AND s.sip_status="+bind(Number(query.signal));
      predicates.push("EXISTS (SELECT 1 FROM zc_call_signals s WHERE "+signalMatch+cond+")");
    }
    if(query.from)predicates.push("c.start_stamp >= "+bind(query.from));
    if(query.until)predicates.push("c.start_stamp < "+bind(query.until));
    if(query.direction)predicates.push("c.direction="+bind(query.direction));
    if(query.route)predicates.push("COALESCE(NULLIF(c.route_tag,''),'Direct')="+bind(query.route));
    if(query.trunk)predicates.push("c.trunk_id="+bind(query.trunk));
    if(query.cause)predicates.push("c.hangup_cause="+bind(query.cause));
    if(query.code==="none")predicates.push("c.sip_code IS NULL");
    else if(query.code)predicates.push(query.code.endsWith("xx")?"c.sip_code/100="+bind(Number(query.code[0])):"c.sip_code="+bind(Number(query.code)));
    if(query.outcome==="answered")predicates.push("outcome.answered");
    if(query.outcome==="unanswered")predicates.push("NOT outcome.answered AND NOT "+MENU_ONLY);
    if(query.outcome==="menu_only")predicates.push(MENU_ONLY);
    if(query.outcome==="recordings")predicates.push(recordedSql);
    const where=" WHERE "+predicates.join(" AND ");
    return ctx.db.tenant(tid, async db=>{
      let metrics;
      if(query.metrics && !cursor){
        const source=(query.q?callsWithReport:"FROM cdrs c")+OUTCOME_JOIN;
        const totals=await db.query(`
          WITH matched AS MATERIALIZED (
            SELECT c.call_uuid,c.sip_code, c.hangup_cause, outcome.talk_seconds AS billsec,outcome.answered,${MENU_ONLY} AS menu_only,
                   coalesce(nullif(c.route_tag,''),'Direct') AS route, ${recordedSql} AS recorded
            ${source} ${where}
          )
          SELECT count(*)::int AS total,count(*) FILTER(WHERE answered)::int AS answered,
                 count(*) FILTER(WHERE menu_only)::int AS menu_only,
                 count(*) FILTER(WHERE recorded)::int AS recorded,
                 round(avg(billsec) FILTER(WHERE answered))::int AS average,
                 coalesce(sum(billsec),0)::float8 AS seconds,
                 ${admin?"(SELECT json_agg(x) FROM (SELECT s.sip_status AS code,count(DISTINCT s.call_uuid)::int AS n FROM zc_call_signals s JOIN matched m ON m.call_uuid=s.call_uuid WHERE s.tenant_id=$1 AND s.at>now()-interval '7 days' AND s.sip_status IS NOT NULL GROUP BY 1 ORDER BY 2 DESC,1 LIMIT 12) x) AS observed,":""}
                 (SELECT json_agg(x) FROM (SELECT sip_code AS code,count(*)::int AS n FROM matched GROUP BY 1 ORDER BY 2 DESC,1 LIMIT 12) x) AS codes,
                 (SELECT json_agg(x) FROM (SELECT hangup_cause AS cause,count(*)::int AS n FROM matched WHERE NOT answered AND NOT menu_only AND hangup_cause IS NOT NULL GROUP BY 1 ORDER BY 2 DESC,1 LIMIT 6) x) AS causes,
                 (SELECT array_agg(DISTINCT route ORDER BY route) FROM matched) AS routes
          FROM matched`,args);
        metrics=totals.rows[0];
      }
      const seek=cursor?" AND c.id < "+bind(cursor)+"::bigint":"";
      const result=await db.query(`SELECT c.id::text,c.call_uuid,c.caller_id_number,${displayDestination} AS destination_number,
          c.destination_number AS raw_destination,c.context,c.start_stamp,c.answer_stamp,c.end_stamp,
          outcome.answered,${MENU_ONLY} AS menu_only,outcome.talk_seconds,
          c.duration,c.billsec,c.hangup_cause,c.route_tag,${recordedSql} AS recorded,c.direction,
          ${admin?"ARRAY(SELECT DISTINCT s.sip_status FROM zc_call_signals s WHERE "+signalMatch+" AND s.sip_status IS NOT NULL ORDER BY 1) AS leg_codes,":""}
          c.trunk_id,t.name AS trunk_name,c.sip_code,c.read_codec,c.write_codec,c.pdd_ms,
          c.mos::float8 AS mos,c.jitter_ms::float8 AS jitter_ms,c.loss_pct::float8 AS loss_pct
          ${callsWithReport} ${OUTCOME_JOIN} LEFT JOIN sip_trunks t ON t.id=c.trunk_id AND t.tenant_id=c.tenant_id
          ${where}${seek} ORDER BY c.id DESC LIMIT ${bind(limit+1)}`,args);
      const items=result.rows.slice(0,limit);
      return {items,next_cursor:result.rows.length>limit?encodeCursor(items[items.length-1].id):null,metrics};
    });
  });

  api.get<{Params:{tid:string;id:string}}>("/tenants/:tid/cdrs/:id/signaling",async(req,reply)=>{
    const {tid,id}=req.params;
    await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    if(!/^[0-9]{1,18}$/.test(id))throw badRequest("Invalid call record");
    reply.header("Cache-Control","private, no-store");
    return ctx.db.tenant(tid,async db=>{
      const rec=(await db.query("SELECT call_uuid,sip_call_id FROM cdrs WHERE tenant_id=$1 AND id=$2",[tid,id])).rows[0];
      if(!rec)throw notFound("Call");
      const events=await db.query(`SELECT s.at,s.leg,s.method,s.sip_status,s.phrase,s.disposition,s.q850,s.source,t.name AS trunk
        FROM zc_call_signals s LEFT JOIN sip_trunks t ON t.tenant_id=s.tenant_id AND t.id=s.trunk_id
        WHERE s.tenant_id=$1 AND s.call_uuid=$2 AND s.at>now()-interval '7 days' ORDER BY s.at LIMIT 64`,[tid,rec.call_uuid]);
      return {sip_call_id:rec.sip_call_id,items:events.rows};
    });
  });
}
