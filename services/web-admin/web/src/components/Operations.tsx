import {pilotScope} from "@/lib/pilot";
import "../pages/workspace.css";
import {useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {Link} from "react-router-dom";
import {Activity,ArrowUpRight,CalendarClock,Download,Headphones,PhoneIncoming,PhoneMissed,RefreshCw,Timer,Users} from "lucide-react";
import {api,errorText,isMissing} from "@/lib/api";
import {tenantPath,useMe} from "@/lib/session";
import {baseline,csvCell,guidance,summary,type Digest,type Signal} from "@/lib/operations";
import {shortDuration} from "@/lib/format";
import {Metric} from "@/components/Insights";
import {Card} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Skeleton} from "@/components/ui/misc";
import {cn} from "@/lib/cn";

const stamp=(d:string)=>new Date(d+"T12:00:00Z").toLocaleDateString("en-GB",{day:"numeric",month:"short",timeZone:"Asia/Riyadh"});
const hour=(n:number)=>String(n).padStart(2,"0")+":00";
const sub="text-xs leading-relaxed text-muted-fg";
const label:Record<string,string>={handoff:"Human assistance",schedule:"Timetable",refund:"Booking or refund",complaint:"Complaint",uncertain:"Unclassified"};
const scopeLabel:Record<string,string>={[pilotScope+"-ar"]:"Pilot · Arabic",[pilotScope+"-en"]:"Pilot · English","8099":"8099 · Practice",internal:"Internal"};

