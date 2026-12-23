import { ECDH } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import push, { type PushSubscription } from "web-push";
import type { Ctx } from "../app.js";
import { makeEvent } from "../events/envelope.js";
import { sessionHash } from "../auth/sessions.js";
import { Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

const path = "/phone-app/push";
const hosts = new Set(["fcm.googleapis.com","web.push.apple.com","updates.push.services.mozilla.com"]);
export const subscription = z.object({
  endpoint:z.string().max(2048).refine(v=>{
    try {
      const u=new URL(v);
      return u.protocol==="https:" && hosts.has(u.hostname) && !u.port && !u.username && !u.password &&
        !u.hash && v===u.href && u.pathname.length>1;
    } catch { return false; }
  }),
  keys:z.object({
    auth:z.string().regex(/^[\w-]{22}$/),
    p256dh:z.string().regex(/^[\w-]{87}$/).refine(key=>{
      try { return ECDH.convertKey(Buffer.from(key,"base64url"),"prime256v1").length===65; }
      catch { return false; }
    })
  })
});
const event=z.object({extension:z.string().regex(/^\d{3,6}$/),attempt:z.string().uuid(),
  ringing:z.boolean(),seconds:z.number().int().positive().max(120),
  // What kind of call rings: the only thing about it that a lock screen may show.
  source:z.enum(["direct","queue","group","campaign","callback"]).catch("direct")});
type Offer={attempt:string;until:number;source:string};
type Device={id:string;web_push:PushSubscription};
const invalid=()=>new Problem(401,"pair_required","Connect this phone first.");
const unavailable=()=>new Problem(503,"push_unavailable","Call alerts are unavailable. Try again later.");

export async function refreshPhoneLines(ctx:Ctx,tenantId:string){
  const e=makeEvent({tenantId,domain:"phone",event:"changed",data:{}});
  await ctx.bus.publish(e.subject,e.envelope).catch(()=>{}); // Periodic resync also covers expiry.
}

export function phonePushRoutes(api:FastifyInstance,ctx:Ctx){
  const publicKey=process.env.PHONE_PUSH_PUBLIC_KEY, privateKey=process.env.PHONE_PUSH_PRIVATE_KEY;
  const subject=process.env.PHONE_PUSH_SUBJECT || ctx.cfg.publicUrl;
  const vapidDetails=publicKey && privateKey && subject ? {publicKey,privateKey,subject} : null;
  // Calls ringing each extension now, oldest first. The app shows the latest one.
  const offers=new Map<string,Offer[]>();
  const drop=(key:string,attempt:string)=>{
    const left=(offers.get(key)??[]).filter(o=>o.attempt!==attempt);
    if(left.length) offers.set(key,left); else offers.delete(key);
  };
  async function device(req:FastifyRequest){
    const token=req.sessionToken;
    if(!token) throw invalid();
    const s=await ctx.sessions.get(token);
    if(s?.phone?.kind!=="device" || !s.device_id) throw invalid();
    const b=s.phone;
    const args=[s.device_id,b.uid,sessionHash(token)];
    const row=await ctx.db.tenant(b.tid,async c=>(await c.query(
      `SELECT d.id,d.web_push,x.username FROM mobile_devices d JOIN sip_subscribers x
         ON x.tenant_id=d.tenant_id AND x.id=$4
       WHERE d.id=$1 AND d.user_id=$2 AND d.session_hash=$3 AND d.signed_out_at IS NULL AND d.platform='web'`,
      [...args,b.subscriber])).rows[0]);
    if(!row) throw invalid();
    return {row:row as Device & {username:string},args,b,epoch:s.epoch??0};
  }

  async function send(tid:string,d:Device,offer?:Offer){
    if(!vapidDetails || !d.web_push) return false;
    const TTL=offer?Math.min(30,Math.floor((offer.until-Date.now())/1000)):45;
    if(TTL<1) return false;
    try {
      // No caller identity, tenant, phone credentials or pickup code on the lock screen.
      await push.sendNotification(d.web_push,JSON.stringify(offer?{kind:"call",until:offer.until,source:offer.source}:{kind:"test"}),
        {vapidDetails,TTL,urgency:"high",timeout:5500,topic:offer?"zc-incoming":"zc-test"});
      return true;
    } catch(err){
      const status=Number((err as {statusCode?:number}).statusCode)||0;
      api.log.warn({status},"Phone push delivery failed");
      if(status===404 || status===410) {
        await ctx.db.tenant(tid,c=>c.query(
          "UPDATE mobile_devices SET web_push=NULL WHERE id=$1 AND web_push=$2::jsonb",[d.id,d.web_push]));
        await refreshPhoneLines(ctx,tid);
      }
      return false;
    }
  }

  async function notify(tid:string,ext:string,offer:Offer){
    const rows=await ctx.db.tenant(tid,async c=>(await c.query<Device>(
      `SELECT d.id,d.web_push FROM mobile_devices d
         JOIN web_users u ON u.id=d.user_id AND u.tenant_id=d.tenant_id
         JOIN sip_subscribers s ON s.id=u.sip_subscriber_id AND s.tenant_id=d.tenant_id
         LEFT JOIN extension_settings e ON e.subscriber_id=s.id
        WHERE d.tenant_id=$1 AND s.username=$2 AND d.web_push IS NOT NULL AND d.push_until>now()
          AND d.push_subscriber=s.id AND d.push_epoch=u.session_epoch AND NOT u.disabled
          AND (u.locked_until IS NULL OR u.locked_until<=now()) AND coalesce(e.apps_allowed,true)
          AND d.session_hash IS NOT NULL AND d.signed_out_at IS NULL`,[tid,ext])).rows);
    if(offers.get(tid+":"+ext)?.includes(offer)) await Promise.all(rows.map(d=>send(tid,d,offer)));
  }
  const off=ctx.bus.subscribe("zc.*.phone.offer",(_,env)=>{
    if(!vapidDetails || env.source!=="service/pbx-control" || env.type!=="zc.phone.offer") return;
    const parsed=event.safeParse(env.data);
    if(!parsed.success) return;
    const {extension,attempt,ringing,seconds,source}=parsed.data;
    const key=env.tenantid+":"+extension;
    const prior=offers.get(key)??[];
    if(!ringing) return drop(key,attempt);
    const until=Date.parse(env.time)+seconds*1000;
    const ttl=until-Date.now();
    if(!Number.isFinite(ttl)||ttl<=0||ttl>125000||prior.some(o=>o.attempt===attempt)) return;
    const offer={attempt,until,source};
    offers.set(key,[...prior.slice(-7),offer]);
    setTimeout(()=>drop(key,attempt),ttl).unref();
    void notify(env.tenantid,extension,offer).catch(()=>api.log.warn("Call alert unavailable"));
  });
  api.addHook("onClose",async()=>{off();offers.clear();});

  api.get(path,async req=>{
    const {b,row}=await device(req);
    const offer=offers.get(b.tid+":"+row.username)?.filter(o=>o.until>Date.now()).at(-1);
    return {publicKey:vapidDetails?.publicKey??null,enabled:!!row.web_push,
      offer:row.web_push && offer?offer:null};
  });
  api.post(path,async req=>{
    const {b,args,epoch}=await device(req);
    if(!vapidDetails) throw unavailable();
    const sub=parse(subscription,req.body);
    const changed=await ctx.db.tenant(b.tid,c=>c.query(
      `UPDATE mobile_devices SET web_push=$4,push_epoch=$5,push_subscriber=$6,push_until=to_timestamp($7)
        WHERE id=$1 AND user_id=$2 AND session_hash=$3 AND signed_out_at IS NULL`,
      [...args,sub,epoch,b.subscriber,b.expires/1000]));
    if(!changed.rowCount) throw invalid();
    await refreshPhoneLines(ctx,b.tid);
    return {enabled:true};
  });
  api.delete(path,async(req,reply)=>{
    const {b,args}=await device(req);
    await ctx.db.tenant(b.tid,c=>c.query("UPDATE mobile_devices SET web_push=NULL WHERE id=$1 AND user_id=$2 AND session_hash=$3",args));
    await refreshPhoneLines(ctx,b.tid);
    return reply.code(204).send();
  });
  api.post(path+"/test",{config:{rateLimit:{max:4,timeWindow:"1 minute"}}},async req=>{
    const {b,row}=await device(req);
    if(!await send(b.tid,row)) throw unavailable();
    return {accepted:true};
  });
}
