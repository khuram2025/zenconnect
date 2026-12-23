import {readFile,realpath,stat} from "node:fs/promises";
import {resolve,extname} from "node:path";
import {ownVoicemailPath} from "./phone.js";
import { createReadStream,existsSync } from "node:fs";
import {requireUser} from "../auth/principal.js";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { passwordProblemFor, reusedPassword, rulesFor, REUSED } from "../auth/policy.js";
import { hashPassword } from "../auth/password.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { badRequest, notFound, Problem } from "../lib/problem.js";
import { randomBytes, createHash, createCipheriv, createDecipheriv } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import nodemailer from "nodemailer";

const templates={
 pwa:{subject:"Set up your ZenConnect web phone",body:"Hello {{name}},\n\nSign in on a computer, open Devices & QR and create your personal web phone QR code. Scan it with your phone and choose Add to Home Screen. Allow microphone and notification access.\n\n{{link}}\n\nYour extension is {{extension}}. Do not share the QR code."},
 missed_call:{subject:"Missed call on extension {{extension}}",body:"You missed a call at {{company}}.\n\n{{details}}\n\nOpen your call history.\n{{link}}"},
 voicemail:{subject:"New voicemail at {{company}}",body:"{{details}}\n\nOpen your voicemail.\n{{link}}"},
 queue:{subject:"{{event}}",body:"{{details}}\n\nOpen ZenConnect.\n{{link}}"},
 emergency:{subject:"{{company}} · {{event}}",body:"{{details}}\n\nCheck on this person now.\n{{link}}"},
 trunk:{subject:"{{company}} · {{event}}",body:"{{details}}\n\nReview the carrier status and connectivity history.\n{{link}}"},

 welcome:{subject:"Welcome to {{company}}",body:"Hello {{name}},\n\nYour ZenConnect extension is {{extension}}. Set your password using this private link within 20 minutes.\n\n{{link}}\n\nAfter signing in, open Account and choose Mobile app to connect your phone."},
 reset:{subject:"Reset your ZenConnect password",body:"Hello {{name}},\n\nUse this link within 20 minutes to set a new password for your {{company}} account.\n\n{{link}}\n\nIf you did not request a reset, ignore this email."},
 mobile:{subject:"Connect your phone to {{company}}",body:"Hello {{name}},\n\nOpen your account on a computer, choose Mobile app and generate your one-time QR code. In ZenConnect on your phone, choose Scan QR code.\n\n{{link}}\n\nYour extension is {{extension}}."},
 changed:{subject:"Your ZenConnect password was changed",body:"Hello {{name}},\n\nYour password for {{company}} has just been reset. If this was unexpected, contact your company administrator immediately."}
};
const heading=z.string().trim().min(1).max(180).regex(/^[^\r\n]+$/);
const address=z.string().trim().email().max(254);
const template=z.object({subject:heading,body:z.string().trim().min(1).max(6000)});
const config=z.object({
 enabled:z.boolean(),host:z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
 port:z.union([z.literal(465),z.literal(587),z.literal(2525)]),from:address,sender:heading,
 username:z.string().trim().max(254).regex(/^[^\r\n]*$/),
 alert_to:z.union([address,z.literal("")]).default(""),
 notifications:z.object({welcome:z.boolean(),missed_call:z.boolean(),voicemail:z.boolean(),queue:z.boolean(),trunk:z.boolean(),emergency:z.boolean().default(false)}).default(()=>({...flags})),
 templates:z.object({welcome:template,reset:template,mobile:template,changed:template,pwa:template.default(templates.pwa),
   missed_call:template.default(templates.missed_call),voicemail:template.default(templates.voicemail),queue:template.default(templates.queue),trunk:template.default(templates.trunk),emergency:template.default(templates.emergency)})
});
type Settings=z.infer<typeof config>;
type Kind=keyof typeof templates;
type P={Params:{tid:string}};
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const failure=(msg:string)=>new Problem(422,"mail_setup","Email configuration",msg);
function key(){
 const k=Buffer.from(process.env.ZC_SMTP_KEY??"","base64");
 if(k.length!==32)throw failure("Email storage is unavailable. Contact the system administrator.");
 return k;
}
export function seal(tid:string,pw:string){
 const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key(),iv);
 cipher.setAAD(Buffer.from(tid));
 const body=Buffer.concat([cipher.update(pw,"utf8"),cipher.final()]);
 return Buffer.concat([iv,cipher.getAuthTag(),body]).toString("base64");
}
export function open(tid:string,value:string){
 const b=Buffer.from(value,"base64");
 const d=createDecipheriv("aes-256-gcm",key(),b.subarray(0,12));
 d.setAAD(Buffer.from(tid));d.setAuthTag(b.subarray(12,28));
 return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString();
}
export function render(t:{subject:string;body:string},vars:Record<string,string>){
 const fill=(s:string)=>s.replace(/\{\{(\w+)\}\}/g,(_,k:string)=>Object.hasOwn(vars,k)?vars[k]!:"");
 const subject=fill(t.subject).replace(/[\r\n]/g," ").slice(0,250);
 const text=fill(t.body);
 const esc=(s:string)=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
 const content=t.body.split("{{link}}").map(s=>esc(fill(s)).replace(/\n/g,"<br>")).join(vars.link?'<a style="display:inline-block;padding:12px 22px;border-radius:10px;background:#1756cc;color:white;text-decoration:none" href="'+esc(vars.link)+'">Open ZenConnect</a>':"");
 const html='<div style="background:#f2f6fc;padding:24px;font:16px/1.6 Arial,sans-serif;color:#14283f"><div style="max-width:550px;margin:auto;background:#fff;border-radius:16px;overflow:hidden"><div style="padding:20px 28px;background:#102742;color:white;font-size:20px"><b>ZenConnect</b></div><div dir="auto" style="padding:28px">'+content+'</div></div></div>';
 return {subject,text,html};
}
export function publicAddress(ip:string){
 return ipaddr.isValid(ip)&&ipaddr.parse(ip).kind()==="ipv4"&&ipaddr.parse(ip).range()==="unicast";
}
type Attachment={filename:string;content:Buffer};
async function send(tid:string,row:any,to:string,mail:{subject:string;text:string;html?:string}|null,attachment?:Attachment){
 const s:Settings=row.settings;
 let client;
 try{
  const ips=await resolve4(s.host);
  if(!ips.length||!ips.every(publicAddress))throw failure("Use a publicly reachable SMTP hostname.");
  client=nodemailer.createTransport({
   host:ips[0],port:s.port,secure:s.port===465,requireTLS:s.port!==465,
   tls:{servername:s.host,rejectUnauthorized:true,minVersion:"TLSv1.2"},
   auth:s.username?{user:s.username,pass:open(tid,row.protected_password)}:undefined,
   disableFileAccess:true,disableUrlAccess:true,connectionTimeout:9000,greetingTimeout:9000,socketTimeout:15000,
   logger:false,debug:false
  });
  if(!mail){await client.verify();return;}
  const sent=await client.sendMail({...mail,attachments:attachment?[attachment]:undefined,from:{name:s.sender,address:s.from},to:[{name:"",address:to}]});
  if(sent.accepted.length!==1)throw failure("The mail server did not accept this recipient.");
 }catch(e){
  if(e instanceof Problem)throw e;
  const code=(e as {code?:string}).code;
  throw failure(code==="EAUTH"?"SMTP authentication failed. Check the account and app password.":code==="EENVELOPE"?"SMTP refused the sender or recipient.":code==="ENOTFOUND"?"SMTP hostname not found.":"SMTP delivery failed. Check the server, port, TLS certificate and sender permissions.");
 }finally{client?.close();}
}

