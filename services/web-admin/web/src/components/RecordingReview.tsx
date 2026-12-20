import {pilotScope} from "@/lib/pilot";
import {LocalReview,type AutoReview} from "./LocalReview";
import {AiCallReview,type AiState} from "./AiCallReview";
import { useQuery } from "@tanstack/react-query";
import { AudioLines, Clock3, FileText, Play, Search } from "lucide-react";
import { useState } from "react";
import { api, errorText, isMissing } from "@/lib/api";
import { duration } from "@/lib/format";
import { cn } from "@/lib/cn";

type Segment={channel:number;start:number;end:number;text:string};
type Result={automatic?:AutoReview;ai?:AiState;status:string;scope:string;seconds:number;active:number[];quiet:number;overlap:number;peaks:number[][];segments:Segment[]};
const messages:Record<string,string>={
  waiting:"Queued for local transcription. This panel updates automatically.",
  running:"Whisper is processing this recording on the pilot VM. You can keep listening.",
  short:"This recording is shorter than three seconds.",
  quiet:"No sustained audio was detected. Check the recording and the microphone.",
  unclear:"The local speech model found no reliable words. Please check the audio.",
  failed:"Transcription did not finish. Audio playback is still available.",
  unavailable:"No local transcript for this call. The pilot covers consented AI receptionist calls to the pilot line, recent calls between 1001 and 1002, and 1002 to queue 8099 answered by 1001. Processing may take a few minutes."
};
const topics:[string,RegExp][]=[
  ["Refund",/refund|reimbursement|استرجاع|استرداد/i],
  ["Booking",/book(ing)?|reservation|حجز/i],
  ["Ticket",/ticket|تذكر[هة]|تذاكر/i],
  ["Schedule",/schedule|departure|موعد|مواعيد/i],
  ["Complaint",/complain|شكوى|شكوي/i],
  ["Follow-up",/call back|follow.up|تواصل|اتصال/i]
];
export function RecordingReview({tid,id,now,seek}:{tid:string;id:string;now:number;seek:(s:number)=>void}){
 const [search,setSearch]=useState("");
 const [side,filter]=useState(0);
 const q=useQuery({queryKey:["recording-review",tid,id],queryFn:()=>api<Result>("/tenants/"+tid+"/recording-review/"+id),
   retry:false,gcTime:0,refetchInterval:q=>["waiting","running"].includes(q.state.data?.status??"")?12000:false});
 const d=q.data;
 if(isMissing(q.error))return null;
 if(q.error)return <p className="p-3 text-sm text-danger" role="alert">{errorText(q.error)} <button className="underline" onClick={()=>q.refetch()}>Retry</button></p>;
 if(!d)return <p className="p-3 text-sm">Checking for a local transcript…</p>;
 if(d.status==="unavailable")return <p className="rounded-lg border border-border p-4 text-sm text-muted-fg">{messages.unavailable} <button className="underline" onClick={()=>q.refetch()}>Check again</button></p>;
 const phone=d.scope===(pilotScope+"-ar")||d.scope===(pilotScope+"-en");
 const who=(c:number)=>phone?(c===1?"Caller":"Receptionist / agent"):d.ai?.result?.agent?(c===d.ai.result.agent?"Agent":"Customer"):(c===1?"Speaker A":"Speaker B");
 const combined=(d.peaks[0]??[]).map((v,i)=>Math.max(v,d.peaks[1]?.[i]??0));
 const track=side?(d.peaks[side-1]??[]):combined;
 const active=side?d.active[side-1]:Math.max(0,d.seconds-d.quiet);
 const lines=d.segments.filter(s=>(!side||s.channel===side)&&s.text.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())).sort((a,b)=>a.start-b.start);
 const matched=topics.map(([name,pattern])=>({name,line:d.segments.find(s=>pattern.test(s.text))})).filter(x=>x.line);
 const weak=d.active.findIndex(t=>t<Math.min(1,d.seconds*.05));
 return <>{d.automatic&&<LocalReview review={d.automatic} lines={d.segments} seek={seek}/>}<div className="grid min-w-0 gap-3 lg:grid-cols-[1.3fr_1fr]">
   <section className="min-w-0 rounded-xl border border-border bg-card">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
     <h3 className="flex items-center gap-2 text-sm font-semibold"><FileText size={16}/>Conversation transcript</h3>
     <span className="text-xs text-muted-fg">Local Whisper · {phone?(d.scope===(pilotScope+"-ar")?"Pilot · Arabic":"Pilot · English"):d.scope==="8099"?"Queue 8099":"Internal call"}</span>
    </div>
    {d.status!=="draft"?<p role="status" className="p-4 text-sm text-muted-fg">{messages[d.status]??"Transcript unavailable."}</p>:<>
     <div className="px-4 pt-3">
      <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label="Transcript filter">
       {[0,1,2].map(c=><button type="button" key={c} aria-pressed={side===c} onClick={()=>filter(c)} className={cn("rounded-full border px-3 py-1.5 text-xs font-medium",side===c?"border-primary/40 bg-primary/10 text-primary":"border-border hover:bg-subtle")}>{c===0?"Conversation":who(c)}</button>)}
      </div>
      <p className="mb-2 text-xs text-muted-fg">{phone?"Draft · Automated prompts are omitted. Select a line to check the audio.":"Unverified draft · Select a line to hear it. Check names and numbers against the audio."}</p>
      <label className="flex items-center gap-2 rounded-lg border border-border px-3 py-2"><Search size={14}/><input aria-label="Find words in transcript" className="min-w-0 flex-1 bg-transparent text-sm outline-none" placeholder="Find words in transcript" value={search} onChange={e=>setSearch(e.target.value)}/></label>
     </div>
     <div className="max-h-80 space-y-1 overflow-y-auto p-3">
       {lines.map((s,i)=><button key={i} type="button" onClick={()=>seek(s.start)} className={cn("block w-full rounded-lg p-2 text-left hover:bg-muted",now>=s.start&&now<s.end&&"bg-primary/10 ring-1 ring-inset ring-primary/30")}>
         <span className={cn("flex items-center gap-2 text-xs font-medium",s.channel===1?"text-primary":"text-info")}><Play size={12}/>{duration(Math.floor(s.start))} · {who(s.channel)}</span>
         <span dir="auto" className="mt-1 block break-words text-start text-sm leading-relaxed">{s.text}</span>
       </button>)}
       {!lines.length&&<p className="p-3 text-xs text-muted-fg">No speech matches this filter</p>}
     </div>
    </>}
   </section>
   <section className="min-w-0 rounded-xl border border-border bg-card p-4 text-sm">
    <h3 className="flex items-center gap-2 font-semibold"><AudioLines size={16}/>Audio analysis</h3>
    <p className="mt-1 text-xs text-muted-fg">Select a point to hear the full recording. Filters change the transcript and waveform only.</p>
    <div className="mt-4">
     <div className="mb-1 flex justify-between text-xs"><span>{side?who(side):"Combined signal"}</span><span className="font-medium tabular-nums">{active?.toFixed(1)}s active</span></div>
     <div className="relative flex h-10 items-center gap-px overflow-hidden rounded bg-subtle px-1">
      {track.map((p,j)=><span key={j} className={cn("flex-1 rounded-sm",side===2?"bg-info":"bg-primary")} style={{height:Math.max(2,Math.min(98,Math.sqrt(p)*2))+"%",opacity:j/track.length>now/d.seconds?.5:1}}/>)}
      <input type="range" className="absolute inset-0 h-full w-full cursor-pointer opacity-0" min={0} max={d.seconds} step={0.2} value={Math.max(0,now)} aria-label="Seek recording waveform" onChange={e=>seek(+e.target.value)}/>
     </div>
    </div>
    <div className="mt-4 space-y-2">{d.active.map((t,i)=><div key={i}>
     <div className="mb-1 flex justify-between text-xs"><span>{who(i+1)}</span><span className="tabular-nums">{t}s active</span></div>
     <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full",i?"bg-info":"bg-primary")} style={{width:Math.min(100,100*t/Math.max(.1,d.seconds))+"%"}}/></div>
    </div>)}</div>
    <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
     {[["Quiet",d.quiet],["Both active",d.overlap]].map(([name,seconds])=><div key={name} className="rounded-lg bg-subtle p-3"><span className="flex items-center gap-1 text-muted-fg"><Clock3 size={12}/>{name}</span><strong className="mt-1 block text-base">{seconds}s</strong></div>)}
    </div>
    {weak>=0&&<p className="mt-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">Very little signal for {who(weak+1)}. One side of the conversation may be missing.</p>}
    {matched.length>0&&<div className="mt-4"><h4 className="mb-2 text-xs font-semibold">Topics found by keyword</h4><div className="flex flex-wrap gap-2">{matched.map(({name,line})=><button key={name} className="rounded-full border border-border px-3 py-1 text-xs hover:bg-muted" onClick={()=>seek(line!.start)}>{name} · {duration(Math.floor(line!.start))}</button>)}</div></div>}
   </section>
 </div>
 {d.ai&&<AiCallReview key={id+d.ai.revision} ai={d.ai} seek={seek} path={"/tenants/"+tid+"/recording-review/"+id} refresh={()=>q.refetch()}/>}
 </>;
}
