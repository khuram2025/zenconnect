import {afterAll,beforeAll,expect,it,describe,vi} from "vitest";
import {randomBytes,randomUUID} from "node:crypto";
import {createServer} from "node:tls";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import nodemailer from "nodemailer";
import {ADMIN_URL,bootstrapAdmin,client,freshDatabase,makeApp} from "./helpers.js";
import {deliverNext,render,publicAddress} from "../src/routes/company-mail.js";
import type {Ctx} from "../src/app.js";
vi.mock("node:dns/promises",async importOriginal=>({...await importOriginal<typeof import("node:dns/promises")>(),resolve4:async(host:string)=>host==="smtp.example.org"?["93.184.216.34"]:["127.0.0.1"]}));

it("escapes notification content and keeps private SMTP destinations blocked",()=>{
 expect(publicAddress("127.0.0.1")).toBe(false);
 expect(publicAddress("10.60.68.68")).toBe(false);
 expect(render({subject:"{{event}}",body:"{{details}}"},{event:"one\ntwo",details:"<b>"}).html).toContain("&lt;b&gt;");
});

it("delivers alerts from ops as plain text while delivery is on, with no notification switch (149)",async()=>{
 const sent:any[]=[];
 const spy=vi.spyOn(nodemailer,"createTransport").mockImplementation((()=>({close:()=>{},sendMail:async(m:any)=>{sent.push(m);return {accepted:["noc@example.org"]};}})) as any);
 const run=async(settings:object,payload:object,created=new Date())=>{
  let result:unknown[]=[];
  const query=async(sql:string,args:unknown[])=>{
   if(sql.includes("RETURNING id,kind"))return {rows:[{id:"1",kind:"ops_alert",attempts:1,created_at:created,payload}]};
   if(sql.includes("FROM zc_company_mail"))return {rows:[{settings:{host:"smtp.example.org",port:465,from:"pbx@example.org",sender:"PBX",username:"",notifications:{},...settings},company:"Company"}]};
   result=args.slice(2,4);return {rows:[]};
  };
  const ctx={db:{tenant:async(_t:string,f:(c:unknown)=>unknown)=>f({query})}} as unknown as Ctx;
  await deliverNext(ctx,"t",async()=>{},()=>"https://company.example.org");
  return result;
 };
 try{
  const mail={to:"noc@example.org",subject:"[ZenConnect CRITICAL]\nFIRING Disk full",body:"Disk <90%> full\n\nRule: disk_full"};
  expect(await run({enabled:true},mail)).toEqual(["accepted",null]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({subject:"[ZenConnect CRITICAL] FIRING Disk full",text:mail.body,to:[{address:"noc@example.org"}]});
  expect(sent[0].html).toBeUndefined();
  expect((await run({enabled:false},mail))[0]).toBe("cancelled");
  expect((await run({enabled:true},mail,new Date(Date.now()-2*86400000)))[0]).toBe("cancelled");
  expect((await run({enabled:true},{...mail,to:"noc@pbx.local"}))[0]).toBe("failed");
  expect(sent).toHaveLength(1);
 }finally{spy.mockRestore();}
});

const suite=ADMIN_URL?describe:describe.skip;
suite("company delivery",()=>{
 let db:Awaited<ReturnType<typeof freshDatabase>>, h:Awaited<ReturnType<typeof makeApp>>, admin:ReturnType<typeof client>;
 let tid:string,path:string,user:string,other:string;
 const inbox:string[]=[];
 let server:ReturnType<typeof createServer>|undefined;
 const certs=process.env.TEST_MAIL_TLS;
 const old=process.env.ZC_SMTP_KEY;
 const password=randomBytes(22).toString("hex");
 const to="inbox@example.org";
 const site=()=>"https://company.example.org";
 const next=()=>deliverNext(h as unknown as Ctx,tid,async(t,u,k)=>{
   const response=await admin.post(path+"/send",{user_id:u,kind:k});
   if(t!==tid||!response.body.accepted)throw Error("invite failed");
 },site);
 beforeAll(async()=>{
  process.env.ZC_SMTP_KEY=randomBytes(32).toString("base64");
  const create=nodemailer.createTransport.bind(nodemailer);
  if(certs){
   server=createServer({cert:readFileSync(resolve(certs,"cert.pem")),key:readFileSync(resolve(certs,"key.pem"))},s=>{
    let pending="",data=false,body="";
    s.write("220 Mail test\r\n");
    s.on("data",buf=>{
     pending+=buf.toString();
     while(pending.includes("\r\n")){
      const i=pending.indexOf("\r\n"),line=pending.slice(0,i);pending=pending.slice(i+2);
      if(data){if(line==="."){inbox.push(body);s.write("250 Accepted\r\n");data=false;}else body+=line+"\n";continue;}
      if(line.startsWith("EHLO"))s.write("250-Test\r\n250 AUTH PLAIN\r\n");
      else if(line.startsWith("AUTH "))s.write("235 Accepted\r\n");
      else if(line==="DATA"){data=true;s.write("354 Continue\r\n");}
      else if(line==="QUIT")s.end("221 Bye\r\n");
      else s.write("250 OK\r\n");
     }
    });
   });
   await new Promise<void>(ok=>server!.listen(0,"127.0.0.1",ok));
  }
  vi.spyOn(nodemailer,"createTransport").mockImplementation(((opts:any)=>{
   if(opts.host!=="93.184.216.34" || !opts.secure || opts.auth.pass!==password)throw Error("unexpected transport");
   if(server && certs)return create({...opts,host:"127.0.0.1",port:(server.address() as any).port,tls:{...opts.tls,ca:readFileSync(resolve(certs,"cert.pem"))}});
   return {verify:async()=>true,close:()=>{},sendMail:async(m:any)=>{inbox.push(m.text);return {accepted:[to]}}};
  }) as any);
  db=await freshDatabase();h=await makeApp(db);h.cfg.publicUrl=site();
  const creds=await bootstrapAdmin(h.db);
  admin=client(h.app);await admin.login(creds.email,creds.password);
  tid=(await admin.post("/platform/tenants",{name:"Company",slug:"company",sip_domain:"company.test"})).body.id;
  other=(await admin.post("/platform/tenants",{name:"Other",slug:"other",sip_domain:"other.test"})).body.id;
  path="/tenants/"+tid+"/email";
 });
 afterAll(async()=>{
  await h?.close();await db?.drop();server?.close();vi.restoreAllMocks();
  if(old)process.env.ZC_SMTP_KEY=old;else delete process.env.ZC_SMTP_KEY;
 });
 it("stores only protected credentials, verifies without mail, tests while off and isolates companies",async()=>{
  const empty=(await admin.get(path)).body;
  expect(empty.configured).toBe(false);
  const settings={...empty.settings,host:"smtp.example.org",port:465,from:to,username:to,password};
  expect((await admin.post(path,settings)).status).toBe(200);
  expect((await admin.post(path+"/verify")).status).toBe(200);
  expect(inbox.length).toBe(0);
  expect((await admin.post(path+"/test",{to})).status).toBe(200);
  expect(inbox.length).toBe(1);
  const cfg=(await admin.get(path)).body;
  expect(JSON.stringify(cfg).includes(password)).toBe(false);
  expect(cfg.has_password).toBe(true);
  expect((await admin.post(path,{...cfg.settings,host:"other.example.org"})).status).toBe(422);
  expect((await admin.get("/tenants/"+other+"/email")).body.configured).toBe(false);
  expect((await admin.post(path,{...cfg.settings,enabled:true,notifications:{...cfg.settings.notifications,trunk:true}})).status).toBe(422);
  expect((await admin.post(path,{...cfg.settings,enabled:true,alert_to:to,notifications:{trunk:true,queue:true,missed_call:true,voicemail:true,welcome:true}})).status).toBe(200);
 });
 it("routes new user invitations and setup messages, blocks non-admin access",async()=>{
  const ext=(await admin.post("/tenants/"+tid+"/extensions",{extension:"1034",display_name:"Recipient"})).body.id;
  const login=randomBytes(18).toString("hex")+"A!5";
  const result=await admin.post("/tenants/"+tid+"/users",{email:to,display_name:"Recipient",sip_subscriber_id:ext,roles:["agent"],password:login});
  expect(result.status).toBe(201);
  user=result.body.id;
  expect(await next()).toBe(true);
  expect(inbox.length).toBe(2);
  const one=client(h.app);await one.login(to,login);
  expect((await one.get(path)).status).toBe(403);
  expect((await one.get(path+"/activity")).status).toBe(403);
  for(const kind of ["mobile","pwa"])expect((await admin.post(path+"/send",{kind,user_id:user})).status).toBe(200);
  expect(inbox.length).toBe(4);
  expect((await admin.post(path+"/send",{kind:"reset",user_id:user})).status).toBe(422);
  await db.admin.query("UPDATE zc_mail_reset SET issued=now()-interval '2 minutes' WHERE tenant_id=$1",[tid]);
  expect((await admin.post(path+"/send",{kind:"reset",user_id:user})).status).toBe(200);
  expect(inbox.length).toBe(5);
 });
 it("accepts PBX jobs with the service role, deduplicates, redacts history and preserves failed attachments",async()=>{
  const trunk=(await admin.post("/tenants/"+tid+"/trunks",{name:"Carrier",host:"sip.example.org",username:"user",enabled:false,caller_id_mode:"extension"})).body.id;
  await db.admin.query("UPDATE sip_trunks SET enabled=true WHERE id=$1",[trunk]);
  await db.admin.query("SET ROLE zen_pbx_provisioner");
  try{
   const policy=await db.admin.query("SELECT flags FROM zc_mail_policy WHERE tenant_id=$1",[tid]);
   expect(policy.rows[0].flags.trunk).toBe(true);
   const key=randomUUID();
   for(let i=0;i<2;i++){
    await db.admin.query("INSERT INTO zc_mail_outbox(tenant_id,id,kind,payload) VALUES($1,$2,'sla_breach',$3) ON CONFLICT(tenant_id,id) DO NOTHING",[tid,key,{to,subject:"Queue wait",body:"Wait 20s"}]);
    await db.admin.query("INSERT INTO trunk_events(tenant_id,trunk_id,kind,severity,detail,data) VALUES($1,$2,'down','warning','Disconnected',$3)",[tid,trunk,{monitor:true,state:"down"}]);
   }
   expect((await db.admin.query("SELECT status FROM zc_mail_outbox WHERE id=$1 AND tenant_id=$2",[key,tid])).rows[0].status).toBe("pending");
  }finally{await db.admin.query("RESET ROLE");}
  expect(await next()).toBe(true);expect(await next()).toBe(true);expect(await next()).toBe(false);
  expect(inbox.length).toBe(7);
  await db.admin.query("INSERT INTO zc_mail_outbox(tenant_id,kind,payload) VALUES($1,'emergency',$2)",[tid,{ext:"1034",number:"997"}]);
  await next();expect(inbox.length).toBe(7);
  const on=(await admin.get(path)).body.settings;
  expect(on.notifications.emergency).toBe(false);
  expect((await admin.post(path,{...on,alert_to:"",notifications:{...on.notifications,trunk:false,emergency:true}})).status).toBe(422);
  expect((await admin.post(path,{...on,notifications:{...on.notifications,emergency:true}})).status).toBe(200);
  await db.admin.query("INSERT INTO zc_mail_outbox(tenant_id,kind,payload) VALUES($1,'emergency',$2)",[tid,{ext:"1034",number:"997"}]);
  await next();expect(inbox.length).toBe(8);expect(inbox.at(-1)).toContain("Extension 1034 dialled 997");
  await db.admin.query("INSERT INTO zc_mail_outbox(tenant_id,kind,payload) VALUES($1,'ops_alert',$2)",[tid,{to,subject:"Disk full",body:"Rule: disk_full"}]);
  await next();expect(inbox.length).toBe(9);expect(inbox.at(-1)).toContain("Rule: disk_full");
  await db.admin.query("INSERT INTO zc_mail_outbox(tenant_id,kind,payload) VALUES($1,'voicemail',$2)",[tid,{to,path:"profile/other.test/1034/msg_1.wav",ext:"1034"}]);
  await next();expect(inbox.length).toBe(9);
  const history=await admin.get(path+"/activity");
  expect(history.status).toBe(200);expect(history.body.items.some((x:any)=>x.kind==="trunk"&&x.status==="accepted")).toBe(true);
  expect(JSON.stringify(history.body).includes(to)).toBe(false);
  expect((await admin.get("/tenants/"+other+"/email/activity")).body.items.length).toBe(0);
 });
});