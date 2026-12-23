import { td } from "@/i18n";
import { word } from "@/lib/words";
import { displayZone } from "@/lib/zone";
import {useState} from "react";
import {useQuery,useQueryClient} from "@tanstack/react-query";
import {Mail,Send,ShieldCheck,Eye,Save,Settings2,ArrowLeft} from "lucide-react";
import {Link} from "react-router-dom";
import {toast} from "sonner";
import {api,post,errorText} from "@/lib/api";
import {useTenantId,tenantPath} from "@/lib/session";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input,Field} from "@/components/ui/input";
import {PageHeader} from "@/components/ui/misc";

const labels={welcome:"Welcome",reset:"Password reset",mobile:"Mobile setup",changed:"Password changed",pwa:"Web phone setup",missed_call:"Missed calls",voicemail:"Voicemail",queue:"Queue alerts",trunk:"SIP trunks",emergency:"Emergency calls"};
type Kind=keyof typeof labels;
type Template={subject:string;body:string};
type Templates=Record<Kind,Template>;
const topics = {
 welcome:["New user invitations","Send a 20-minute password setup link when an active company account is created, including imports."],
 missed_call:["Missed calls","Notify the extension owner when missed-call email is on in their user settings."],
 voicemail:["Voicemail","Respect each mailbox’s notification and audio attachment preferences. Queue mailboxes also need queue alerts."],
 queue:["Queue alerts","Use the recipients set on each queue for lost calls, service level breaches and callback results."],
 trunk:["SIP trunk alerts","Notify the address below when a monitored carrier disconnects, degrades or recovers."],
 emergency:["Emergency calls","Notify the address below as soon as someone dials an emergency number."]
} as const;
type Topic=keyof typeof topics;
const manual=["welcome","reset","mobile","pwa"] as const;
const tabs=["SMTP server","Provisioning","Notifications","Templates","Delivery history"] as const;
const eventNames:Record<string,string>={...labels,verify:"Connection check",test:"Test message",lost_call:"Lost queue call",sla_breach:"Queue wait exceeded",callback_completed:"Callback completed",callback_failed:"Callback failed",ops_alert:"System alerts"};

function DeliveryLog({path}:{path:string}){
 const q=useQuery({queryKey:["mail-history",path],queryFn:()=>api<{items:{at:string;kind:string;status:string;reason:string|null;attempts:number}[]}>(path+"/activity"),refetchInterval:15000});
 return <Card className="p-5"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">Recent deliveries</h2><Button variant="secondary" size="sm" onClick={()=>void q.refetch()}>Refresh</Button></div>
 <p className="mb-4 mt-1 text-xs text-muted-fg">Latest 50 events within 30 days. Accepted means the outgoing server accepted the message. Inbox delivery is not confirmed.</p>
 {q.isError?<div role="alert">{errorText(q.error)}</div>:q.isLoading?"Loading…":!q.data?.items.length?<div className="rounded-xl bg-subtle p-8 text-center text-sm text-muted-fg">No delivery attempts yet. Start with a connection check.</div>:
 q.data.items.map((m,i)=><div className="flex flex-wrap items-center gap-3 border-t border-border py-3 text-sm" key={i}>
   <span className="min-w-40 flex-1"><b>{eventNames[m.kind]??m.kind}</b><small className="block text-muted-fg">{new Date(m.at).toLocaleString(undefined, { timeZone: displayZone() })}</small></span>
   {m.reason&&<span className="max-w-sm text-xs">{m.reason}</span>}<span className="text-xs text-muted-fg">{m.attempts>1?m.attempts+" attempts":""}</span>
   <strong className={"capitalize "+(m.status==="failed"?"text-danger":m.status==="accepted"||m.status==="verified"?"text-success":"text-muted-fg")}>{word(m.status)}</strong>
 </div>)}</Card>
}

