import { displayZone } from "@/lib/zone";
import { useRef, useState } from "react";
import { ArrowRight, Headphones, MessageCircle, Play, Sparkles } from "lucide-react";
import {useQuery} from "@tanstack/react-query";
import { api, post, errorText } from "@/lib/api";
import { duration } from "@/lib/format";
import { cn } from "@/lib/cn";

type Line={id:number;start:number;text:string};
type Review={
 sample?:"ar"|"en";
 summary:string;summary_ar:string;next_step:string;strength:string;coaching:string;
 initial:string;final:string;outcome:string;initial_line:Line;final_line:Line;agent_line:Line;
 model:string;cost:number|null;agent:number;omitted:number;at:string;
};
type Conversation=Pick<Review,"summary"|"summary_ar"|"next_step"|"outcome"|"model"|"at"|"omitted">&{sources:number;evidence:Line[]};
export type AiState={
 conversation?:Conversation;
 configured:boolean;spki?:string;attempts:number;revision:string;preview:(Line&{channel:number})[];
 usage?:{spent:number;expires:string};ar?:Review;en?:Review;result?:Review;
};
const btn="rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-muted disabled:opacity-50";
const primary="rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-primary-fg disabled:opacity-50";
type Mode="result"|"ar"|"en";
function Mood({value}:{value:string}){
 return <span className={cn("rounded-full px-2 py-1 text-xs font-semibold capitalize",value==="positive"?"bg-emerald-500/10 text-emerald-700 dark:text-emerald-300":value==="negative"?"bg-amber-500/10 text-amber-800 dark:text-amber-300":"bg-muted")}>{value}</span>;
}
function Cards({r,seek}:{r:Review;seek?:(t:number)=>void}){
 function evidence(l:Line){
  return <div className="mt-2 border-s-2 border-primary/30 ps-2 text-xs leading-relaxed text-muted-fg">
    {seek&&<button type="button" className="me-2 inline-flex items-center gap-1 font-medium text-primary hover:underline" onClick={()=>seek(l.start)}><Play size={11}/>{duration(Math.floor(l.start))}</button>}
    <bdi>{l.text}</bdi>
  </div>;
 }
 return <>
 <div className="grid gap-3 break-words text-sm xl:grid-cols-3">
  <article className="min-w-0 space-y-2 rounded-xl border border-border p-4">
   <h4 className="flex items-center gap-2 font-semibold"><Sparkles size={15}/>Call summary</h4>
   <p>{r.summary}</p><p dir="rtl" lang="ar" className="leading-7">{r.summary_ar}</p>
   <p className="pt-1 text-xs font-medium uppercase tracking-wide text-muted-fg">Next step · {r.outcome}</p><p>{r.next_step}</p>
  </article>
  <article className="min-w-0 rounded-xl border border-border p-4">
   <h4 className="flex items-center gap-2 font-semibold"><MessageCircle size={15}/>Customer sentiment</h4>
   <div className="my-3 flex flex-wrap items-center gap-2"><Mood value={r.initial}/><ArrowRight size={14}/><Mood value={r.final}/></div>
   <p className="text-xs text-muted-fg">Opening</p>{evidence(r.initial_line)}
   <p className="mt-3 text-xs text-muted-fg">Closing</p>{evidence(r.final_line)}
   <p className="mt-3 text-xs text-muted-fg">Estimated from wording only. No survey score.</p>
  </article>
  <article className="min-w-0 rounded-xl border border-border p-4">
   <h4 className="flex items-center gap-2 font-semibold"><Headphones size={15}/>Agent performance</h4>
   <p className="mt-3 text-xs font-medium uppercase tracking-wide text-muted-fg">Observed behavior</p>
   <p className="mt-1">{r.strength}</p>{evidence(r.agent_line)}
   <p className="mt-3 text-xs font-medium uppercase tracking-wide text-muted-fg">Coaching suggestion</p>
   <p className="mt-1">{r.coaching}</p>
  </article>
 </div>
 <p className="text-xs text-muted-fg">Draft for human review · {r.model} · {new Date(r.at).toLocaleString(undefined, { timeZone: displayZone() })} {r.cost!=null&&" · $"+r.cost.toFixed(6)}{seek&&!r.sample&&" · Agent channel "+r.agent+" · "+r.omitted+" lines excluded"}</p>
 </>;
}
async function seal(value:string,spki:string){
 const algorithm={name:"RSA-OAEP",hash:"SHA-256"};
 const key=await crypto.subtle.importKey("spki",Uint8Array.from(atob(spki),c=>c.charCodeAt(0)),algorithm,false,["encrypt"]);
 const bytes=await crypto.subtle.encrypt(algorithm,key,new TextEncoder().encode(value.trim()));
 return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
function ConversationCard({review,seek}:{review:Conversation;seek:(t:number)=>void}){
 return <div className="space-y-3">
  {review.sources===1&&<p className="rounded-lg bg-warning/10 p-3 text-xs">Only one audio source had selected speech. The other side and final outcome cannot be confirmed.</p>}
  <div className="grid gap-3 lg:grid-cols-[1.5fr_1fr]">
   <article className="min-w-0 space-y-2 rounded-xl border border-border p-4">
    <h4 className="font-semibold">Conversation summary</h4>
    <p className="break-words leading-relaxed">{review.summary}</p>
    <p className="break-words leading-7" dir="rtl" lang="ar">{review.summary_ar}</p>
    <h4 className="pt-2 text-xs font-semibold text-muted-fg">Supporting moments</h4>
    {review.evidence.map(l=><button key={l.id} type="button" onClick={()=>seek(l.start)} className="flex w-full items-baseline gap-2 rounded-lg bg-subtle p-2 text-start text-xs hover:bg-muted">
     <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary"><Play size={11}/>{duration(Math.floor(l.start))}</span><bdi className="min-w-0 break-words">{l.text}</bdi>
    </button>)}
   </article>
   <article className="min-w-0 rounded-xl border border-border p-4">
    <h4 className="mb-2 font-semibold">Outcome</h4><span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold capitalize text-primary">{review.outcome}</span>
    <h4 className="mb-1 mt-5 font-semibold">Suggested next step</h4><p className="break-words leading-relaxed">{review.next_step}</p>
   </article>
  </div>
  <p className="text-xs text-muted-fg">Draft for human review · {review.model} · {new Date(review.at).toLocaleString(undefined, { timeZone: displayZone() })} · {review.omitted} lines excluded</p>
 </div>;
}
function ReviewForm({ai,whole,busy,ready,seek,send}:{ai:AiState;whole:boolean;busy:boolean;ready:boolean;seek:(t:number)=>void;send:(args:object)=>void}){
 const [agent,setAgent]=useState(0);
 const [omit,setOmit]=useState<number[]>([]),[confirmed,consent]=useState(false);
 const selected=ai.preview.filter(l=>!omit.includes(l.id));
 const words=(c?:number)=>selected.filter(t=>!c||t.channel===c).map(t=>t.text.replace(/\[.*?\]/g,"")).join(" ").match(/\p{L}+/gu)?.length??0;
 const both=[1,2].every(c=>words(c)>=3);
 const one=new Set(selected.map(t=>t.channel)).size===1;
 const enough=whole?words()>=3:both;
 const label=(c:number)=>!whole&&agent?(c===agent?"Agent":"Customer"):c===1?"A":"B";
 const ordered=[...ai.preview].sort((a,b)=>a.start-b.start||a.id-b.id);
 return <div className="space-y-3">
  <p className="text-muted-fg">{whole?"Review the selected speech in time order. Get an English and Arabic summary, outcome, next step and links to the supporting audio. No role selection needed.":"Verify who handled the call to review customer sentiment and agent coaching. Use this only for an agent and customer conversation."}</p>
  {!enough&&<p role="status" className="rounded-lg bg-subtle p-3 text-xs">{whole?"Select at least three spoken words. A short or silent clip may have too little speech.":"This review needs three spoken words per side. Try Whole conversation for a partial transcript."}</p>}
  {whole&&one&&enough&&<p className="rounded-lg bg-warning/10 p-3 text-xs">Speech from one side only. The review will describe the available words and leave the outcome unclear.</p>}
  {ai.preview.length>0&&<details className="rounded-lg border border-border p-3">
   <summary className="cursor-pointer font-medium">Review text before sending · {selected.length} of {ai.preview.length} lines</summary>
   <p className="my-3 text-xs text-muted-fg">Only the checked text, line IDs and speaker labels go to OpenRouter. Audio stays on the VM. Remove names, booking details and any other private information the automatic masking missed.</p>
   {!whole&&<select className={btn+" max-w-full bg-card"} aria-label="Agent speaker" disabled={busy} value={agent} onChange={e=>{setAgent(+e.target.value);consent(false)}}>
    <option value={0}>Choose the agent</option><option value={1}>A is the agent · B is the customer</option><option value={2}>B is the agent · A is the customer</option></select>}
   <div className="my-3 max-h-72 overflow-y-auto">{ordered.map(l=><div key={l.id} className="flex items-start gap-2 rounded p-2 hover:bg-muted">
    <button type="button" className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline" onClick={()=>seek(l.start)}><Play size={12}/>{duration(Math.floor(l.start))}</button>
    <label className="flex min-w-0 items-start gap-2">
     <input type="checkbox" disabled={busy} checked={!omit.includes(l.id)} onChange={e=>{consent(false);setOmit(e.target.checked?omit.filter(n=>n!==l.id):[...omit,l.id])}}/>
     <span className="shrink-0 text-xs font-semibold text-muted-fg">{label(l.channel)}</span><bdi className="min-w-0 break-words">{l.text}</bdi>
    </label>
   </div>)}</div>
   <label className="my-3 flex items-start gap-2 text-xs"><input type="checkbox" disabled={busy||!enough||(!whole&&!agent)} checked={confirmed} onChange={e=>consent(e.target.checked)}/>I verified {whole?"the text":"the speaker roles and text"} and removed private details. This test transcript is approved for OpenRouter.</label>
   <button type="button" className={primary} disabled={!ready||busy||!confirmed||!enough||(!whole&&!agent)} onClick={()=>send({mode:whole?"conversation":"roles",...(!whole?{agent}:{}),omit,confirmed,revision:ai.revision})}>{whole?"Analyze conversation":"Analyze agent and customer"}</button>
  </details>}
 </div>;
}
export function AiCallReview({ai,path,refresh,seek}:{ai:AiState;path:string;refresh:()=>Promise<unknown>;seek:(s:number)=>void}){
 const field=useRef<HTMLInputElement>(null);
 const [mode,switchTo]=useState<Mode>("result");
 const [whole,setWhole]=useState(!!ai.conversation||!ai.result);
 const [busy,working]=useState(false),[error,warn]=useState("");
 const demo=mode!=="result",r=ai[mode],expired=ai.usage&&Date.parse(ai.usage.expires)<=Date.now();
 const ready=ai.configured&&!expired&&ai.attempts<40;
 async function submit(connect=false,body?:object){
  working(true);warn("");
  try{
   if(connect){
    const pending=seal(field.current!.value,ai.spki!);
    field.current!.value="";
    await post(path+"/connect",{sealed:await pending});
   }else{
    await post(path+"/analyze",demo?{sample:mode}:body);
   }
   await refresh();
  }catch(e){warn(errorText(e))}finally{working(false)}
 }
 return <section className="mt-3 min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
  <div className="flex flex-wrap items-center justify-between gap-2">
   <h3 className="flex items-center gap-2 font-semibold"><Sparkles size={17} className="text-primary"/>AI call review</h3>
   <span className="text-xs text-muted-fg">{ai.usage?"OpenRouter · $"+ai.usage.spent.toFixed(6)+" / $5 total · "+(expired?"Expired ":"Expires ")+new Date(ai.usage.expires).toLocaleString(undefined, { timeZone: displayZone() }):"OpenRouter disconnected · $5 total test limit"}</span>
  </div>
  {!ai.configured&&<details className="rounded-lg bg-subtle p-3 text-xs">
   <summary className="cursor-pointer font-semibold">Connect OpenRouter</summary>
   <p className="my-2">Use a dedicated $5 lifetime key with no reset, expiring by December 15, 2026. The browser encrypts the key for the pilot VM.</p>
   <div className="flex flex-wrap gap-2"><input className="min-w-0 flex-1 rounded-lg border border-border bg-card px-3 py-2" ref={field} type="password" autoComplete="off" placeholder="OpenRouter pilot key" aria-label="OpenRouter pilot key"/>
    <button type="button" className={primary} disabled={busy} onClick={()=>submit(true)}>Verify and connect</button></div>
  </details>}
  <div className="flex flex-wrap gap-2">{(["result","ar","en"] as const).map(k=><button type="button" key={k} aria-pressed={mode===k} disabled={busy} onClick={()=>{switchTo(k);warn("")}} className={cn(btn,mode===k&&"border-primary bg-primary/10 text-primary")}>{k==="result"?"This recording":k==="ar"?"Arabic example":"English example"}</button>)}</div>
  {demo&&<p className="rounded-lg bg-subtle px-3 py-2 text-xs">Synthetic example · {mode==="ar"?"Trip rescheduling":"Delayed refund"}. This example uses a scripted conversation and is separate from this recording.</p>}
  {!demo&&<div role="group" aria-label="Review type" className="flex flex-wrap gap-1 rounded-xl bg-subtle p-1">
   {[true,false].map(isWhole=><button key={String(isWhole)} type="button" disabled={busy} aria-pressed={whole===isWhole} className={cn("flex-1 rounded-lg px-3 py-2 text-xs font-semibold",whole===isWhole?"bg-card text-primary shadow-sm":"text-muted-fg hover:text-fg")} onClick={()=>{setWhole(isWhole);warn("")}}>
    {isWhole?"Whole conversation":"Agent & customer"}{(isWhole?ai.conversation:ai.result)&&" · Saved"}
   </button>)}
  </div>}
  {demo ? r ? <SampleReview key={mode} base={path.split("/recording-review/")[0]!} lang={mode as "en"|"ar"} result={r}/> :
    <button type="button" className={primary} disabled={!ready||busy} onClick={()=>submit()}>Analyze example</button>
   : whole&&ai.conversation ? <ConversationCard review={ai.conversation} seek={seek}/>
   : !whole&&ai.result ? <Cards r={ai.result} seek={seek}/>
   : <ReviewForm key={String(whole)} ai={ai} whole={whole} busy={busy} ready={ready} seek={seek} send={args=>submit(false,args)}/>}
  {!ready&&<p className="text-xs text-muted-fg">{expired?"The test key has expired.":ai.attempts>=40?"The pilot request limit has been reached.":"Connect OpenRouter to generate a new review."} Saved reviews remain available.</p>}
  {busy&&<p role="status">Waiting for OpenRouter…</p>}
  {error&&<p role="alert" className="text-danger">{error}</p>}
 </section>;
}

function SampleReview({base,lang,result}:{base:string;lang:"ar"|"en";result:Review}){
 const audio=useRef<HTMLAudioElement>(null);
 const [failed,setFailed]=useState(false);
 const seek=(t:number)=>{
  const el=audio.current;
  if(!el)return;
  el.currentTime=t;
  void el.play().catch(()=>setFailed(true));
 };
 return <>
  <div className="flex flex-wrap items-center gap-3 rounded-xl bg-subtle px-3 py-2">
   <span className="flex items-center gap-2 text-xs font-medium"><Headphones size={15}/>Synthetic audio · {lang==="ar"?"Arabic":"English"}</span>
   <audio controls preload="metadata" ref={audio} className="h-10 min-w-0 flex-1" aria-label={lang==="ar"?"Arabic sample audio":"English sample audio"} src={"/api/v1"+base+"/pilot-ai/audio/"+lang} onError={()=>setFailed(true)} onPlaying={()=>setFailed(false)}/>
  </div>
  {failed&&<p role="alert" className="text-xs text-danger">Sample audio unavailable. Check your session and try again.</p>}
  <Cards r={result} seek={seek}/>
 </>;
}

export function ExampleReviews({tid}:{tid:string}){
 const base="/tenants/"+tid;
 const [open,select]=useState<"ar"|"en"|null>(null);
 const examples=useQuery({queryKey:["recording-examples",tid],queryFn:()=>api<{ar?:Review;en?:Review}>(base+"/recording-review/examples"),gcTime:0,retry:false});
 const items=examples.data;
 if(!items?.ar&&!items?.en)return null;
 return <section className="mb-4 space-y-3 rounded-xl border border-border bg-card p-4">
  <div className="flex flex-wrap items-center justify-between gap-2">
   <h2 className="flex items-center gap-2 text-sm font-semibold"><Sparkles size={16} className="text-primary"/>AI call insights</h2>
   <span className="text-xs text-muted-fg">Synthetic test calls · Excluded from call metrics</span>
  </div>
  <div className="grid gap-2 lg:grid-cols-2">
   {(["ar","en"] as const).map(k=>{
    const r=items[k];
    if(!r)return null;
    const name=k==="ar"?"Arabic · Trip change":"English · Refund delay";
    return <button key={k} type="button" aria-expanded={open===k} aria-label={name} className={cn("flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-3 text-start hover:bg-muted",open===k&&"border-primary bg-primary/5")} onClick={()=>select(open===k?null:k)}>
     <span className="flex items-center gap-2 text-sm font-medium"><Headphones size={15}/>{name}</span>
     <span className="flex items-center gap-2"><Mood value={r.initial}/><ArrowRight size={13}/><Mood value={r.final}/></span>
    </button>
   })}
  </div>
  {open&&items[open]?<>
   <p className="text-xs text-muted-fg">Based on the sample script. Select a timestamp to hear the evidence.</p>
   <SampleReview key={open} base={base} lang={open} result={items[open]!}/>
  </>:<p className="text-xs text-muted-fg">Select a sample to hear the call and review the AI findings. For your own approved test call, open Transcript &amp; analysis below.</p>}
 </section>;
}
