import {pilotPrefix} from "@/lib/pilot";
import {useEffect,useRef,useState} from "react";
import {Link} from "react-router-dom";
import {post} from "@/lib/api";
import {useCallsWith,STATUS_LABEL} from "@/lib/call-history";
import {tenantPath} from "@/lib/session";
import {relative,shortDuration} from "@/lib/format";
import {guidance} from "@/lib/operations";
import {Button} from "@/components/ui/button";

type Excerpt={state:"unavailable"|"busy"|"quiet"|"excerpt"|"privacy";intent?:string;text?:string;start?:number;end?:number;language?:string;gap?:boolean};
type Mode="once"|"start"|"live";

export function CallerExcerpt({tid,id}:{tid:string;id:string}){
 const [mode,setMode]=useState<Mode|null>(null);
 const [lines,setLines]=useState<Excerpt[]>([]);
 const [status,setStatus]=useState("");
 const generation=useRef(0);
 const live=mode==="start"||mode==="live";
 const latest=lines.at(-1);
 const hint=guidance[latest?.intent??"uncertain"]??guidance.uncertain;
 function stop(message:string){
  generation.current++;
  setMode(null);
  setLines([]);
  setStatus(message);
 }
 useEffect(()=>{
  function hide(){stop("Captions cleared. Start again when ready.")}
  function visibility(){if(document.hidden)hide()}
  document.addEventListener("visibilitychange",visibility);
  window.addEventListener("pagehide",hide);
  return ()=>{
   generation.current++;
   document.removeEventListener("visibilitychange",visibility);
   window.removeEventListener("pagehide",hide);
  };
 },[tid,id]);
 useEffect(()=>{
  if(!mode)return;
  const version=++generation.current;
  let timer:number|undefined;
  async function read(next:Mode){
   if(document.hidden||version!==generation.current)return;
   const sent=performance.now();
   try{
    const d=await post<Excerpt>("/tenants/"+tid+"/recording-review/assist/"+id,{mode:next});
    if(version!==generation.current||document.hidden)return;
    if(d.state==="privacy"){stop("Possible recording objection. Confirm with the caller and follow the recording policy immediately. Stopping captions does not stop recording.");return}
    if(d.state==="unavailable"){stop("Captions unavailable. Check the call assignment, recording and consent.");return}
    if(d.state==="excerpt"&&d.text){
     setLines(prev=>[...prev.slice(-7),d]);
     setStatus("");
    }else if(d.state==="busy"){
     setStatus(next==="once"?"Speech processing is busy. Try again shortly.":"Speech processing is busy. Retrying automatically…");
    }else{
     setStatus("No clear speech in this interval.");
     if(d.gap)setLines([]);
    }
    if(next==="once"){setMode(null);return}
    timer=window.setTimeout(()=>read(d.state==="busy"?next:"live"),Math.max(1000,8500-(performance.now()-sent)));
   }catch{
    if(version===generation.current)stop("Couldn’t refresh captions. Check your connection and try again.");
   }
  }
  void read(mode);
  return ()=>{generation.current++;window.clearTimeout(timer)};
 },[mode,tid,id]);
 function begin(next:Mode){
  setLines([]);
  setStatus("Checking assignment and audio…");
  setMode(next);
 }
 return <section aria-label="Caller captions" className="space-y-3 rounded-xl border bg-subtle p-4 text-sm">
  <div className="flex flex-wrap items-center justify-between gap-2">
   <h3 className="flex items-center gap-2 font-semibold">
    {live&&<span className="size-2 rounded-full bg-emerald-500"/>}
    {live?"Live caller captions":"Caller captions"}
   </h3>
   <div className="flex flex-wrap gap-2">
    {live?<Button size="sm" variant="secondary" onClick={()=>stop("Captions stopped and cleared.")}>Stop and clear</Button>:<>
     <Button size="sm" variant="secondary" disabled={!!mode} onClick={()=>begin("once")}>{mode?"Transcribing…":"Transcribe last 6s"}</Button>
     <Button size="sm" disabled={!!mode} onClick={()=>begin("start")}>Start live captions</Button>
    </>}
   </div>
  </div>
  <p className="text-xs leading-relaxed text-muted-fg">{live?"Local draft · Updates about every 9 seconds. Switching tabs clears captions.":"Consented pilot calls · Queues 8003–8007. Use a single excerpt for a closer listen, or follow the caller in live drafts."}</p>
  <div role="log" aria-label="Recent caller speech" aria-relevant="additions" className="space-y-2">
   {lines.map((line,i)=><div key={line.end} className={i===lines.length-1?"rounded-lg border bg-card p-3":"text-muted-fg"}>
    {line.gap&&<p className="text-xs font-medium">Some speech was missed before this draft.</p>}
    <span className="text-xs text-muted-fg">Draft · {shortDuration(line.end??0)} into recording</span>
    <p className="break-words" dir="auto" lang={line.language}>{line.text}</p>
   </div>)}
  </div>
  {status&&<p role="status" className="text-xs font-medium">{status}</p>}
  {latest&&<div className="space-y-1 border-t pt-2">
   <b className="text-xs text-primary">Suggested next step · Verify with caller</b>
   <p>{hint[0]}</p><p lang="ar" dir="rtl">{hint[1]}</p>
  </div>}
 </section>
}

export function ContactHistory({tid,number}:{tid:string;number:string}){
 const value=number.trim();
 // The pilot's three shared trunk numbers stand for many callers. Other sites have no such numbers.
 const shared=!!pilotPrefix && [0,1,2].some(n=>value.endsWith(pilotPrefix.slice(1)+n));
 const valid=/^\+?\d{3,16}$/.test(value) && !shared;
 const past=useCallsWith(tid,valid?value:null,4);
 return <div className="border-t pt-3">
  <b>Previous calls on your extension</b>
  {!valid?<p className="mt-2 text-muted-fg">{shared?"No distinct caller number supplied. Shared trunk history is hidden.":"No caller number on this call."}</p>:past.isError?<p>History unavailable</p>:past.isLoading?<p>Checking call history…</p>:!past.data?.items?.length?<p className="mt-1 text-muted-fg">No previous calls with this number.</p>:past.data.items.map(c=><div key={c.id} className="flex justify-between gap-2 border-b py-2 text-xs"><span>{STATUS_LABEL[c.status]}</span><span>{relative(c.started_at)}</span></div>)}
  <Link className="zc-link mt-2" to={tenantPath(tid,"phone?tab=calls")}>My call history</Link>
 </div>
}

export function Guide({queue=""}:{queue?:string}){
 const [topic,setTopic]=useState(/complaint|800[58]/i.test(queue)?"complaint":/reserv|800[36]/i.test(queue)?"schedule":"handoff");
 return <section className="space-y-2 rounded-xl border border-primary/15 bg-primary/5 p-3 text-[13px]">
  <div className="flex flex-wrap items-center justify-between gap-2"><b>Call guide</b>
   <select className="zc-select" aria-label="Request type" value={topic} onChange={e=>setTopic(e.target.value)}>
    <option value="handoff">Handoff</option><option value="schedule">Timetable</option><option value="refund">Booking or refund</option><option value="complaint">Complaint</option>
   </select></div>
  <p>{guidance[topic][0]}</p><p lang="ar" dir="rtl">{guidance[topic][1]}</p>
  <p className="text-xs text-muted-fg">Pilot prompts only. Check DS policy before committing to an action.</p>
 </section>
}
