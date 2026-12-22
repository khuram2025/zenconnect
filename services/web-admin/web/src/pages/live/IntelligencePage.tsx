import { displayZone } from "@/lib/zone";
import {Operations} from "@/components/Operations";
import {CallIntelligence} from "./CallIntelligence";
import {publicPilot} from "@/lib/pilot";
import {useMe} from "@/lib/session";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AudioLines, ArrowRight, Play, Sparkles } from "lucide-react";
import { api, post, errorText, isMissing } from "@/lib/api";
import { useTenantId } from "@/lib/session";

type Lang="en"|"ar";
type Turn={id:number;start:number;seconds:number;speaker:string;script:string;local?:string;wer?:number};
type Sample={title:string;seconds:number;turns:Turn[]};
type Analysis={summary:string;summary_ar:string;start:string;end:string;evidence_turn:number;evidence:string;intent:string;resolution:string;escalation:string;next_step:string;commitment:string;coaching:string};
type Run={started:string;turns:{id:number;text:string;wer:number}[];status:string;message?:string;insights?:Analysis;review?:{decision:string};cost:number;partialCost?:boolean};
type State={samples:Record<Lang,Sample>;runs:Partial<Record<Lang,Run>>;usage?:{spent:number;left:number;expires?:string};admin:boolean;busy:boolean;configured:boolean;attempts:number;model:string;speech:string};
const stamp=(seconds:number)=>Math.floor(seconds/60)+":"+String(Math.floor(seconds%60)).padStart(2,"0");
const panel="rounded-2xl border bg-card p-5 shadow-sm";
const muted="text-xs text-muted-foreground";
const btn="rounded-lg border px-3 py-2 text-xs font-medium hover:bg-muted disabled:opacity-50";
export function IntelligencePage(){
 const tid=useTenantId();
 const me=useMe().data?.user;
 const allowed=publicPilot&&me?.extension==="1001"&&me?.roles.includes("tenant_admin")&&me?.recording_playback_allowed===true;
 const [samples,setSamples]=useState(false);
 if(!allowed)return <CallIntelligence/>;
 return <div className="mx-auto max-w-[1440px] space-y-5 px-4 py-6 sm:px-6">
   <div className="flex flex-wrap items-center justify-between gap-4">
    <div><h1 className="text-2xl font-semibold tracking-tight">Call intelligence</h1>
    <p className="mt-1 text-sm text-muted-fg">Review call reasons, follow-up language and coaching opportunities.</p></div>
    <div className="desk-toggle"><button aria-pressed={!samples} onClick={()=>setSamples(false)}>Recording trends</button><button aria-pressed={samples} onClick={()=>setSamples(true)}>Sample lab</button></div>
   </div>
   {samples?<SampleLab/>:<Operations tid={tid} speech/>}
 </div>
}
function SampleLab(){
 const tid=useTenantId(),path="/tenants/"+tid+"/pilot-ai/";
 const [lang,select]=useState<Lang>("ar"),[pos,setPos]=useState(0),[waiting,wait]=useState(false),[err,setErr]=useState("");
 const sound=useRef<HTMLAudioElement>(null);
 const q=useQuery({queryKey:["pilot-ai",tid],queryFn:()=>api<State>(path+"state"),retry:false,refetchInterval:q=>q.state.data?.busy?2500:30000});
 const d=q.data;
 if(isMissing(q.error))return <div className={panel}><h2 className="font-semibold">Call intelligence</h2><p className="mt-2 text-sm text-muted-fg">Call intelligence samples are not available on this system yet.</p></div>;
 if(q.isError)return <div className={panel} role="alert">{errorText(q.error)} <button className={btn} onClick={()=>q.refetch()}>Retry</button></div>;
 if(!d)return <p className="p-5">Loading audio samples…</p>;
 const s=d.samples[lang],run=d.runs[lang],a=run?.insights;
 const pct=Math.round(100*s.turns.filter(t=>t.speaker==="Customer").reduce((n,t)=>n+t.seconds,0)/s.turns.reduce((n,t)=>n+t.seconds,0));
 const play=(t:Turn)=>{if(sound.current){sound.current.currentTime=t.start;void sound.current.play().catch(()=>setErr("Playback unavailable. Try the audio controls."))}};
 async function submit(decision?:string){
  wait(true);setErr("");
  try{await post(path+(decision?"review":"run"),decision?{lang,decision,version:run?.started}:{lang});await q.refetch()}
  catch(e){setErr(errorText(e))}finally{wait(false)}
 }
 return <div className="mx-auto max-w-7xl space-y-5 pb-10 text-sm">
  <header className="flex flex-wrap items-end justify-between gap-3">
   <div><div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-teal-700 dark:text-teal-300"><AudioLines size={16}/> DS pilot · Synthetic calls</div>
   <h2 className="text-xl font-semibold tracking-tight">Bilingual sample lab</h2><p className="mt-1 text-muted-foreground">Compare speech recognition with the script and check the outcome against the recording.</p></div>
   <div className="flex rounded-xl border bg-muted p-1">{(["ar","en"] as Lang[]).map(l=><button key={l} aria-pressed={lang===l} className={"rounded-lg px-4 py-2 font-medium "+(lang===l?"bg-card shadow-sm":"text-muted-foreground")} onClick={()=>{select(l);setPos(0);setErr("")}}>{l==="ar"?"العربية":"English"}</button>)}</div>
  </header>
  <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
   {[[ "Duration",stamp(s.seconds),s.turns.length+" speaker turns"],["Customer talk time",pct+"%","Agent "+(100-pct)+"% · gaps excluded"],["Outcome",a?.resolution??"Unrated",a?"Escalation risk · "+a.escalation:"Awaiting analysis"],["OpenRouter test",d.usage?"$"+d.usage.spent.toFixed(4):d.configured?"Key installed":"Key pending",d.usage?"$"+d.usage.left.toFixed(4)+" left":"$5 total ceiling"]].map(([k,v,n])=><div className={panel} key={k}><p className={muted}>{k}</p><div className="my-1 text-xl font-semibold capitalize tabular-nums">{v}</div><div className={muted}>{n}</div></div>)}
  </div>
  {err&&<p role="alert" className="text-red-600">{err}</p>}
  <div className="grid items-start gap-5 xl:grid-cols-[1.2fr_1fr]">
   <section className={panel}><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-semibold">Transcript</h2><span dir="auto" className="font-medium">{s.title}</span></div>
    <audio key={lang} className="my-4 h-10 w-full" aria-label="Synthetic conversation" ref={sound} preload="metadata" controls src={"/api/v1"+path+"audio/"+lang} onTimeUpdate={e=>setPos(e.currentTarget.currentTime)}/>
    <div className="mb-4 flex gap-1">{s.turns.map(t=><button title={t.speaker+" · "+stamp(t.start)} key={t.id} onClick={()=>play(t)} style={{flex:t.seconds}} className={"h-3 rounded-sm "+(t.speaker==="Customer"?"bg-teal-500":"bg-indigo-400")}/>)}</div>
    <p className={muted}>Select a line to play from that point. Word error compares recognition with the script. Extra words can push it above 100%. Speaker labels come from the script.</p>
    <div className="mt-3 space-y-1">{s.turns.map(t=>{
     const result=run?.turns.find(v=>v.id===t.id);
     return <button key={t.id} onClick={()=>play(t)} className={"block w-full rounded-xl border p-3 text-left hover:bg-muted "+(pos>=t.start&&pos<t.start+t.seconds?"border-teal-500 bg-teal-500/5":"border-transparent")}>
      <span className={"flex items-center gap-2 text-xs font-semibold "+(t.speaker==="Customer"?"text-teal-700 dark:text-teal-300":"text-indigo-600 dark:text-indigo-300")}><Play size={12}/>{stamp(t.start)} · {t.speaker}{a?.evidence_turn===t.id&&" · Evidence"}</span>
      {[[result?.text,"OpenRouter · "+result?.wer+"% word error"],[t.local,"Local Whisper · "+t.wer+"% word error"+((t.wer??0)>60?" · Review audio":"")],[t.script,"Script"]].map(([v,k])=>v?<span className="mt-1 block" key={k}><span className={muted}>{k}</span><span dir="auto" className="block text-start leading-relaxed">{v}</span></span>:null)}
     </button>
    })}</div>
   </section>
   <div className="space-y-4">
    <section className={panel}><h2 className="flex items-center gap-2 text-lg font-semibold"><Sparkles size={18} className="text-teal-600"/> Call review</h2>
    <p className="mt-2 text-muted-foreground">Only the five synthetic audio clips and their recognized text go to OpenRouter. No customer recordings are used.</p>
    <p className={muted+" mt-3 break-words"}>{d.speech} · {d.model}</p>
    {d.admin&&<button disabled={!d.configured||d.busy||waiting||d.attempts>=40} onClick={()=>submit()} className="mt-4 w-full rounded-lg bg-teal-700 p-3 font-semibold text-white hover:bg-teal-800 disabled:opacity-60">{d.busy?"Analysis in progress":!d.configured?"Awaiting test key":d.attempts>=40?"Test limit reached":run?"Run again and replace review":"Analyze sample"}</button>}
    {run&&<div aria-live="polite" className="mt-3 text-xs">{run.message||run.turns.length+" of 5 lines transcribed"} · {new Date(run.started).toLocaleString(undefined, { timeZone: displayZone() })}{run.status==="review"&&!run.partialCost&&" · $"+run.cost.toFixed(5)}</div>}
    </section>
    {a?<section className={panel+" space-y-4"}>
     <h2 className="text-lg font-semibold">Summary</h2><p>{a.summary}</p><p dir="rtl" lang="ar">{a.summary_ar}</p>
     <div className="rounded-xl bg-muted p-4"><p className={muted}>Customer sentiment from words · estimated</p><strong className="my-2 flex items-center gap-2 capitalize">{a.start}<ArrowRight size={15}/>{a.end}</strong>
     <button className="text-left underline underline-offset-4" dir="auto" onClick={()=>play(s.turns[a.evidence_turn-1])}>“{a.evidence}”</button></div>
     {[[ "Reason for calling",a.intent],["Agent commitment",a.commitment],["Suggested follow-up",a.next_step],["Coaching note",a.coaching]].map(([label,v])=><div key={label}><h3 className="mb-1 font-semibold">{label}</h3><p>{v}</p></div>)}
     <div className="border-t pt-3"><p className={muted}>Human review · {run?.review?.decision??"pending"}</p><div className="mt-2 flex flex-wrap gap-2"><button className={btn} disabled={waiting} onClick={()=>submit("verified")}>Mark verified</button><button className={btn} disabled={waiting} onClick={()=>submit("correction")}>Needs correction</button></div></div>
    </section>:<section className={panel}><h3 className="font-semibold">What to verify</h3><p className="mt-2 leading-relaxed">{lang==="ar"?"Check the route from Jeddah to Riyadh. A callback is promised today. The new time is still unknown.":"Check the refund deadline. The agent promises to request an update by tomorrow. The refund is still pending."}</p><p className={muted+" mt-3"}>Script reference only. A completed run adds a bilingual summary, customer sentiment with quoted evidence, commitments and coaching.</p></section>}
   </div>
  </div>
 </div>
}
