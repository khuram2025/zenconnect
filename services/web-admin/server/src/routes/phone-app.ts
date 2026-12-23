import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import type { SessionData } from "../auth/sessions.js";
import { requireTenant, requireUser } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { Problem, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { bindDeviceSession, deviceSignedOut } from "./mobile.js";

import { phonePushRoutes } from "./phone-push.js";

type Binding = NonNullable<SessionData["phone"]>;
const PAIR = 300;
const LIFE = 30 * 86400;
const invalid = () => new Problem(401, "phone_pairing", "Code expired or already used. Generate a new QR code on your computer.");
const allowed = new Set(["GET /agent/sip", "GET /agent/parked", "GET /directory", "GET /me/calls", "GET /me/voicemail", "GET /me/voicemail/:id/audio",
  "POST /me/voicemail/:id", "DELETE /me/voicemail/:id", "POST /agent/phone-calls", "POST /agent/park"].map(route => route.replace(" ", " /api/v1/tenants/:tid")));

// The cookie is inert on ordinary console requests, including bearer and WebSocket sign-ins.
export function phoneRequest(req: FastifyRequest, s: SessionData) {
  const b = s.phone;
  if (b?.kind !== "device" || !s.device_id || b.expires <= Date.now()) return;
  const path = req.routeOptions.url;
  if (path === "/api/v1/phone-app/push" && ["GET","POST","DELETE"].includes(req.method)) return b.uid;
  if (path === "/api/v1/phone-app/push/test" && req.method === "POST") return b.uid;
  if (path === "/api/v1/phone-app/session" && ["GET","DELETE"].includes(req.method)) return b.uid;
  if (path && allowed.has(req.method + " " + path) && (req.params as {tid?: string}).tid === b.tid) return b.uid;
}

export async function phoneUser(ctx: Ctx, b: Binding, epoch?: number) {
  return ctx.db.tenant(b.tid, async c => (await c.query(
    `SELECT u.display_name AS name, u.tenant_id AS tid, s.username AS extension, u.session_epoch
       FROM web_users u JOIN sip_subscribers s ON s.id=u.sip_subscriber_id AND s.tenant_id=u.tenant_id
       LEFT JOIN extension_settings e ON e.subscriber_id=s.id
      WHERE u.id=$1 AND u.tenant_id=$2 AND s.id=$3 AND NOT u.disabled AND coalesce(e.apps_allowed,true)
        AND u.roles && ARRAY['agent','supervisor','tenant_admin']::text[]
        AND (u.locked_until IS NULL OR u.locked_until <= now()) AND ($4::bigint IS NULL OR u.session_epoch=$4)`,
    [b.uid,b.tid,b.subscriber,epoch ?? null])).rows[0]);
}

const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const limit = { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } };
export async function phoneAppRoutes(api: FastifyInstance, ctx: Ctx) {
  phonePushRoutes(api,ctx);
  async function issueOwnCode(req:FastifyRequest,reply:FastifyReply,tid:string){
    const { principal: p } = await requireTenant(req, ctx.db, tid, ["agent","supervisor","tenant_admin"]);
    if (p.tenant_id !== tid || !p.sip_subscriber_id) throw new Problem(403,"phone_disabled","Connect your own extension first.");
    const now = Date.now();
    const phone: Binding = { kind:"pair",uid:p.id,tid,subscriber:String(p.sip_subscriber_id),expires:now+PAIR*1000 };
    const user = await phoneUser(ctx,phone);
    if (!user) throw new Problem(403,"phone_disabled","Mobile access is disabled for this extension.");
    const ticket = await ctx.sessions.create({ user_id:"",phone,ttl:PAIR,epoch:user.session_epoch,created_at:now });
    reply.header("Cache-Control","no-store");
    return { code:ticket, seconds:PAIR, extension:user.extension, name:user.name };
  }
  api.post<{Params:{tid:string}}>("/tenants/:tid/me/phone-pair",limit,
    (req,reply)=>issueOwnCode(req,reply,req.params.tid));
  // Desktop entry on the PWA welcome screen. Only a signed-in console can
  // issue a ticket. A paired device must never be able to create another.
  api.post("/phone-app/my-qr",limit,async(req,reply)=>{
    const tid=requireUser(req).tenant_id;
    if(!tid) throw new Problem(403,"phone_disabled","Sign in to your company with an extension first.");
    return issueOwnCode(req,reply,tid);
  });

  // Admin-issued tickets carry the selected user's line and session epoch.
  // The console administrator's identity is only used for authorization and audit.
  api.post<{Params:{tid:string;id:string}}>("/tenants/:tid/users/:id/phone-pair",limit,async(req,reply)=>{
    const {tid,id}=req.params;
    const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    const expected=parse(z.object({extension:z.string().min(1).max(32)}),req.body);
    const uid=parse(z.uuid(),id);
    const target=await ctx.db.tenant(tid,async c=>(await c.query(
      "SELECT sip_subscriber_id FROM web_users WHERE tenant_id=$1 AND id=$2",[tid,uid])).rows[0]);
    if(!target) throw notFound("User");
    if(!target.sip_subscriber_id) throw new Problem(409,"no_extension","Link an extension before pairing.");
    const now=Date.now();
    const phone:Binding={kind:"pair",uid,tid,subscriber:String(target.sip_subscriber_id),
      expires:now+PAIR*1000,issuedBy:principal.id,extension:expected.extension};
    const user=await phoneUser(ctx,phone);
    if(!user) throw new Problem(403,"phone_disabled","Check sign-in, calling role and app access for this user.");
    if(user.extension!==expected.extension) throw new Problem(409,"line_changed","The extension changed. Refresh the user page.");
    await ctx.db.tenant(tid,c=>audit(c,tid,principal.id,"admin.phone_pair_created",`web_user/${uid}`,{seconds:PAIR}));
    const ticket=await ctx.sessions.create({user_id:"",phone,ttl:PAIR,epoch:user.session_epoch,created_at:now});
    reply.header("Cache-Control","no-store");
    return {code:ticket,seconds:PAIR,extension:user.extension};
  });

  api.post("/phone-app/pair-status",async(req,reply)=>{
    const p=requireUser(req);
    const {code:ticket}=parse(z.object({code}),req.body);
    const b=(await ctx.sessions.get(ticket))?.phone;
    reply.header("Cache-Control","no-store");
    return {pending:b?.kind==="pair" && (b.issuedBy??b.uid)===p.id && b.expires>Date.now()};
  });

  api.post("/phone-app/cancel", async (req,reply) => {
    const p = requireUser(req);
    const body = parse(z.object({code}),req.body);
    const s = await ctx.sessions.get(body.code);
    if (s?.phone?.kind === "pair" && (s.phone.issuedBy ?? s.phone.uid) === p.id) await ctx.sessions.destroy(body.code);
    return reply.code(204).send();
  });

  const cookie = { httpOnly:true,secure:ctx.cfg.cookieSecure,sameSite:"strict" as const,path:"/api/v1" };
  api.post("/phone-app/connect", limit, async (req,reply) => {
    const body = parse(z.object({code}),req.body);
    const ticket = await ctx.sessions.get(body.code);
    if (ticket?.phone?.kind !== "pair" || ticket.phone.expires <= Date.now()) throw invalid();
    const s = await ctx.sessions.take(body.code);
    if (s?.phone?.kind !== "pair" || s.phone.expires <= Date.now()) throw invalid();
    const b = s.phone;
    const u = await phoneUser(ctx,b,s.epoch);
    if (!u || (b.extension && u.extension!==b.extension)) throw invalid();
    if(b.issuedBy){
      const issuer=await ctx.db.platform(async c=>(await c.query("SELECT * FROM auth_load_session($1)",[b.issuedBy])).rows[0]);
      if(!issuer || issuer.disabled || !(issuer.tenant_id===b.tid && issuer.roles.includes("tenant_admin") ||
        issuer.tenant_id===null && issuer.roles.includes("platform_admin"))) throw invalid();
    }
    const name = /iPhone|iPad/i.test(req.headers["user-agent"] ?? "") ? "ZenConnect · iOS web app"
      : /Android/i.test(req.headers["user-agent"] ?? "") ? "ZenConnect · Android web app" : "ZenConnect · Web app";
    const id: string = await ctx.db.tenant(b.tid,async c => {
      const device = (await c.query(`INSERT INTO mobile_devices(tenant_id,user_id,name,platform,set_up_by)
         VALUES ($1,$2,$3,'web','qr') RETURNING id`,[b.tid,b.uid,name])).rows[0].id;
      await audit(c,b.tid,b.uid,"auth.mobile_signed_in",`web_user/${b.uid}`,{device,platform:"web",via:"qr",issued_by:b.issuedBy??b.uid});
      return device;
    });
    const now = Date.now();
    const token = await ctx.sessions.create({user_id:"",device_id:id,client:"phone-pwa",epoch:s.epoch,
      created_at:now,ttl:LIFE,phone:{tid:b.tid,uid:b.uid,subscriber:b.subscriber,kind:"device",expires:now+LIFE*1000}});
    try { await bindDeviceSession(ctx,b.tid,id,token); }
    catch(e) { await ctx.sessions.destroy(token); throw e; }
    const prior=req.cookies.zc_phone;
    if (prior) {
      const old=await ctx.sessions.get(prior);
      if (old?.phone?.kind==="device" && old.device_id) {
        await ctx.sessions.destroy(prior);
        await deviceSignedOut(ctx,old.phone.tid,old.device_id);
      }
    }
    reply.header("Cache-Control","no-store").setCookie("zc_phone",token,{...cookie,maxAge:LIFE});
    return {tid:u.tid,name:u.name,extension:u.extension};
  });
  api.get("/phone-app/session", async (req,reply) => {
    const s=req.sessionToken && await ctx.sessions.get(req.sessionToken);
    if (!s || s.phone?.kind!=="device") throw new Problem(401,"pair_required","Scan a phone QR code to connect.");
    const u=await phoneUser(ctx,s.phone,s.epoch);
    if (!u) throw invalid();
    reply.header("Cache-Control","no-store");
    return {tid:u.tid,name:u.name,extension:u.extension};
  });
  api.delete("/phone-app/session",async (req,reply) => {
    const token=req.cookies.zc_phone;
    const s=token && await ctx.sessions.get(token);
    if (token && s && s.phone?.kind==="device" && s.device_id) {
      await ctx.sessions.destroy(token);
      await deviceSignedOut(ctx,s.phone.tid,s.device_id);
    }
    return reply.clearCookie("zc_phone",cookie).code(204).send();
  });
}