function Provision({tid,enabled}:{tid:string;enabled:boolean}){
 type Employee={id:string;email:string;display_name:string;extension:string|null;disabled:boolean};
 const q=useQuery({queryKey:["provision-mail",tid],queryFn:()=>api<{items:Employee[]}>("/tenants/"+tid+"/users")});
 const [id,pick]=useState("");
 const [filter,search]=useState("");
 const [kind,choose]=useState<typeof manual[number]>("welcome");
 const [busy,work]=useState(false);
 const users=(q.data?.items??[]).filter(x=>!x.disabled&&[x.display_name,x.email,x.extension].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
 const user=users.find(x=>x.id===id);
 const device=kind==="pwa"||kind==="mobile";
 const invalid=!!user&&/\.(invalid|local|test)$/i.test(user.email);
 async function deliver(){
  if(!user||!window.confirm("Send "+labels[kind]+" to "+user.email+"?"+(device?"":" This creates a private password setup link.")))return;
  work(true);
  try{await post("/tenants/"+tid+"/email/send",{user_id:id,kind});toast.success("Message accepted by the mail server.");}
  catch(e){toast.error(errorText(e));} finally{work(false)}
 }
 return <div className="grid items-start gap-5 lg:grid-cols-2"><Card className="space-y-4 p-5">
 <h2 className="font-semibold">Send setup instructions</h2>
 <Field label="Find an employee" htmlFor="mail-filter"><Input id="mail-filter" placeholder="Name, email or extension" value={filter} onChange={e=>{pick("");search(e.target.value)}}/></Field>
 <Field label="Recipient" htmlFor="mail-recipient"><select className="zc-select w-full" id="mail-recipient" value={id} onChange={e=>pick(e.target.value)}>
 <option value="">{q.isError?"Unable to load users":q.isLoading?"Loading users…":users.length?"Select a user":"No matching users"}</option>
 {users.map(u=><option key={u.id} value={u.id}>{u.display_name} · {u.extension||"No extension"}</option>)}</select></Field>
 {user&&<div className="break-all text-sm">{user.email}</div>}
 <Field label="Message" htmlFor="mail-kind"><select className="zc-select w-full" id="mail-kind" value={kind} onChange={e=>choose(e.target.value as typeof kind)}>{manual.map(k=><option key={k} value={k}>{labels[k]}</option>)}</select></Field>
 <p className="text-sm text-muted-fg">{device?"The user signs in to generate a private, one-time provisioning code. No password or QR secret is emailed.":"The private setup link expires after 20 minutes and works once."}</p>
 <Button onClick={deliver} disabled={!enabled||busy||!user||invalid||device&&!user.extension}><Send size={16}/>Send email</Button>
 {(!enabled||invalid||device&&user&&!user.extension)&&<p className="text-xs text-warning">{!enabled?"Save and enable SMTP delivery first.":invalid?"Set a real work address for this user.":"Assign an extension first."}</p>}
 </Card><Card className="space-y-3 p-5 text-sm"><h2 className="font-semibold">Provisioning options</h2>
 <p><b>Welcome</b> includes the assigned extension and a secure link to set the initial password.</p>
 <p><b>Mobile app</b> opens Account to create a QR code for the native app.</p>
 <p><b>Web phone</b> opens Devices &amp; QR for the installable web app.</p>
 <p><b>Password reset</b> lets the account owner recover access. Password changes are confirmed by email.</p>
 <Link className="block text-primary" to={tenantPath(tid,"users")}>Manage users and extensions →</Link></Card></div>
}

type Settings={notifications:Record<Topic,boolean>;alert_to:string;host:string;port:number;sender:string;from:string;username:string;enabled:boolean;templates:Templates};
type Config={origin:string|null;storage_ready:boolean;settings:Settings;defaults:Templates;has_password:boolean;configured:boolean};
export function EmailPage(){
 const tid=useTenantId()!;
 const path="/tenants/"+tid+"/email";
 const result=useQuery({queryKey:["company-email",tid],queryFn:()=>api<Config>(path),retry:false,refetchOnWindowFocus:false});
 return <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-7">
 <PageHeader title="SMTP & email" description="Manage outgoing mail, user provisioning and automatic alerts for this company."/>
 {result.isError?<Card className="p-6">{errorText(result.error)}</Card>:result.data?<EmailForm key={tid} path={path} initial={result.data}/>:<p>Loading settings…</p>}
 </div>
}
function EmailForm({path,initial}:{path:string;initial:Config}){
 const tid=useTenantId()!;
 const qc=useQueryClient();
 const [section,setSection]=useState<typeof tabs[number]>("SMTP server");
 const [verified,verify]=useState(false);
 const [saved,setSaved]=useState(initial);
 const [s,set]=useState(saved.settings);
 const [password,setPassword]=useState("");
 const [kind,choose]=useState<Kind>("welcome");
 const [to,recipient]=useState("");
 const [busy,work]=useState(false);
 const [error,fail]=useState("");
 const changed=!!password||JSON.stringify(s)!==JSON.stringify(saved.settings);
 const template=s.templates[kind];
 const notice=["queue","trunk","missed_call","voicemail","emergency"].includes(kind);
 const edit=(ch:Partial<Template>)=>set({...s,templates:{...s.templates,[kind]:{...template,...ch}}});
 const preview=(str:string)=>str.replace(/\{\{(name|company|extension|link|event|details)\}\}/g,(_,k:string)=>({name:"Sara",company:"Example Company",extension:"1001",link:"[Open ZenConnect]",event:"Service alert",details:"Example event details"}[k]||""));
 async function check(){
   work(true);fail("");verify(false);
   try{await post(path+"/verify",{});verify(true);toast.success("Connection verified. No message was sent.");}
   catch(e){fail(errorText(e));}finally{work(false);}
 }
 async function run(test=false){
 if(!test&&s.enabled&&!saved.settings.enabled&&!window.confirm("Enable outgoing email for this company? Selected automatic notifications can send real messages."))return;
 if(test&&!window.confirm("Send a real test email to "+to+" using the saved server?"))return;
 work(true);fail("");
 try{
 if(test){await post(path+"/test",{to:to.trim()});toast.success("Your SMTP server accepted the test email. Check the recipient inbox.");}
 else{await post(path,{...s,password});setPassword("");const next=await api<Config>(path);verify(false);setSaved(next);set(next.settings);qc.setQueryData(["company-email",tid],next);void qc.invalidateQueries({queryKey:["mail-overview",tid]});toast.success("Email settings saved");}
 }catch(e){fail(errorText(e));toast.error(errorText(e));}finally{work(false);}
 }
 return <div className="space-y-4" data-testid="company-email">
 <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface p-4">
 <div className="flex items-center gap-3"><ShieldCheck className="h-6 w-6 text-primary"/><div><strong>{saved.settings.enabled?"Delivery enabled":"Delivery off"}</strong><p className="text-xs text-muted-fg">{changed?"Unsaved changes":saved.configured?"Saved configuration":"Save a server before sending a test"}</p></div></div>
 <Button onClick={()=>run()} disabled={busy||!changed||!s.host.trim()||!s.from.trim()||!s.sender.trim()}><Save className="h-4 w-4"/>Save changes</Button></div>
 {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
 <div className="flex flex-wrap gap-1 rounded-xl border border-border bg-card p-1">{tabs.map(tab=><Button key={tab} variant={tab===section?"primary":"ghost"} aria-pressed={tab===section} size="sm" onClick={()=>setSection(tab)}>{td(tab)}</Button>)}</div>
 {section==="Notifications"&&<Card className="p-5">
  <h2 className="font-semibold">Automatic notifications</h2>
  <p className="mb-4 text-sm text-muted-fg">Select which events may send email. Delivery also requires the main SMTP switch.</p>
  {(Object.keys(topics) as Topic[]).map(k=><label key={k} className="flex cursor-pointer items-center gap-4 border-t border-border py-4">
    <span className="flex-1"><b className="block text-sm">{topics[k][0]}</b><small className="text-muted-fg">{topics[k][1]}</small></span>
    <input type="checkbox" role="switch" aria-label={topics[k][0]} className="size-5 accent-blue-600" checked={s.notifications[k]} onChange={e=>set({...s,notifications:{...s.notifications,[k]:e.target.checked}})}/></label>)}
  <Field label="Carrier and emergency alert recipient" htmlFor="alert-to"><Input id="alert-to" value={s.alert_to} type="email" placeholder="operations@example.com" onChange={e=>set({...s,alert_to:e.target.value})}/></Field>
  <div className="mt-5 flex flex-wrap gap-4 text-sm text-primary"><Link to={tenantPath(tid,"users")}>User preferences →</Link><Link to={tenantPath(tid,"queues")}>Queue recipients →</Link><Link to={tenantPath(tid,"lines?tab=trunks")}>Trunk monitoring →</Link></div>
 </Card>}
 {section==="Provisioning"&&<Provision tid={tid} enabled={saved.settings.enabled&&!changed}/>}
 {section==="Delivery history"&&<DeliveryLog path={path}/>}
 {section==="SMTP server"&&<div className="grid min-w-0 items-start gap-5 lg:grid-cols-2">

 <Card className="min-w-0 space-y-4 p-5"><h2 className="flex items-center gap-2 font-semibold"><Settings2 className="h-5 w-5 text-primary"/>SMTP server</h2>
 <Field label="Server hostname" htmlFor="smtp-host"><Input id="smtp-host" value={s.host} placeholder="smtp.example.com" onChange={e=>set({...s,host:e.target.value})}/></Field>
 <Field label="Encryption and port" htmlFor="smtp-port"><select id="smtp-port" className="zc-select w-full" value={s.port} onChange={e=>set({...s,port:Number(e.target.value)})}><option value="587">STARTTLS · 587</option><option value="465">TLS · 465</option><option value="2525">STARTTLS · 2525</option></select></Field>
 <Field label="Sender name" htmlFor="sender"><Input id="sender" value={s.sender} onChange={e=>set({...s,sender:e.target.value})}/></Field>
 <Field label="From address" htmlFor="sender-from"><Input id="sender-from" type="email" placeholder="phone@example.com" value={s.from} onChange={e=>set({...s,from:e.target.value})}/></Field>
 <Field label="SMTP username" htmlFor="smtp-user"><Input id="smtp-user" value={s.username} autoComplete="off" onChange={e=>set({...s,username:e.target.value})}/></Field>
 <Field label="Password or app password" htmlFor="smtp-secret"><Input id="smtp-secret" autoComplete="new-password" type="password" value={password} placeholder={saved.has_password?"Saved · leave blank to keep":"Leave both blank for a relay"} onChange={e=>setPassword(e.target.value)}/></Field>
 <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={s.enabled} onChange={e=>set({...s,enabled:e.target.checked})}/>Enable email delivery for this company</label>
 <p className="text-xs text-muted-fg">Public SMTP hosts only. Save with delivery off to test first. Changing host, account or port requires re-entering the password.</p>
 </Card><div className="min-w-0 space-y-4">
 <Card className="space-y-3 p-5 text-sm">
 <h2 className="font-semibold">Connection check</h2>
 <p className="text-muted-fg">Save the server with delivery off. Verify the encrypted connection and sign-in before sending your first test.</p>
 <Button variant="secondary" onClick={check} disabled={busy||changed||!saved.configured}><ShieldCheck size={16}/>Verify connection</Button>
 {verified&&!changed&&<p role="status" className="text-success">Connection verified</p>}
 <div className="border-t border-border pt-3 font-medium">Test delivery</div>
 <Input aria-label="Test recipient" type="email" placeholder="Recipient address" value={to} onChange={e=>recipient(e.target.value)}/>
 <Button variant="secondary" disabled={busy||!saved.configured||changed||!to.trim()} onClick={()=>run(true)}><Send className="h-4 w-4"/>Send test email</Button></Card>
 <Card className="space-y-3 p-5 text-sm"><h2 className="font-semibold">Account and provisioning links</h2>
 <p className="break-all rounded-lg bg-subtle p-3 font-mono text-xs">{saved.origin||"HTTPS address unavailable"}</p>
 <p className="text-muted-fg">Recipients need network access to this address. Password links expire after 20 minutes. QR codes are generated after sign-in.</p>
 <div className={saved.storage_ready?"text-success":"text-danger"}>{saved.storage_ready?"Encrypted password storage ready":"Password storage unavailable"}</div>
 </Card></div></div>}
 {section==="Templates"&&
 <Card className="min-w-0 space-y-4 p-5">
 <h2 className="flex items-center gap-2 font-semibold"><Mail className="h-5 w-5 text-primary"/>Email templates</h2>
 <div className="flex flex-wrap gap-2">{(Object.keys(labels) as Kind[]).map(k=><Button key={k} size="sm" variant={kind===k?"primary":"secondary"} onClick={()=>choose(k)}>{labels[k]}</Button>)}</div>
 <Field label="Subject" htmlFor="mail-subject"><Input id="mail-subject" dir="auto" value={template.subject} maxLength={180} onChange={e=>edit({subject:e.target.value})}/></Field>
 <Field label="Message" htmlFor="mail-body"><textarea id="mail-body" dir="auto" rows={10} className="w-full rounded-xl border border-border bg-transparent p-3 text-sm leading-6" value={template.body} maxLength={6000} onChange={e=>edit({body:e.target.value})}/></Field>
 <div className="flex flex-wrap gap-2">{[...(notice?["event","details"]:["name"]),"company",...(["trunk","queue"].includes(kind)?[]:["extension"]),...(kind==="changed"?[]:["link"])].map(v=><button className="rounded-lg bg-subtle px-2 py-1 font-mono text-xs text-primary" key={v} onClick={()=>edit({body:template.body+" {{"+v+"}}"})}>{"{{"+v+"}}"}</button>)}</div>
 <p className="text-xs text-muted-fg">{notice?"Keep {{details}} in the body to include the event information.":kind==="changed"?"Sent after a successful email password reset.":"Keep {{link}} in the body for secure account access."}</p>
 <div className="flex items-center justify-between"><strong className="flex items-center gap-2 text-sm"><Eye className="h-4 w-4"/>Preview</strong><Button variant="ghost" size="sm" onClick={()=>edit(initial.defaults[kind])}>Restore default</Button></div>
 <div className="overflow-hidden rounded-xl border border-border"><div className="bg-slate-900 p-4 font-semibold text-white">ZenConnect</div><div className="space-y-3 break-words p-4 text-sm"><b dir="auto">{preview(template.subject)}</b><p dir="auto" className="whitespace-pre-wrap">{preview(template.body)}</p></div></div>
 </Card>}</div>
}
export function MailUser({tid,uid,email,disabled}:{tid:string;uid:string;email:string;disabled:boolean}){
 const [expanded,show]=useState(false);const [busy,setBusy]=useState(false);
 async function send(kind:Kind){
 if(!window.confirm("Send “"+labels[kind]+"” to "+email+"?"+(kind==="mobile"||kind==="pwa"?"":" This creates a one-time password link.")))return;
 setBusy(true);try{await post("/tenants/"+tid+"/email/send",{kind,user_id:uid});toast.success("The SMTP server accepted the message.");show(false);}catch(e){toast.error(errorText(e));}finally{setBusy(false);}
 }
 return <><Button variant="secondary" disabled={disabled} onClick={()=>show(!expanded)}><Mail className="h-4 w-4"/>Send email</Button>
 {expanded&&<Card className="flex w-full flex-wrap items-center gap-3 p-4"><span className="break-all text-sm">{email}</span>{manual.map(k=><Button key={k} disabled={busy||disabled} size="sm" variant="secondary" onClick={()=>send(k)}>{labels[k]}</Button>)}<Link className="text-sm text-primary" to={tenantPath(tid,"email")}>SMTP settings</Link></Card>}</>
}
export function Recovery({reset=false}:{reset?:boolean}){
 const [token]=useState(()=>location.hash.slice(1));
 const [email,setEmail]=useState("");const [password,pw]=useState("");const [confirm,again]=useState("");
 const [done,finish]=useState(false);const [busy,work]=useState(false);const [err,fail]=useState("");
 async function submit(){
 if(reset&&(!token||password!==confirm)){fail(!token?"Request a fresh reset link.":"The passwords do not match.");return;}
 work(true);fail("");
 try{if(reset){await post("/auth/reset-password",{token,new_password:password});pw("");again("");history.replaceState(null,"","/reset-password");}
 else await post("/auth/forgot-password",{email:email.trim()});
 finish(true);
 }catch(e){fail(errorText(e));}finally{work(false);}
 }
 return <main className="grid min-h-screen place-items-center bg-subtle px-5">
 <Card className="w-full max-w-md space-y-5 p-7"><div className="flex items-center gap-2 font-semibold text-primary"><ShieldCheck/>ZenConnect</div>
 <h1 className="text-2xl font-semibold">{reset?"Set a new password":"Forgot password?"}</h1>
 {done?<p role="status">{reset?"Password updated. Sign in with your new password.":"If your account is eligible and email delivery is enabled, check your inbox for a link valid for 20 minutes."}</p>:
 <form className="space-y-4" onSubmit={e=>{e.preventDefault();void submit()}}>
 {reset?<><Field htmlFor="new-password" label="New password"><Input id="new-password" required type="password" maxLength={256} value={password} autoComplete="new-password" onChange={e=>pw(e.target.value)}/></Field><Field htmlFor="repeat" label="Confirm password"><Input id="repeat" required type="password" maxLength={256} value={confirm} autoComplete="new-password" onChange={e=>again(e.target.value)}/></Field></>:
 <Field htmlFor="recovery-email" label="Work email"><Input id="recovery-email" required type="email" autoComplete="email" value={email} onChange={e=>setEmail(e.target.value)}/></Field>}
 {err&&<p role="alert" className="text-sm text-danger">{err}</p>}
 <Button className="w-full" type="submit" loading={busy}>{reset?"Change password":"Request reset link"}</Button>
 </form>}
 <a className="flex items-center gap-2 text-sm text-primary" href="/login"><ArrowLeft className="h-4 w-4"/>Back to sign in</a></Card></main>
}