type Invite=(tid:string,uid:string,kind:Kind,actor:string|null,expected?:string)=>Promise<void>;
type Job={id:string;kind:string;attempts:number;created_at:Date;payload:Record<string,string>};
const queueKinds=["lost_call","sla_breach","callback_completed","callback_failed"];
const flags={welcome:false,missed_call:false,voicemail:false,queue:false,trunk:false,emergency:false};
// An alert from services/ops (149): written there, and its alert channel is the opt-in, so no template or switch here.
const OPS_ALERT="ops_alert";
const category=(kind:string)=>queueKinds.includes(kind)?"queue":kind as keyof typeof flags;

export async function deliverNext(ctx:Ctx,tid:string,make:Invite,site:()=>string){
 const job=await ctx.db.tenant(tid,async c=>(await c.query<Job>(`UPDATE zc_mail_outbox SET status='sending',due_at=now()+interval '3 minutes',attempts=attempts+1,updated_at=now()
 WHERE tenant_id=$1 AND id=(SELECT id FROM zc_mail_outbox WHERE tenant_id=$1 AND status IN ('pending','sending') AND due_at<=now()
 ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,kind,attempts,created_at,payload`,[tid])).rows[0]);
 if(!job)return false;
 const p=job.payload;
 const kind=category(job.kind);
 const done=(status:string,reason:string|null=null)=>ctx.db.tenant(tid,c=>c.query(`UPDATE zc_mail_outbox SET status=$3,reason=$4,updated_at=now(),
   payload=CASE WHEN $3='pending' THEN payload ELSE '{}'::jsonb END,
   due_at=now()+make_interval(secs=>$5) WHERE tenant_id=$1 AND id=$2 AND status='sending'`,
   [tid,job.id,status,reason,Math.min(3600,60*2**Math.min(job.attempts-1,6))]));
 try{
  const row=await ctx.db.tenant(tid,async c=>(await c.query(`SELECT m.settings,m.protected_password,t.name AS company,t.sip_domain
    FROM zc_company_mail m JOIN tenants t ON m.tenant_id=t.id WHERE m.tenant_id=$1`,[tid])).rows[0]);
  if(!row?.settings?.enabled||(job.kind!==OPS_ALERT&&!row.settings.notifications?.[kind])||new Date(job.created_at).getTime()<Date.now()-86400000){
   await done("cancelled","Delivery off or notification expired");return true;
  }
  if(job.kind===OPS_ALERT){
   if(!p.to||!address.safeParse(p.to).success||/\.(invalid|local|test)$/i.test(p.to)){
    await done("failed","A deliverable work address is required.");return true;
   }
   await send(tid,row,p.to,{subject:(p.subject||"System alert").replace(/[\r\n]+/g," ").slice(0,250),text:p.body||p.subject||""});
  }else if(kind==="welcome"){
   await make(tid,p.user_id!,"welcome",null,p.email);
  }else{
   let to=p.to,details=p.body||"",event=p.subject||"",dest="phone?tab=calls";
   if(kind==="trunk"){
    const tr=await ctx.db.tenant(tid,async c=>(await c.query("SELECT name FROM sip_trunks WHERE id=$1 AND tenant_id=$2 AND enabled",[p.trunk_id,tid])).rows[0]);
    if(!tr){await done("cancelled","Trunk removed or disabled");return true;}
    to=row.settings.alert_to;
    event=tr.name+" · "+({up:"Operational",down:"Disconnected",degraded:"Degraded"}[p.state!]??"Unknown");
    details=event+"\n"+p.detail+"\n"+new Date(job.created_at).toISOString();
    dest="lines?tab=trunks&health="+p.trunk_id;
   }else if(kind==="emergency"){
    to=row.settings.alert_to;
    event="Emergency call to "+p.number;
    details="Extension "+p.ext+" dialled "+p.number+".\n"+new Date(job.created_at).toISOString();
    dest="wallboard";
   }else if(kind==="missed_call"){
    const ok=await ctx.db.tenant(tid,async c=>(await c.query(`SELECT 1 FROM web_users u JOIN sip_subscribers s ON s.id=u.sip_subscriber_id
      JOIN extension_settings e ON e.subscriber_id=s.id WHERE u.tenant_id=$1 AND u.id=$2 AND lower(u.email)=lower($3)
      AND NOT u.disabled AND s.username=$4 AND e.missed_call_email`,[tid,p.owner,to,p.ext])).rowCount);
    if(!ok){await done("cancelled","User or extension preference changed");return true;}
   }else dest=kind==="queue"?"wallboard":"phone?tab=voicemail";
   if(!to||!address.safeParse(to).success||/\.(invalid|local|test)$/i.test(to)){
    await done("failed","A deliverable work address is required.");return true;
   }
   let attachment:Attachment|undefined;
   if(kind==="voicemail"&&p.path){
    const rel=ownVoicemailPath(p.path,row.sip_domain,p.ext||"");
    if(!rel||!ctx.cfg.voicemailDir)throw failure("Voicemail attachment unavailable. The original was kept.");
    const root=await realpath(ctx.cfg.voicemailDir);
    const file=await realpath(resolve(root,rel));
    if(file!==resolve(root,rel)||(await stat(file)).size>20*1024*1024)throw failure("Invalid or oversized attachment. The original was kept.");
    attachment={filename:"voicemail-"+p.ext+extname(file),content:await readFile(file)};
   }
   const mail=render(row.settings.templates[kind]??templates[kind],{company:row.company,extension:p.ext||"",details,event,link:site()+"/"+dest});
   await send(tid,row,to,mail,attachment);
  }
 }catch(err){
  const reason=err instanceof Problem&&err.code==="mail_setup"?err.detail:"Mail service unavailable. Check server settings.";
  const stop=job.attempts>=8||/real work email|recently requested|Invalid or oversized|SMTP refused/.test(reason??"");
  await done(stop?"failed":"pending",reason);
  return true;
 }
 await done("accepted");
 return true;
}

