import type { FastifyInstance } from "fastify";
import { KV_BUCKET } from "./ai-agent-registry.js";
import { parse, z } from "../lib/validate.js";
import { audit } from "../lib/audit.js";
import { notFound, Problem } from "../lib/problem.js";
import type { Ctx } from "../app.js";
import { requireTenant, requireUser } from "../auth/principal.js";
import { serviceUrl } from "./services.js";
import { WEEK_MS, boardContext, replayWeeks } from "../live/board.js";

/**
 * AI agents in the console's Contact center menu (build plan P0-03): how many AI calls are live now,
 * for the "N live" count beside the menu item, and which AI agents this company has.
 *
 *   GET /api/v1/tenants/:tid/ai-agents/live
 *     { live: number | null, source: "voice-agent" | "demo" | "unavailable",
 *       agents: [{ id, name, languages, live }] }
 *
 * Real companies: the voice agent's own list of live sessions (GET /voice/sessions) and its agent
 * catalogue (GET /voice/agents), asked as service:web-admin. Companies on the live simulator (the
 * Northwind demo, LIVE_SIMULATOR=demo): the voice agent has no calls for them, so the count is the
 * number of AI sessions that were in progress at this moment on the same weekday in the seeded history
 * (rpt_ai_sessions; a week ago, or more weeks when the history is older, as the wallboard replays it),
 * which moves with the time of day like the rest of the demo's live screens.
 * When the voice agent does not answer, live is null and the menu shows no count (never an error).
 */
export interface AiAgentRow { builtin_enabled?:boolean; profile?:string; outcomes?:string[]; id: string; name: string; languages: string[]; live: number }
export interface AiAgentsLive { live: number | null; source: "voice-agent" | "demo" | "unavailable"; agents: AiAgentRow[] }

/** GET on the voice agent as service:web-admin, acting for the signed-in user; null when it does not answer. */
export async function voiceAgentGet<T>(ctx: Ctx, tid: string, userId: string, path: string): Promise<T | null> {
  const base = serviceUrl("voice-agent");
  if (!base) return null;
  try {
    const token = await ctx.issuer.mint({ sub: "service:web-admin", aud: "voice-agent", tid, roles: [], act: { sub: userId }, ttlSeconds: 60 });
    const res = await fetch(`${base}/api/v1/tenants/${tid}/voice/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
    });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function aiAgentRoutes(api: FastifyInstance, ctx: Ctx) {
  const cache = new Map<string, { at: number; body: AiAgentsLive }>();
  const voiceAgent = <T>(tid: string, userId: string, path: string) => voiceAgentGet<T>(ctx, tid, userId, path);

  type Entry = {id:string; name:string; languages?:string[]; source?:string; enabled?:boolean; profile?:string; outcomes?:string[]};
  const catalogueFor = (tid:string, uid:string) => voiceAgent<{items?:Entry[]}>(tid,uid,"agents?include_disabled=1");
  api.post<{Params:{tid:string;aid:string}}>("/tenants/:tid/ai-agents/:aid/builtin-availability",async req=>{
    const {tid,aid}=req.params;
    const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    const {enabled}=parse(z.object({enabled:z.boolean()}).strict(),req.body);
    if(!/^[a-z][a-z0-9_-]{1,39}$/.test(aid))throw notFound("Built-in agent");
    const list=await catalogueFor(tid,principal.id);
    const target=list?.items?.find(a=>a.id===aid&&a.source==="file");
    if(!target || typeof target.enabled!=="boolean")throw notFound("Built-in agent");
    await ctx.db.tenant(tid,async c=>{
      const managed=await c.query("SELECT 1 FROM ai_agents WHERE tenant_id=$1 AND agent_id=$2",[tid,aid]);
      if(managed.rowCount) throw new Problem(409,"managed_agent","Managed agent","Use the published agent's controls.");
      await audit(c,tid,principal.id,enabled?"ai_agent.enable_builtin":"ai_agent.disable_builtin",aid,{enabled});
      await ctx.bus.kvPut(KV_BUCKET,tid+".builtin."+aid,enabled?"enabled":"disabled");
    });
    cache.delete(tid);
    for(let n=0;n<6;n++){
      await new Promise(resolve=>setTimeout(resolve,150));
      const next=await catalogueFor(tid,principal.id);
      if(next?.items?.some(a=>a.id===aid&&a.source==="file"&&a.enabled===enabled)){
        cache.delete(tid);
        return {enabled,synced:true};
      }
    }
    throw new Problem(503,"pending","Waiting for the voice service","Toggle sent. Refresh to check whether the new state was applied.");
  });

  async function demoCounts(tid: string, now: Date): Promise<Map<string, number>> {
    const r = await ctx.db.tenant(tid, async (c) => {
      // The same moment the wallboard replays (live/board.ts): the fewest whole weeks back that fall inside the history.
      const weeks = Math.max(1, replayWeeks(now.getTime(), (await boardContext(c, tid, now)).last));
      const then = new Date(now.getTime() - weeks * WEEK_MS);
      return c.query<{ name: string; n: string }>(
        `SELECT coalesce(agent_name, '') AS name, count(*) AS n
           FROM rpt_ai_sessions
          WHERE tenant_id = $1 AND started_at <= $2 AND started_at > $2::timestamptz - interval '2 hours'
            AND coalesce(ended_at, started_at + make_interval(secs => coalesce(duration_sec, 0))) > $2
          GROUP BY 1`,
        [tid, then.toISOString()],
      );
    });
    return new Map(r.rows.map((x) => [x.name, Number(x.n)]));
  }

  api.get<{ Params: { tid: string } }>("/tenants/:tid/ai-agents/live", async (req): Promise<AiAgentsLive> => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const user = requireUser(req);
    const hit = cache.get(tid);
    if (hit && Date.now() - hit.at < 5000) return hit.body;


    type Sessions = { items?: Array<{ agent_id?: string; agent_name?: string }> };
    const catalogue = await catalogueFor(tid,user.id);
    const agents: AiAgentRow[] = (catalogue?.items ?? []).map((a) => ({ id: a.id, name: a.name, languages: a.languages ?? [], live: 0, ...(a.source==="file" && typeof a.enabled==="boolean"?{builtin_enabled:a.enabled,profile:a.profile,outcomes:a.outcomes}:{}) }));

    let body: AiAgentsLive;
    if (ctx.live.simulatedFor(tid)) {
      const counts = await demoCounts(tid, new Date());
      let live = 0;
      for (const [name, n] of counts) {
        live += n;
        const row = agents.find((a) => a.name === name);
        if (row) row.live = n;
      }
      body = { live, source: "demo", agents };
    } else {
      const sessions = await voiceAgent<Sessions>(tid, user.id, "sessions");
      if (!sessions) {
        body = { live: null, source: "unavailable", agents };
      } else {
        const items = sessions.items ?? [];
        for (const s of items) {
          const row = agents.find((a) => a.id === s.agent_id);
          if (row) row.live += 1;
        }
        body = { live: items.length, source: "voice-agent", agents };
      }
    }
    cache.set(tid, { at: Date.now(), body });
    return body;
  });
}