export function Operations({tid,speech=false}:{tid:string;speech?:boolean}){
 const me=useMe().data?.user;
 const q=useQuery({queryKey:["operations",tid,me?.id],queryFn:()=>api<Digest>("/tenants/"+tid+"/recording-review/digest"),
  enabled:!!me,staleTime:30000,refetchInterval:300000,retry:(n,e)=>!isMissing(e)&&n<1,gcTime:0});
 if(isMissing(q.error))return <Card className="p-5 text-sm text-muted-fg">The daily operations digest is not available on this system yet.</Card>;
 if(q.isError)return <Card className="p-5" role="alert">{errorText(q.error)} <Button variant="secondary" onClick={()=>void q.refetch()}>Retry</Button></Card>;
 if(!q.data||!me)return <Skeleton className="h-56"/>;
 const d=q.data;
 const time=new Date(d.created);
 const stale=Date.now()-time.getTime()>900000;
 return <div className="min-w-0 space-y-4">
  <div className="flex flex-wrap items-center justify-between gap-3">
    <div className="flex items-center gap-2"><CalendarClock size={16} className="text-primary"/><span className={sub}>Riyadh · {time.toLocaleString("en-GB",{timeZone:"Asia/Riyadh",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"})} · Updated every 5 min</span></div>
    <Button variant="ghost" size="sm" onClick={()=>void q.refetch()} disabled={q.isFetching}><RefreshCw size={14}/>Refresh</Button>
  </div>
  {stale&&<p role="alert" className="rounded-lg border border-warning/40 p-3">Delayed report. The last update is over 15 minutes old.</p>}
  {speech?<Speech data={d} tid={tid}/>:<Daily data={d} tid={tid} owner={me.id}/>}
 </div>
}

function Daily({data,tid,owner}:{data:Digest;tid:string;owner:string}){
 const [choice,select]=useState("today");
 const [queue,choose]=useState("");
 const [hourly,pick]=useState<number|null>(null);
 const key="zc-brief-v1/"+tid+"/"+owner;
 const [layout,setLayout]=useState<string[]>(()=>{try{const raw=JSON.parse(localStorage.getItem(key)||"null");return Array.isArray(raw)?raw:["traffic","forecast","queues"]}catch{return ["traffic","forecast","queues"]}});
 const [edit,customize]=useState(false);
 const [remembered,remember]=useState(true);
 const day=choice==="yesterday"?data.days[1]:choice==="today"?data.days[0]:choice;
 const rows=data.buckets.filter(r=>!queue||r.queue===queue);
 const chosen=rows.filter(r=>r.day===day);
 const totals=summary(chosen);
 const forecast=baseline(data.days.filter(d=>d<day).slice(0,7),rows);
 const filtered=chosen.filter(r=>hourly===null||r.hr===hourly);
 const table=[...new Set(filtered.map(r=>r.queue))].map(name=>({name,...summary(filtered.filter(r=>r.queue===name))})).sort((a,b)=>b.abandoned-a.abandoned||b.offered-a.offered);
 const max=Math.max(1,...totals.hours);
 const signals=[totals.abandoned>totals.short?(totals.abandoned-totals.short)+" abandons beyond the short-call threshold":null,
 totals.overflow?totals.overflow+" overflows":null,
 totals.max>=120?"Longest wait "+shortDuration(totals.max):null].filter(Boolean);
 function toggle(id:string){
   const next=layout.includes(id)?layout.filter(v=>v!==id):[...layout,id];
   setLayout(next);
   try{localStorage.setItem(key,JSON.stringify(next))}catch{remember(false)}
 }
 function save(){
  const headers=["Queue","Date (Riyadh)","Hour","Offered","Answered","Abandoned","Short abandons","Overflow","Service level (%)","Longest wait (s)"];
  const content=[headers,...table.map(row=>[row.name,day,hourly===null?"All":hour(hourly),row.offered,row.answered,row.abandoned,row.short,row.overflow,row.service,row.max])];
  const url=URL.createObjectURL(new Blob(["\uFEFF"+content.map(line=>line.map(csvCell).join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"}));
  const link=document.createElement("a");link.download="ZenConnect-"+day+".csv";link.href=url;link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
 }
 return <>
  <Card className="p-4">
   <div className="flex flex-wrap items-center justify-between gap-3">
    <div><h2 className="font-semibold">Daily briefing · {stamp(day)}</h2><p className={sub}>14 days of queue activity including pilot tests. Today's figures are provisional.</p></div>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <select className="zc-select" value={choice} aria-label="Briefing date" onChange={e=>{select(e.target.value);pick(null)}}>
        <option value="today">Today</option><option value="yesterday">Yesterday</option>
        {data.days.slice(2).map(d=><option key={d} value={d}>{stamp(d)}</option>)}
      </select>
      <select className="zc-select" value={queue} aria-label="Briefing queue" onChange={e=>{choose(e.target.value);pick(null)}}>
        <option value="">All queues</option>{[...new Set(data.buckets.map(r=>r.queue))].sort().map(v=><option key={v} value={v}>{v.replaceAll("_"," ")}</option>)}
      </select>
      <Button variant="secondary" size="sm" aria-expanded={edit} onClick={()=>customize(!edit)}>Customize</Button>
      <Button size="sm" disabled={!table.length} onClick={save}><Download size={14}/>CSV</Button>
    </div>
   </div>
   {edit&&<div className="mt-3 flex flex-wrap items-center gap-4 border-t pt-3 text-sm">
    {[["traffic","Hourly traffic"],["forecast","Demand estimate"],["queues","Queue results"]].map(([id,text])=><label key={id} className="inline-flex items-center gap-2"><input type="checkbox" checked={layout.includes(id)} onChange={()=>{toggle(id);if(id==="traffic")pick(null)}}/>{text}</label>)}
    <span className={sub}>{remembered?"Layout saved in this browser":"Applies to this session only"}</span>
   </div>}
  </Card>
  <div className="zc-metrics">
    <Metric icon={PhoneIncoming} label="Offered" value={totals.offered} note={totals.answered+" answered"}/>
    <Metric icon={PhoneMissed} label="Abandoned" value={totals.abandoned} tone="rose" note={totals.short+" short abandons"}/>
    <Metric icon={Activity} label="Service level" tone="teal" value={totals.service===null?"—":totals.service+"%"} note="Short abandons excluded"/>
    <Metric icon={Timer} label="Longest wait" value={totals.offered?shortDuration(totals.max):"—"} tone="violet" note={totals.overflow+" overflowed"}/>
  </div>
  {!totals.offered?<Card className="p-6 text-center text-muted-fg">No queue traffic recorded for this selection.</Card>:<>
   <div className="desk-strip"><div><b>{signals.length?"Review queue performance":"No long waits, overflows or extended abandons"}</b>
    <p>{signals.length?signals.join(" · "):"Wait alert threshold is two minutes."}</p></div>
    <Link className="zc-link" to={tenantPath(tid,"wallboard")}>Check live coverage <ArrowUpRight size={15}/></Link>
   </div>
   {layout.includes("traffic")&&<Card className="p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="font-semibold">Hourly traffic</h3><p className={sub}>Select an hour to filter the queue table and CSV. Daily metrics stay fixed.</p></div>
    <b className="text-sm text-primary">Peak · {hour(totals.peak!)} · {max} offered</b></div>
    <div className="mt-4 grid grid-cols-12 gap-1 lg:grid-cols-[repeat(24,minmax(0,1fr))]">
     {totals.hours.map((n,i)=><button type="button" key={i} disabled={!n} aria-label={hour(i)+" · "+n+" offered"} aria-pressed={hourly===i} onClick={()=>pick(hourly===i?null:i)} className={cn("flex min-w-0 flex-col items-center gap-1 rounded-md py-1 text-[11px] tabular",hourly===i?"bg-primary/15 text-primary":n?"hover:bg-muted":"text-muted-fg")}>
       <b>{n||"·"}</b><span className="flex h-20 w-2/3 items-end border-b"><i className={cn("w-full rounded-t",i===totals.peak?"bg-teal-500":"bg-blue-500")} style={{height:100*n/max+"%"}}/></span>{hour(i).slice(0,2)}
     </button>)}
    </div>
   </Card>}
   {hourly!==null&&<button onClick={()=>pick(null)} className="zc-link">Filtered to {hour(hourly)} · Show all hours</button>}
  </>}
  {layout.includes("forecast")&&<Card className="flex flex-wrap items-center justify-between gap-3 p-5">
    <div><h3 className="font-semibold">Demand estimate</h3><p className={sub}>Mean of active days in the previous seven calendar days. Test traffic affects this estimate.</p></div>
    {forecast?<div><b className="text-xl">{forecast.expected} offers / day</b><p className={sub}>Typical peak {hour(forecast.peak)} · {forecast.n} active days</p></div>:<p className="text-sm text-muted-fg">Needs at least 3 earlier active days.</p>}
  </Card>}
  {layout.includes("queues")&&!!table.length&&<Card className="min-w-0 overflow-hidden">
   <div className="p-4"><h3 className="font-semibold">Queue results · {hourly===null?"All hours":hour(hourly)}</h3><p className={sub}>Highest abandonment count first. Select a queue to focus the briefing.</p></div>
   <div className="overflow-auto"><table className="w-full whitespace-nowrap text-right text-sm tabular">
    <thead className="bg-muted text-xs"><tr>{["Queue","Offered","Answered","Abandoned","Overflow","Service level","Longest wait"].map(x=><th className="px-4 py-3 first:text-left" key={x}>{x}</th>)}</tr></thead>
    <tbody>{table.map(r=><tr className="border-t hover:bg-subtle" key={r.name}><td className="px-4 py-3 text-left"><button className="font-medium text-primary" onClick={()=>{choose(queue?"":r.name);pick(null)}}>{r.name.replaceAll("_"," ")}</button></td>
    {[r.offered,r.answered,r.abandoned,r.overflow,r.service===null?"—":r.service+"%",shortDuration(r.max)].map((v,i)=><td key={i} className="px-4 py-3">{v}</td>)}</tr>)}</tbody>
   </table></div>
  </Card>}
 </>
}

function Speech({data,tid}:{data:Digest;tid:string}){
 const [scope,select]=useState("all");
 const [tests,include]=useState(false);
 if(!data.signals)return <Card className="p-5">Recording trends require pilot owner playback access.</Card>;
 const calls=data.signals.filter(r=>(scope==="all"||scope===r.scope)&&(tests||!r.lab));
 const drafts=calls.filter(x=>x.status==="draft");
 const count=(cue:string,rows:Signal[]=drafts)=>rows.filter(s=>s.cues.includes(cue)).length;
 const topics=Object.keys(label).map(id=>({id,total:drafts.filter(s=>s.intents.includes(id)||(id==="uncertain"&&!s.intents.length)).length})).sort((a,b)=>b.total-a.total);
 const primary=topics[0];
 const signalDays=data.days.slice(0,7).reverse();
 return <>
   <Card className="p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
     <div><h2 className="font-semibold">Recording trends · Last 7 days</h2><p className={sub}>Local drafts from eligible recordings. Internal calls and practice queues may include testing.</p></div>
     <div className="flex flex-wrap items-center gap-3 text-sm">
      <label className="flex items-center gap-2"><input checked={tests} type="checkbox" onChange={e=>include(e.target.checked)}/>Include 1097 test calls</label>
      <select className="zc-select" aria-label="Recording source" value={scope} onChange={e=>select(e.target.value)}><option value="all">All sources</option>{Object.entries(scopeLabel).map(([key,name])=><option key={key} value={key}>{name}</option>)}</select>
     </div>
    </div>
   </Card>
   <div className="zc-metrics">
    <Metric icon={Headphones} label="Recordings" value={calls.length} note={drafts.length+" transcribed"}/>
    <Metric icon={Users} label="Human assistance" value={topics.find(t=>t.id==="handoff")!.total} note="Requests in transcripts" tone="violet"/>
    <Metric icon={PhoneMissed} label="Possible concern" value={count("concern")} note="Review the audio" tone="rose"/>
    <Metric icon={Activity} label="Follow-up language" value={count("followup")} note="Verify commitments" tone="teal"/>
   </div>
   <div className="grid gap-4 lg:grid-cols-2">
    <Card className="p-5"><h3 className="font-semibold">Reasons for calling</h3>
     <p className={sub}>A transcript may include multiple topics.</p>
     {topics.map(t=><div key={t.id} className="mt-4"><div className="mb-1.5 flex justify-between text-sm"><span>{label[t.id]}</span><b>{t.total}</b></div><div className="h-2 rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{width:100*t.total/Math.max(1,drafts.length)+"%"}}/></div></div>)}
    </Card>
    <Card className="min-w-0 p-5"><h3 className="font-semibold">Sentiment cues</h3><p className={sub}>Spoken cues per recording. Silence and missing cues do not imply satisfaction. These are not survey scores.</p>
     <div className="mt-4 overflow-auto"><table className="w-full whitespace-nowrap text-right text-sm tabular"><thead className="text-xs text-muted-fg"><tr><th className="text-left">Day</th><th>Drafts</th><th>Concern</th><th>Thanks</th><th>Follow-up</th></tr></thead>
      <tbody>{signalDays.map(day=>{
       const rows=drafts.filter(s=>s.day===day);
       return <tr key={day} className="border-b"><td className="py-2 text-left">{stamp(day)}</td><td>{rows.length}</td>{["concern","thanks","followup"].map(cue=><td key={cue} className={count(cue,rows)?"font-bold text-primary":"text-muted-fg"}>{rows.length?count(cue,rows):"—"}</td>)}</tr>
      })}</tbody>
     </table></div>
    </Card>
   </div>
   <Card className="flex flex-wrap items-center justify-between gap-3 p-5">
    <div><h3 className="font-semibold">{drafts.length?"Coaching focus · "+label[primary.id]:"No eligible drafts in this view"}</h3>
    {drafts.length>0&&<><p className="mt-2 text-sm">{guidance[primary.id][0]}</p><p lang="ar" dir="rtl" className="mt-2 text-sm">{guidance[primary.id][1]}</p></>}
    <p className={sub+" mt-2"}>{drafts.filter(s=>s.partial).length} limited drafts. Check the original recording before drawing conclusions.</p></div>
    <Link className="zc-action solid" to={tenantPath(tid,"calls?view=recordings")}>Review recordings <ArrowUpRight size={16}/></Link>
   </Card>
 </>
}
