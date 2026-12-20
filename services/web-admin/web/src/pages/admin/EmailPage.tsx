import {useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {Mail,Send,ShieldCheck,Eye,Save,Settings2,ArrowLeft} from "lucide-react";
import {Link} from "react-router-dom";
import {toast} from "sonner";
import {api,post,errorText} from "@/lib/api";
import {useTenantId,tenantPath} from "@/lib/session";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Input,Field} from "@/components/ui/input";
import {PageHeader} from "@/components/ui/misc";

const labels={welcome:"Welcome",reset:"Password reset",mobile:"Mobile setup",changed:"Password changed"};
type Kind=keyof typeof labels;
type Template={subject:string;body:string};
type Templates=Record<Kind,Template>;
type Settings={host:string;port:number;sender:string;from:string;username:string;enabled:boolean;templates:Templates};
type Config={settings:Settings;defaults:Templates;has_password:boolean;configured:boolean};
export function EmailPage(){
 const tid=useTenantId()!;
 const path="/tenants/"+tid+"/email";
 const result=useQuery({queryKey:["company-email",tid],queryFn:()=>api<Config>(path),retry:false,refetchOnWindowFocus:false});
 return <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-7">
 <PageHeader title="Email delivery" description="Configure your company’s SMTP server and account emails."/>
 {result.isError?<Card className="p-6">{errorText(result.error)}</Card>:result.data?<EmailForm key={tid} path={path} initial={result.data}/>:<p>Loading settings…</p>}
 </div>
}
function EmailForm({path,initial}:{path:string;initial:Config}){
 const [saved,setSaved]=useState(initial);
 const [s,set]=useState(saved.settings);
 const [password,setPassword]=useState("");
 const [kind,choose]=useState<Kind>("welcome");
 const [to,recipient]=useState("");
 const [busy,work]=useState(false);
 const [error,fail]=useState("");
 const changed=!!password||JSON.stringify(s)!==JSON.stringify(saved.settings);
 const template=s.templates[kind];
 const edit=(ch:Partial<Template>)=>set({...s,templates:{...s.templates,[kind]:{...template,...ch}}});
 const preview=(str:string)=>str.replace(/\{\{(name|company|extension|link)\}\}/g,(_,k:string)=>({name:"Sara",company:"Example Company",extension:"1001",link:"[Open ZenConnect]"}[k]||""));
 async function run(test=false){
 if(test&&!window.confirm("Send a real test email to "+to+" using the saved server?"))return;
 work(true);fail("");
 try{
 if(test){await post(path+"/test",{to:to.trim()});toast.success("Your SMTP server accepted the test email. Check the recipient inbox.");}
 else{await post(path,{...s,password});setPassword("");const next=await api<Config>(path);setSaved(next);set(next.settings);toast.success("Email settings saved");}
 }catch(e){fail(errorText(e));toast.error(errorText(e));}finally{work(false);}
 }
 return <div className="space-y-4" data-testid="company-email">
 <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface p-4">
 <div className="flex items-center gap-3"><ShieldCheck className="h-6 w-6 text-primary"/><div><strong>{saved.settings.enabled?"Delivery enabled":"Delivery off"}</strong><p className="text-xs text-muted-fg">{changed?"Unsaved changes":saved.configured?"Saved configuration":"Save a server before sending a test"}</p></div></div>
 <Button onClick={()=>run()} disabled={busy||!changed}><Save className="h-4 w-4"/>Save changes</Button></div>
 {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
 <div className="grid items-start gap-5 lg:grid-cols-[minmax(300px,2fr)_minmax(0,3fr)]">
 <div className="space-y-4"><Card className="space-y-4 p-5"><h2 className="flex items-center gap-2 font-semibold"><Settings2 className="h-5 w-5 text-primary"/>SMTP server</h2>
 <Field label="Server hostname" htmlFor="smtp-host"><Input id="smtp-host" value={s.host} placeholder="smtp.example.com" onChange={e=>set({...s,host:e.target.value})}/></Field>
 <Field label="Encryption and port" htmlFor="smtp-port"><select id="smtp-port" className="zc-select w-full" value={s.port} onChange={e=>set({...s,port:Number(e.target.value)})}><option value="587">STARTTLS · 587</option><option value="465">TLS · 465</option><option value="2525">STARTTLS · 2525</option></select></Field>
 <Field label="Sender name" htmlFor="sender"><Input id="sender" value={s.sender} onChange={e=>set({...s,sender:e.target.value})}/></Field>
 <Field label="From address" htmlFor="sender-from"><Input id="sender-from" type="email" placeholder="phone@example.com" value={s.from} onChange={e=>set({...s,from:e.target.value})}/></Field>
 <Field label="SMTP username" htmlFor="smtp-user"><Input id="smtp-user" value={s.username} autoComplete="off" onChange={e=>set({...s,username:e.target.value})}/></Field>
 <Field label="Password or app password" htmlFor="smtp-secret"><Input id="smtp-secret" autoComplete="new-password" type="password" value={password} placeholder={saved.has_password?"Saved · leave blank to keep":"Leave both blank for a relay"} onChange={e=>setPassword(e.target.value)}/></Field>
 <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={s.enabled} onChange={e=>set({...s,enabled:e.target.checked})}/>Enable account email delivery</label>
 <p className="text-xs text-muted-fg">Public SMTP hosts only. Save with delivery off to test first. Changing host, account or port requires re-entering the password.</p>
 </Card><Card className="space-y-3 p-5"><h2 className="font-semibold">Test delivery</h2>
 <Input aria-label="Test recipient" type="email" placeholder="Recipient address" value={to} onChange={e=>recipient(e.target.value)}/>
 <Button variant="secondary" disabled={busy||!saved.configured||changed||!to.trim()} onClick={()=>run(true)}><Send className="h-4 w-4"/>Send test email</Button></Card></div>
 <Card className="min-w-0 space-y-4 p-5">
 <h2 className="flex items-center gap-2 font-semibold"><Mail className="h-5 w-5 text-primary"/>Email templates</h2>
 <div className="flex flex-wrap gap-2">{(Object.keys(labels) as Kind[]).map(k=><Button key={k} size="sm" variant={kind===k?"primary":"secondary"} onClick={()=>choose(k)}>{labels[k]}</Button>)}</div>
 <Field label="Subject" htmlFor="mail-subject"><Input id="mail-subject" dir="auto" value={template.subject} maxLength={180} onChange={e=>edit({subject:e.target.value})}/></Field>
 <Field label="Message" htmlFor="mail-body"><textarea id="mail-body" dir="auto" rows={10} className="w-full rounded-xl border border-border bg-transparent p-3 text-sm leading-6" value={template.body} maxLength={6000} onChange={e=>edit({body:e.target.value})}/></Field>
 <div className="flex flex-wrap gap-2">{["name","company","extension",...(kind==="changed"?[]:["link"])].map(v=><button className="rounded-lg bg-subtle px-2 py-1 font-mono text-xs text-primary" key={v} onClick={()=>edit({body:template.body+" {{"+v+"}}"})}>{"{{"+v+"}}"}</button>)}</div>
 <p className="text-xs text-muted-fg">{kind==="changed"?"Sent automatically after a successful email password reset.":kind==="mobile"?"Links to the employee’s signed-in account. Generate the QR code there.":"The link is single-use and expires after 20 minutes."} Templates support English and Arabic.</p>
 <div className="flex items-center justify-between"><strong className="flex items-center gap-2 text-sm"><Eye className="h-4 w-4"/>Preview</strong><Button variant="ghost" size="sm" onClick={()=>edit(initial.defaults[kind])}>Restore default</Button></div>
 <div className="overflow-hidden rounded-xl border border-border"><div className="bg-slate-900 p-4 font-semibold text-white">ZenConnect</div><div className="space-y-3 break-words p-4 text-sm"><b dir="auto">{preview(template.subject)}</b><p dir="auto" className="whitespace-pre-wrap">{preview(template.body)}</p></div></div>
 </Card></div></div>
}
export function MailUser({tid,uid,email,disabled}:{tid:string;uid:string;email:string;disabled:boolean}){
 const [expanded,show]=useState(false);const [busy,setBusy]=useState(false);
 async function send(kind:Kind){
 if(!window.confirm("Send “"+labels[kind]+"” to "+email+"?"+(kind==="mobile"?"":" This creates a one-time password link.")))return;
 setBusy(true);try{await post("/tenants/"+tid+"/email/send",{kind,user_id:uid});toast.success("The SMTP server accepted the message.");show(false);}catch(e){toast.error(errorText(e));}finally{setBusy(false);}
 }
 return <><Button variant="secondary" disabled={disabled} onClick={()=>show(!expanded)}><Mail className="h-4 w-4"/>Send email</Button>
 {expanded&&<Card className="flex w-full flex-wrap items-center gap-3 p-4"><span className="break-all text-sm">{email}</span>{(["welcome","reset","mobile"] as Kind[]).map(k=><Button key={k} disabled={busy||disabled} size="sm" variant="secondary" onClick={()=>send(k)}>{labels[k]}</Button>)}<Link className="text-sm text-primary" to={tenantPath(tid,"email")}>SMTP settings</Link></Card>}</>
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