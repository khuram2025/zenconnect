import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, AudioLines, CheckCircle2, Headphones, Lock, PhoneOutgoing, Play, Radio, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";

type Lang="en"|"ar";
type Job={id:string;name:string;script:string;lang:Lang;state:string;created:number;seconds?:number;problem?:string;finished?:number};
type Library={templates:Record<Lang,string>;items:Job[];target:Record<Lang,string>};
const languages={en:"English",ar:"Arabic"};
const voices={en:"Lessac · US English",ar:"Kareem · Arabic"};
const state:Record<string,string>={queued:"Queued",rendering:"Generating voice",ready:"Ready to test",testing:"Starting",calling:"Calling test phone",completed:"Test passed",failed:"Check message"};
const pending=(s:string)=>["queued","rendering","calling","testing"].includes(s);
function request<T>(tid:string,action:string,options:object={}){
 return api<T>("/tenants/"+tid+"/campaign-pilot",{method:"POST",body:{path:"voice-announcements",method:"POST",body:{action,...options}}});
}
function useLibrary(tid:string){
 return useQuery({queryKey:["announcements",tid],queryFn:()=>request<Library>(tid,"list"),retry:false,gcTime:0,
  refetchInterval:q=>q.state.data?.items.some(x=>pending(x.state))?2500:false});
}
export function NewCampaignChoice({close,agent,voice}:{close:()=>void;agent:()=>void;voice:()=>void}){
 return <Dialog open onOpenChange={v=>!v&&close()} title="New campaign" description="Choose how the call should start.">
  <div className="grid gap-3">
   <button type="button" onClick={voice} className="rounded-xl border border-primary/40 bg-primary/5 p-4 text-left hover:bg-primary/10">
    <span className="flex items-center gap-2 font-semibold"><Radio className="text-primary" size={18}/>Voice announcement <Badge tone="primary">No agent</Badge></span>
    <span className="mt-2 block text-sm text-muted-fg">Write a message, preview a neural voice and test automatic playback after answer.</span>
   </button>
   <button type="button" onClick={agent} className="rounded-xl border border-border p-4 text-left hover:bg-subtle">
    <span className="flex items-center gap-2 font-semibold"><Headphones size={18}/>Agent-assisted campaign</span>
    <span className="mt-2 block text-sm text-muted-fg">Dial a practice list when an agent is available on queue 8099.</span>
   </button>
  </div>
 </Dialog>;
}
export function VoiceBuilder({tid,close,done}:{tid:string;close:()=>void;done:()=>void}){
 const lib=useLibrary(tid),qc=useQueryClient();
 const [lang,choose]=useState<Lang>("en"),[name,setName]=useState(""),[custom,change]=useState<Partial<Record<Lang,string>>>({});
 const text=custom[lang]??lib.data?.templates[lang]??"";
 const count=text.trim().split(/\s+/).filter(Boolean).length;
 const create=useMutation({mutationFn:()=>request(tid,"create",{lang,name:name.trim(),script:text.trim()}),retry:false,
  onSuccess:()=>{void qc.invalidateQueries({queryKey:["announcements",tid]});toast.success("Announcement saved. No call was placed.");done();}});
 return <Dialog open wide onOpenChange={v=>!v&&!create.isPending&&close()} title="New voice announcement"
  description="Generate a 30-second message on the pilot VM. Saving does not dial anyone."
  footer={<><Button variant="secondary" onClick={close} disabled={create.isPending}>Cancel</Button>
  <Button onClick={()=>create.mutate()} loading={create.isPending} disabled={!lib.data||name.trim().length<3||count<25||count>90||text.trim().length<60}><AudioLines size={16}/>Save & generate</Button></>}>
  <div className="space-y-4 text-sm">
   <label className="block space-y-1.5"><span className="font-medium">Campaign name</span><Input placeholder="e.g. customer service test" maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
   <div className="grid grid-cols-2 gap-2" role="group" aria-label="Announcement language">{(["en","ar"] as const).map(k=>
    <button type="button" key={k} aria-pressed={lang===k} onClick={()=>choose(k)} className={cn("rounded-xl border p-3 text-left",lang===k?"border-primary bg-primary/5":"border-border")}>
     <span className="flex items-center justify-between font-semibold">{k==="ar"?"العربية":languages[k]}{k===lang&&<CheckCircle2 size={16} className="text-primary"/>}</span>
     <span className="mt-1 block text-xs text-muted-fg">{voices[k]}</span>
    </button>)}</div>
   <div><div className="mb-2 flex items-center justify-between"><label htmlFor="announcement-script" className="font-medium">Message</label>
    <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={()=>change({...custom,[lang]:undefined})}>Restore default script</button></div>
    <Textarea id="announcement-script" dir={lang==="ar"?"rtl":"ltr"} lang={lang} value={text} maxLength={900} rows={6} className="leading-7" onChange={e=>change({...custom,[lang]:e.target.value})}/>
    <p className="mt-1.5 text-xs text-muted-fg">{count} words · Use 25–90 words. Aim for 25–35 seconds of natural speech. Omit private details.</p></div>
   <div className="rounded-xl bg-subtle p-3 text-xs"><strong>Private test phone</strong> · One attempt · No retries
    <p className="mt-1 flex items-center gap-1 text-muted-fg"><Lock size={13}/>Mobile {lib.data?.target[lang]} is reserved for a future carrier test. External dialing is off.</p></div>
   {(lib.error||create.error)&&<p role="alert" className="text-danger">{errorText(lib.error||create.error)}</p>}
  </div>
 </Dialog>;
}