function startWorker(api:FastifyInstance,ctx:Ctx,make:Invite,site:()=>string){
 if(!ctx.cfg.production)return;
 let busy=false;
 const timer=setInterval(async()=>{
  if(busy)return;
  busy=true;
  try{
   const due=await ctx.db.platform(c=>c.query<{tid:string}>("SELECT zc_due_mail_tenants() AS tid"));
   for(const {tid} of due.rows){
    try{
     for(let i=0;i<4;i++)if(!await deliverNext(ctx,tid,make,site))break;
     await ctx.db.tenant(tid,c=>c.query("DELETE FROM zc_mail_outbox WHERE tenant_id=$1 AND updated_at<now()-interval '30 days' AND status IN ('accepted','failed','cancelled')",[tid]));
    }catch{api.log.warn("Company notification worker will retry");}
   }
  }catch{api.log.warn("Notification service could not check pending deliveries");}
  finally{busy=false;}
 },5000);
 timer.unref();
 api.addHook("onClose",async()=>{clearInterval(timer)});
}

export async function mailRoutes(api:FastifyInstance,ctx:Ctx){
 api.get("/me/android-app",async(req,reply)=>{
  requireUser(req);
  const file="/app/mobile/ZenConnect.apk";
  if(!existsSync(file))throw notFound("Android app");
  return reply.header("Cache-Control","private, no-store").header("Content-Disposition",'attachment; filename="ZenConnect.apk"').type("application/vnd.android.package-archive").send(createReadStream(file));
 });
 const path="/tenants/:tid/email";
 const load=async(tid:string)=>ctx.db.tenant(tid,async c=>(await c.query("SELECT settings,protected_password FROM zc_company_mail WHERE tenant_id=$1",[tid])).rows[0]);
 const site=()=>{if(!ctx.cfg.publicUrl)throw failure("Configure the public HTTPS address.");const url=new URL(ctx.cfg.publicUrl);if(url.protocol!=="https:")throw failure("Configure the public HTTPS address.");return url.origin;};
 api.get<P>(path,async(req,reply)=>{
  const {tid}=req.params;
  await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  reply.header("Cache-Control","no-store");
  const row=await load(tid);
  const settings={host:"",port:587,from:"",sender:"ZenConnect",username:"",enabled:false,alert_to:"",...row?.settings,
      templates:{...templates,...row?.settings?.templates},notifications:{...flags,...row?.settings?.notifications}};
  return {configured:!!row,has_password:!!row?.protected_password,defaults:templates,settings,
    origin:ctx.cfg.publicUrl?new URL(ctx.cfg.publicUrl).origin:null,storage_ready:Buffer.from(process.env.ZC_SMTP_KEY??"","base64").length===32};
 });
 api.post<P>(path,async req=>{
  const {tid}=req.params;
  const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  const {password,...s}=parse(config.extend({password:z.string().max(1024).optional()}),req.body);
  if((s.notifications.trunk||s.notifications.emergency)&&!s.alert_to)throw failure("Enter an address for carrier and emergency alerts.");
  if(s.enabled)site();
  for(const [kind,t] of Object.entries(s.templates)){
   if(["mobile","welcome","reset","pwa"].includes(kind)&&!t.body.includes("{{link}}"))throw failure("The "+kind+" template requires {{link}} in its body.");
   if(["missed_call","voicemail","queue","trunk","emergency"].includes(kind)&&!t.body.includes("{{details}}"))throw failure("Keep {{details}} in the notification body.");
   if(t.subject.includes("{{details}}")||t.subject.includes("{{link}}")||/\{\{|\}\}/.test((t.subject+t.body).replace(/\{\{(name|company|extension|link|details|event)\}\}/g,"")))throw failure("Check the "+kind+" placeholders. Links belong in the body only.");
  }
  await ctx.db.tenant(tid,async c=>{
   const old=(await c.query("SELECT * FROM zc_company_mail WHERE tenant_id=$1 FOR UPDATE",[tid])).rows[0];
   const unchanged=old&&old.settings.host===s.host&&old.settings.username===s.username&&old.settings.port===s.port;
   const secret=s.username?(password?seal(tid,password):unchanged?old.protected_password:null):null;
   if(s.username&&!secret)throw failure("Enter the SMTP password for this server and account.");
   if(!s.username&&password)throw failure("Enter the SMTP username or remove the password.");
   await c.query("INSERT INTO zc_company_mail(tenant_id,settings,protected_password) VALUES ($1,$2,$3) ON CONFLICT(tenant_id) DO UPDATE SET settings=excluded.settings,protected_password=excluded.protected_password,updated_at=now()",[tid,s,secret]);
   await c.query("INSERT INTO zc_mail_policy(tenant_id,flags) VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET flags=excluded.flags",[tid,s.enabled?s.notifications:{}]);
   await audit(c,tid,principal.id,"admin.mail_configured","company_mail",{enabled:s.enabled});
  });
  return {saved:true};
 });
 const make=async(tid:string,uid:string,kind:Kind,actor:string|null,expected?:string)=>{
  const row=await load(tid);
  if(!row?.settings?.enabled)throw failure("Save and enable SMTP delivery first.");
  const reset=kind==="reset"||kind==="welcome";
  const token=tid+"."+randomBytes(32).toString("base64url");
  const link=reset?site()+"/reset-password#"+token:site()+(kind==="pwa"?"/phone?tab=details":"/account?mobile=1");
  const who=await ctx.db.tenant(tid,async c=>{
   const user=(await c.query("SELECT u.id,u.email,u.display_name,u.session_epoch,t.name AS company,s.username AS extension FROM web_users u JOIN tenants t ON t.id=u.tenant_id LEFT JOIN sip_subscribers s ON s.id=u.sip_subscriber_id WHERE u.tenant_id=$1 AND u.id=$2 AND NOT u.disabled FOR UPDATE OF u",[tid,uid])).rows[0];
   if(!user||!address.safeParse(user.email).success||/\.(invalid|local|test)$/i.test(user.email)||(expected&&expected.toLowerCase()!==user.email.toLowerCase()))throw failure("A real work email is required on the active user account.");
   if((kind==="pwa"||kind==="mobile")&&!user.extension)throw failure("Assign this user an extension first.");
   if(reset){
    const issued=await c.query("INSERT INTO zc_mail_reset(tenant_id,user_id,digest,email,epoch,expires) VALUES($1,$2,$3,$4,$5,now()+interval '20 minutes') ON CONFLICT(tenant_id,user_id) DO UPDATE SET digest=excluded.digest,email=excluded.email,epoch=excluded.epoch,issued=now(),expires=excluded.expires WHERE zc_mail_reset.issued<now()-interval '90 seconds' OR zc_mail_reset.epoch<>excluded.epoch RETURNING user_id",[tid,uid,digest(token),user.email,user.session_epoch]);
    if(!issued.rowCount)throw failure("A reset link was recently requested. Wait 90 seconds before sending another.");
   }
   return user;
  });
  try{
   await send(tid,row,who.email,render(row.settings.templates[kind],{name:who.display_name,extension:who.extension??"",company:who.company,link:kind==="changed"?"":link}));
  }catch(err){
   await ctx.db.tenant(tid,async c=>{
    if(reset)await c.query("DELETE FROM zc_mail_reset WHERE tenant_id=$1 AND digest=$2",[tid,digest(token)]);
    await audit(c,tid,actor,"mail.failed","web_user/"+uid,{kind,auto:kind==="welcome"&&!actor});
   });
   throw err;
  }
  await ctx.db.tenant(tid,c=>audit(c,tid,actor,"mail.accepted","web_user/"+uid,{kind,auto:kind==="welcome"&&!actor}));
 };
 const throttle={config:{rateLimit:{max:6,timeWindow:"1 minute"}}};
 startWorker(api,ctx,make,site);
 api.get<P>(path+"/activity",async(req,reply)=>{
  const {tid}=req.params;
  await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  reply.header("Cache-Control","private, no-store");
  const result=await ctx.db.tenant(tid,c=>c.query(`SELECT * FROM (
    SELECT kind,status,updated_at AS at,reason,attempts FROM zc_mail_outbox WHERE tenant_id=$1 AND updated_at>=now()-interval '30 days'
    UNION ALL
    SELECT coalesce(detail->>'kind',CASE WHEN action LIKE 'mail.verify%' THEN 'verify' ELSE 'test' END),
      CASE WHEN action LIKE '%failed' THEN 'failed' WHEN action='mail.verify' THEN 'verified' ELSE 'accepted' END,
      at,NULL,1 FROM audit_log WHERE tenant_id=$1 AND at>=now()-interval '30 days'
      AND action IN ('mail.test_accepted','mail.test_failed','mail.verify','mail.verify_failed','mail.accepted','mail.failed')
      AND coalesce(detail->>'auto','false')<>'true'
   ) a ORDER BY at DESC LIMIT 50`,[tid]));
  return {items:result.rows};
 });
 api.post<P>(path+"/verify",throttle,async req=>{
  const {tid}=req.params;
  const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  const row=await load(tid);
  if(!row)throw failure("Save the SMTP settings first.");
  try {await send(tid,row,"",null);}
  catch(e){await ctx.db.tenant(tid,c=>audit(c,tid,principal.id,"mail.verify_failed","company_mail",{}));throw e;}
  await ctx.db.tenant(tid,c=>audit(c,tid,principal.id,"mail.verify","company_mail",{}));
  return {verified:true};
 });
 api.post<P>(path+"/test",throttle,async req=>{
  const {tid}=req.params;
  const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  const b=parse(z.object({to:address}),req.body);
  const row=await load(tid);
  if(!row)throw failure("Save the SMTP settings first.");
  try{await send(tid,row,b.to,render({subject:"ZenConnect delivery test",body:"This test email confirms that ZenConnect reached your mail server."},{}));}catch(e){await ctx.db.tenant(tid,c=>audit(c,tid,principal.id,"mail.test_failed","company_mail",{}));throw e;}
  await ctx.db.tenant(tid,c=>audit(c,tid,principal.id,"mail.test_accepted","company_mail"));
  return {accepted:true};
 });
 api.post<P>(path+"/send",throttle,async req=>{
  const {tid}=req.params;
  const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
  const b=parse(z.object({user_id:z.uuid(),kind:z.enum(["welcome","reset","mobile","pwa"])}),req.body);
  await make(tid,b.user_id,b.kind,principal.id);
  return {accepted:true};
 });
 api.post("/auth/forgot-password",throttle,async(req,reply)=>{
  const {email}=parse(z.object({email:address}),req.body);
  reply.header("Cache-Control","no-store");
  // The same response is returned before lookup or SMTP work for every address.
  setImmediate(()=>{void (async()=>{
   const u=(await ctx.db.platform(c=>c.query("SELECT id,tenant_id,disabled FROM auth_find_user($1)",[email]))).rows[0];
   if(u?.tenant_id&&!u.disabled)await make(u.tenant_id,u.id,"reset",null,email);
  })().catch(()=>{});});
  return reply.code(202).send({accepted:true});
 });
 api.post("/auth/reset-password",throttle,async(req,reply)=>{
  reply.header("Cache-Control","no-store");
  const b=parse(z.object({token:z.string().max(96),new_password:z.string().min(1).max(256)}),req.body);
  const tid=b.token.split(".")[0];
  const invalid=()=>badRequest("This reset link has expired or was used. Request a new one.");
  if(!isUuid(tid)||!/^.{36}\.[a-zA-Z0-9_-]{43}$/.test(b.token))throw invalid();
  const hash=digest(b.token);
  const who=await ctx.db.tenant(tid,async c=>(await c.query("SELECT u.id,u.email,u.display_name,t.name AS company FROM zc_mail_reset r JOIN web_users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id JOIN tenants t ON t.id=r.tenant_id WHERE r.tenant_id=$1 AND r.digest=$2 AND r.expires>now() AND NOT u.disabled AND r.epoch=u.session_epoch AND r.email=u.email",[tid,hash])).rows[0]);
  if(!who)throw invalid();
  const rules=await rulesFor(ctx.db,who.id);
  const why=passwordProblemFor(b.new_password,rules,who);
  if(why)throw badRequest(why);
  if(await reusedPassword(ctx.db,who.id,b.new_password,rules))throw badRequest(REUSED);
  const next=await hashPassword(b.new_password);
  await ctx.db.tenant(tid,async c=>{
   await c.query("SELECT id FROM web_users WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[tid,who.id]);
   const consumed=await c.query("DELETE FROM zc_mail_reset r USING web_users u WHERE u.tenant_id=$1 AND r.tenant_id=u.tenant_id AND r.user_id=u.id AND u.id=$2 AND r.digest=$3 AND r.expires>now() AND NOT u.disabled AND r.epoch=u.session_epoch AND u.email=r.email RETURNING r.user_id",[tid,who.id,hash]);
   if(!consumed.rowCount)throw invalid();
   await c.query("SELECT auth_set_own_password($1,$2)",[who.id,next]);
   await c.query("UPDATE mobile_devices SET session_hash=NULL,signed_out_at=now() WHERE tenant_id=$1 AND user_id=$2 AND signed_out_at IS NULL",[tid,who.id]);
   await audit(c,tid,null,"auth.email_password_reset","web_user/"+who.id);
  });
  void make(tid,who.id,"changed",null,who.email).catch(()=>{});
  return {changed:true};
 });
}
