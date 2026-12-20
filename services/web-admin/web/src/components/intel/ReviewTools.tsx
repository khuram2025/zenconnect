import {useState} from "react";
import {useQueryClient} from "@tanstack/react-query";
import {toast} from "sonner";
import {post,errorText} from "@/lib/api";
import {svc} from "@/lib/svc";
import {useMe,useTenantId} from "@/lib/session";
import {phase,parties,languageName,type CallRecordData,type Evaluation,type CallRow} from "@/lib/callIntel";
import {Button} from "@/components/ui/button";

function save(name:string,data:string,type:string){
 const link=document.createElement("a");
 link.href=URL.createObjectURL(new Blob([data],{type}));
 link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),3000)
}
export function exportRows(rows:CallRow[]){
 const cell=(v:unknown)=>{const s=String(v??"");return '"'+(/^[\s]*[=+@-]/.test(s)?"'":"")+s.replaceAll('"','""')+'"'};
 const table=[["Recording ID","Call UUID","Started","From","To","Direction","Duration (s)","Talk (s)","Language","Reason","Call summary","Conversation tone","Tone estimated","Quality","Evaluation","Status","Follow-up","Outcome"],
 ...rows.map(c=>[c.id,c.call_id,c.started_at,c.from.number,c.to.number,c.direction,c.duration_seconds,c.talk_seconds,languageName(c.language),c.topic,c.summary,c.mood,c.tone_estimated?"Yes":c.mood?"No":"",c.score?.pct,c.qa_method,phase(c),c.follow_up,c.outcome])];
 save("call-intelligence.csv","\uFEFF"+table.map(r=>r.map(cell).join(",")).join("\r\n"),"text/csv;charset=utf-8")
}
export function ReviewTools({d,tid}:{d:CallRecordData;tid:string}){
 const c=d.call,q=useQueryClient(),me=useMe().data?.user;
 const [busy,setBusy]=useState(false);
 async function run(){
 if(!window.confirm("Analyse this recording with OpenRouter? This uses paid credits and sends the transcript, plus audio if transcription is needed. Draft summaries and automatic scores may be replaced."))return;
 setBusy(true);
 try{await post("/tenants/"+tid+"/call-intelligence/calls/"+c.call_id+"/analyse",{confirm:true});
 await q.invalidateQueries({queryKey:["ci-call",tid,c.call_id]});void q.invalidateQueries({queryKey:["ci-calls",tid]});toast.success("Queued for analysis")}
 catch(err){toast.error(errorText(err))}finally{setBusy(false)}
 }
 const pending=c.processing==="pending";
 const locked=d.summary?.edited||d.summary?.status==="confirmed"||d.quality.some(e=>e.status!=="auto");
 return <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3 text-xs" aria-live="polite">
 <span className="font-semibold">{phase(c)}</span>
 {[["Recording",d.recording.available?"Available":"Unavailable"],["Transcript",c.has_transcript?"Ready":pending?"Processing":"Unavailable"],["Summary",c.summary?c.summary_method==="model"?"AI":c.summary_method==="human"?"Agent":"From transcript":pending?"Processing":"Unavailable"],["QA",c.qa_method==="ai"?"AI":c.qa_method??"Unscored"]].map(([k,v])=><span key={k} className="rounded-md bg-muted px-2 py-1">{k} · <span className="capitalize">{v}</span></span>)}
 <span className="ml-auto text-muted-fg">#{c.id}</span>
 <Button variant="secondary" size="sm" onClick={()=>save("review-"+c.id+".json",JSON.stringify({participants:parties(c),...d},null,2),"application/json")}>Export review</Button>
 {d.can_analyse&&me?.recording_playback_allowed&&!locked&&!pending&&<Button size="sm" disabled={busy} onClick={()=>void run()}>{c.processing==="failed"?"Retry analysis":c.has_transcript?"Reanalyse":"Process recording"}</Button>}
 {c.processing==="failed"&&<p className="w-full text-danger">Analysis failed after {c.attempts} attempts. Check the recording and AI provider before retrying.</p>}
 </div>
}
export function SupervisorReview({e}:{e:Evaluation}){
 const tid=useTenantId(),qc=useQueryClient(),[comment,setComment]=useState(""),[busy,setBusy]=useState(false),[edits,setEdits]=useState<Record<string,string>>({});
 const action=e.status==="disputed"?"resolutions":"reviews";
 if(e.status==="resolved")return <p className="text-xs">Review resolved</p>;
 async function submit(){
 setBusy(true);
 try{
 await svc("conv-intel","tenants/"+tid+"/evaluations/"+e.id+"/"+action,{method:"POST",body:{comment:comment.trim(),overrides:Object.entries(edits).filter(([,v])=>v).map(([criterion_id,value])=>({criterion_id,value}))}});
 await qc.invalidateQueries({queryKey:["ci-call",tid]});void qc.invalidateQueries({queryKey:["ci-calls",tid]});void qc.invalidateQueries({queryKey:["qa-reviews",tid]});setEdits({});setComment("");toast.success("Supervisor review saved")
 }catch(err){toast.error(errorText(err))}finally{setBusy(false)}
 }
 return <details className="mt-3 rounded-lg border border-border p-3 text-xs"><summary className="cursor-pointer font-semibold">Supervisor review & coaching</summary>
 {e.reviewer_note&&<p className="my-2 rounded bg-muted p-2" dir="auto">Last review · {e.reviewer_note}</p>}
 {e.answers.map(a=><label key={a.criterion_id} className="my-2 flex items-center justify-between gap-1">{a.label}
 <select aria-label={"Override "+a.label} className="rounded border border-border bg-card p-1" value={edits[a.criterion_id]??""} onChange={x=>setEdits({...edits,[a.criterion_id]:x.currentTarget.value})}>
 <option value="">Keep {a.value}</option>{(a.scale_max?Array.from({length:a.scale_max+1},(_,i)=>String(i)):["yes","no"]).concat(a.na_allowed?["na"]:[]).map(v=><option key={v} value={v}>{v}</option>)}</select></label>)}
 <textarea placeholder="Feedback for the team" aria-label="Review comment" className="my-2 w-full rounded border border-border bg-background p-2" maxLength={1200} value={comment} onChange={ev=>setComment(ev.target.value)}/>
 <Button size="sm" disabled={!comment.trim()||busy} onClick={()=>void submit()}>{action==="reviews"?"Save review":"Resolve dispute"}</Button>
 </details>
}