function Preview({wav,lang}:{wav:string;lang:Lang}){
 const [src,setSrc]=useState("");
 useEffect(()=>{
  const data=Uint8Array.from(atob(wav),x=>x.charCodeAt(0));
  const url=URL.createObjectURL(new Blob([data],{type:"audio/wav"}));
  setSrc(url);
  return ()=>URL.revokeObjectURL(url);
 },[wav]);
 return src?<audio controls autoPlay aria-label={languages[lang]+" announcement preview"} className="h-10 w-full min-w-0" src={src}/>:null;
}
function VoiceCard({job:j,tid,target,busy}:{job:Job;tid:string;target:string;busy:boolean}){
 const qc=useQueryClient();
 const [confirm,open]=useState(false);
 const preview=useMutation({mutationFn:()=>request<{wav:string}>(tid,"listen",{id:j.id}),gcTime:0});
 const act=useMutation({mutationFn:(action:"test"|"archive")=>request(tid,action,{id:j.id,confirmed:action==="test"}),retry:false,
  onSuccess:()=>{open(false);void qc.invalidateQueries({queryKey:["announcements",tid]});}});
 return <article className="flex min-w-0 flex-col gap-4 rounded-2xl border border-border bg-card p-5 text-sm">
  <div className="flex flex-wrap items-start justify-between gap-2">
   <div className="min-w-0"><span className="text-xs font-medium text-primary">{voices[j.lang]} · 30 sec</span>
    <h3 className="mt-1 break-words text-base font-semibold">{j.name}</h3></div>
   <Badge tone={j.state==="completed"?"success":j.state==="failed"?"danger":"info"}>{state[j.state]}</Badge>
  </div>
  <p dir={j.lang==="ar"?"rtl":"ltr"} lang={j.lang} className="max-h-44 overflow-y-auto break-words rounded-xl bg-subtle p-3 leading-7">{j.script}</p>
  <p className="text-xs text-muted-fg">Planned mobile {target} · External dialing off</p>
  {j.state==="completed"&&<p className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300"><CheckCircle2 className="shrink-0" size={16}/>Private test phone received {j.seconds}s of matching audio and disconnected normally.</p>}
  {j.problem&&<p role="alert" className="text-danger">{j.problem}</p>}
  {preview.data&&<Preview wav={preview.data.wav} lang={j.lang}/>}
  <div className="mt-auto flex flex-wrap items-center gap-2">
   {["ready","completed"].includes(j.state)&&!preview.data&&<Button size="sm" loading={preview.isPending} variant="secondary" onClick={()=>preview.mutate()}><Play size={14}/>Preview voice</Button>}
   {j.state==="ready"&&<Button size="sm" disabled={busy||act.isPending} onClick={()=>open(true)}><PhoneOutgoing size={14}/>Run private test</Button>}
   {!pending(j.state)&&<Button size="sm" variant="ghost" className="ml-auto" disabled={act.isPending} onClick={()=>act.mutate("archive")}><Archive size={14}/>Archive</Button>}
  </div>
  {(act.error||preview.error)&&!confirm&&<p role="alert" className="text-danger">{errorText(act.error||preview.error)}</p>}
  {confirm&&<Dialog open title="Call the private test phone?" description={j.name} onOpenChange={v=>!act.isPending&&open(v)}
   footer={<><Button variant="secondary" disabled={act.isPending} onClick={()=>open(false)}>Cancel</Button><Button loading={act.isPending} onClick={()=>act.mutate("test")}>Start test call</Button></>}>
    <p className="text-sm">ZenConnect will dial the VM test phone once, play the {languages[j.lang]} message and disconnect. No agent is needed. No mobile phone will ring.</p>
    {act.error&&<p role="alert" className="mt-3 text-sm text-danger">{errorText(act.error)}</p>}
  </Dialog>}
 </article>;
}
export function VoiceList({tid}:{tid:string}){
 const lib=useLibrary(tid),busy=lib.data?.items.some(j=>["testing","calling"].includes(j.state))??false;
 return <section className="space-y-4">
  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
   <div><h2 className="flex items-center gap-2 font-semibold"><Radio size={18} className="text-primary"/>Automatic voice calls</h2>
    <p className="mt-1 text-xs text-muted-fg">One private call per campaign · Playback starts on answer · Automatic hang-up · No agent required</p></div>
   <Button size="sm" variant="secondary" onClick={()=>void lib.refetch()} loading={lib.isFetching}><RotateCw size={14}/>Refresh</Button>
  </div>
  {lib.error&&<p role="alert" className="text-sm text-danger">{errorText(lib.error)}</p>}
  {!lib.data?.items.length&&!lib.isPending&&!lib.error&&<p className="p-6 text-center text-sm text-muted-fg">Choose New campaign to create a voice announcement.</p>}
  <div className="grid gap-4 xl:grid-cols-2">{lib.data?.items.map(j=><VoiceCard key={j.id} tid={tid} job={j} target={lib.data.target[j.lang]} busy={busy}/>)}</div>
 </section>;
}
