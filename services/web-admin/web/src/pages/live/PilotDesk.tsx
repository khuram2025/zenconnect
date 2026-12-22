import {useQuery} from "@tanstack/react-query";
import {api} from "@/lib/api";
import type {AgentProfile} from "@/pages/PhonePage";
import {useState} from "react";
import {Link, useLocation, useSearchParams} from "react-router-dom";
import {Activity, ArrowRight, Check, Clock3, Headphones, Languages, LockKeyhole, PhoneIncoming, PhoneMissed, Search, Users} from "lucide-react";
import {Card,CardBody,CardHeader} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {PageHeader} from "@/components/ui/misc";
import {LiveIndicator,StateChip} from "@/components/live";
import {CallVolume,Metric,RatioRing} from "@/components/Insights";
import {shortDuration} from "@/lib/format";
import {queueTotals} from "@/lib/insights";
import {useLive} from "@/lib/live";
import {agentLabel,queueCount,advance,displayQueue,sampleCalls,type Step} from "@/lib/pilot";

type Feed=ReturnType<typeof useLive>;
const roles=["IP phone","Agent","Supervisor","Manager"] as const;
type Perspective=typeof roles[number];

export function PilotDesk({tid,extension,name}:{tid:string;extension:string|null;name:string}){
  const feed=useLive(tid);
  const loc=useLocation();
  const profile=useQuery({queryKey:["agent-profile",tid],queryFn:()=>api<AgentProfile>("/tenants/"+tid+"/agent/profile"),retry:false,refetchInterval:30000});
  const [params,setParams]=useSearchParams();
  const examples=params.get("tab")==="practice";
  const phone=loc.pathname==="/phone"&&!params.has("tab");
  const [role,setRole]=useState<Perspective>("Agent");
  return <div className="zc-home zc-pilot mx-auto max-w-[1480px] px-6 py-7">
    <PageHeader title={examples?"Role practice":phone?"My extension":loc.pathname==="/phone"?"Contact center overview":"Agent desktop"}
      description={examples?"Synthetic calls only. Changing the view leaves your permissions and live queues unchanged.":name+(extension?" · Extension "+extension:"")+" · DS contact center"}
      actions={<button type="button" onClick={()=>setParams(examples?{}:{tab:"practice"})} className="zc-action solid">{examples?<Activity size={16}/>:<Headphones size={16}/>}{examples?"Back to workspace":"Practice with test calls"}<ArrowRight size={14}/></button>}/>
    {!examples&&phone&&<Card className="mb-5"><CardHeader title="Phone and queue assignments" description="Find contacts and view call history in Phone & people."/><CardBody><div className="flex flex-wrap gap-2">{profile.data?.queues?.map(q=><span key={q.id} className="rounded-lg bg-muted px-3 py-2 text-[13px]">{displayQueue(q.display_name||q.name)} {q.number}</span>)}{!profile.data?.queues?.length&&(profile.isPending?"Checking assignments…":profile.isError||profile.data?.queues_unavailable?"Assignments unavailable":"No queues assigned")}</div></CardBody></Card>}
    {examples?<><div className="zc-viewtabs" aria-label="Sample views">{roles.map(r=><button key={r} aria-pressed={role===r} onClick={()=>setRole(r)}>{r}</button>)}</div>
      <Practice role={role}/></>:<QueueDesk feed={feed} extension={extension} profile={profile.data}/>}
  </div>
}

function QueueDesk({feed,extension,profile}:{feed:Feed;extension:string|null;profile?:AgentProfile}){
  const [lang,setLang]=useState("");
  const [search,setSearch]=useState("");
  const {live,status,simulated,lag}=feed;
  if(!live) return <div role="status" className="zc-card border bg-card p-6">{status==="reconnecting"?"Queue feed unavailable. Reconnecting…":"Connecting to the queues…"}</div>;
  const queues=[...live.queues.values()].sort((a,b)=>b.waiting-a.waiting||b.offered-a.offered||a.name.localeCompare(b.name));
  const shown=queues.filter(q=>(!lang||q.name.toLowerCase().startsWith(lang))&&displayQueue(q.name).toLowerCase().includes(search.trim().toLowerCase()));
  const totals=queueTotals(shown);
  const agents=[...live.agents.values()];
  const agent=extension?live.agents.get(extension):null;
  return <>
    <div className="mb-4 flex flex-wrap items-center gap-3 text-[13px] text-muted-fg">
      <LiveIndicator status={status} simulated={simulated} lag={lag}/>
      <span>{status==="live"?"Queue feed connected":"Showing the last known queue state"}</span>
      <div className="ml-auto flex items-center gap-2">Agent status {profile?.eligible===false?"No agent profile":profile?.agent?.enabled===false?"Disabled":agent?<StateChip state={agent.state} reason={agent.reason}/>:<span className="rounded-full bg-muted px-3 py-1 font-medium text-fg">{agentLabel(profile?.agent?.state)}</span>}</div>
    </div>
    <div className="zc-metrics">
      <Metric icon={Headphones} label="Waiting" value={totals.waiting} note={queueCount(shown.length)+" in view"} tone="amber"/>
      <Metric icon={PhoneIncoming} label="Answered" value={totals.answered} note={totals.offered+" offered"} tone="teal"/>
      <Metric icon={PhoneMissed} label="Abandoned" value={totals.abandoned} tone="rose" note="Selected queues"/>
      <Metric icon={Users} label="Available agents" value={agents.filter(a=>a.state==="available").length} note={agents.length+" on roster · all queues"} tone="violet"/>
    </div>
    <div className="zc-twocol">
      <Card>
        <CardHeader title="Queue activity" description="Today · busiest queues first"/>
        <CardBody>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <label className="zc-find" style={{flex:"1 1 180px",marginBottom:0}}><Search size={16}/><input aria-label="Search queues" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Find a queue"/></label>
            <select className="zc-select" aria-label="Queue language" value={lang} onChange={e=>setLang(e.target.value)}><option value="">All languages</option><option value="arabic">Arabic</option><option value="english">English</option></select>
          </div>
          {shown.map(q=><div className="zc-queue-row" key={q.id||q.name}><span className="zc-queue-icon"><Languages size={17}/></span>
            <div className="min-w-0 flex-1"><strong>{/^qa_ds_practice$/i.test(q.name)?"QA DS Practice":displayQueue(q.name)}</strong>{/^qa_ds_practice$/i.test(q.name)&&<span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">Test</span>}<div className="mt-1 text-xs text-muted-fg">{q.answered} answered · {q.abandoned} abandoned{q.service_level_pct==null?"":" · SLA "+q.service_level_pct.toFixed(1)+"%"}</div></div>
            <span className={"rounded-lg px-2.5 py-1 text-xs font-medium "+(q.waiting?"bg-warning/10 text-warning":"bg-muted text-muted-fg")}>{q.waiting} waiting</span></div>)}
          {!shown.length&&<div className="p-6 text-center text-muted-fg">{queues.length?"No matching queues":"No queue data yet"}</div>}
        </CardBody>
      </Card>
      <div className="space-y-4">
        <Card><CardHeader title="Browser phone" action={<LockKeyhole size={18} className="text-muted-fg"/>}/>
          <CardBody><p className="text-[13px] leading-relaxed text-muted-fg">Open the dial pad to call another extension. Queue calls are managed on Agent desktop.</p>
          {profile?.agent&&<div className="mt-3 text-sm"><b>{profile.agent.answered_today}</b> answered today · {profile.queues_unavailable?"Assignments unavailable":queueCount(profile.queues?.length??0)+" assigned"}</div>}
          {profile?.queues?.map(q=><div key={q.id} className="mt-2 flex items-center justify-between rounded-lg border px-3 py-2 text-[13px]"><span>{displayQueue(q.display_name||q.name)}</span><b className="tabular">{q.number}</b></div>)}
          <div className="mt-4 flex items-center gap-2 rounded-lg bg-subtle p-3 text-[13px]"><span className="h-2 w-2 rounded-full bg-amber-500"/>Internal calls</div></CardBody></Card>
        <Card><CardHeader title="Selected queues" description="Completed calls only"/><CardBody>
          {totals.rate==null?<div className="py-5 text-center text-[13px] text-muted-fg">No completed calls in this selection.</div>:<RatioRing label="Answered" rate={totals.rate}/>}
          <div className="zc-contact"><Clock3 size={16}/>Average handle time<b className="ml-auto">{totals.aht==null?"—":shortDuration(totals.aht)}</b></div>
          <Link className="zc-link" to="/agent?tab=practice">Explore sample calls <ArrowRight size={14}/></Link>
        </CardBody></Card>
      </div>
    </div>
  </>
}

function Practice({role}:{role:Perspective}) {
 const [filter,setFilter]=useState("All");
 const [language,setLanguage]=useState("");
 const [selected,select]=useState("");
 const [query,setQuery]=useState("");
 const data=sampleCalls.filter(r=>(!language||language===r.language)&&(filter==="All"||r.result===filter)&&r.peer.toLowerCase().includes(query.trim().toLowerCase()));
 const answered=data.filter(r=>r.seconds);
 const talk=data.reduce((n,r)=>n+r.seconds,0);
 const missed=data.filter(r=>r.result==="Missed").length;
 const active=data.find(r=>r.peer===selected);
 const rate=data.length?Math.round(100*answered.length/data.length):null;
 const hours=Array.from({length:24},(_,hour)=>({hour,calls:data.filter(r=>Math.floor(r.minute/60)===hour).length}));
 return <>
   <div className="mb-4 flex flex-wrap items-center gap-2 text-[13px]">
     <span className="mr-auto rounded-md bg-warning/10 px-3 py-2 font-medium text-warning">QA-DS · 12 Dec 2026 · Sample data</span>
     <label className="zc-find" style={{width:160,marginBottom:0}}><Search size={15}/><input aria-label="Search samples" placeholder="Find QA-DS ID" value={query} onChange={e=>setQuery(e.target.value)}/></label>
     <select className="zc-select" aria-label="Sample language" value={language} onChange={e=>setLanguage(e.target.value)}><option value="">All languages</option><option>Arabic</option><option>English</option></select>
     <select className="zc-select" aria-label="Sample outcome" value={filter} onChange={e=>setFilter(e.target.value)}>{["All","Answered","Missed","No answer"].map(s=><option key={s} value={s}>{s==="All"?"All outcomes":s}</option>)}</select>
     <button className="zc-link px-2" onClick={()=>{setFilter("All");setLanguage("");setQuery("");select("")}}>Reset filters</button>
   </div>
   <div className="zc-metrics">
    <Metric label="Sample calls" icon={Headphones} value={data.length} note={data.filter(x=>x.direction==="Incoming").length+" incoming"}/>
    <Metric label="Answered" icon={PhoneIncoming} value={answered.length} tone="teal" note={rate==null?"No calls":rate+"% answer rate"}/>
    <Metric label="Missed incoming" icon={PhoneMissed} value={missed} tone="rose" note={data.length-answered.length-missed+" unanswered outgoing"}/>
    <Metric label="Total talk time" icon={Clock3} value={shortDuration(talk)} tone="violet" note={answered.length?shortDuration(Math.round(talk/answered.length))+" average":"No answered calls"}/>
   </div>
   {role==="Manager"&&<div className="zc-twocol mb-5"><Card><CardHeader title="Sample volume by hour" description="Riyadh time"/><CardBody><CallVolume hours={hours}/></CardBody></Card><Card><CardHeader title="Answer rate"/><CardBody><RatioRing rate={rate} label="Answered"/></CardBody></Card></div>}
   {role==="Supervisor"&&<Card className="mb-5"><CardHeader title="Language breakdown" description="Answered calls as a share of attempts"/><CardBody>
     {["Arabic","English"].map(l=>{const group=data.filter(x=>x.language===l);const count=group.filter(x=>x.seconds).length;return <div className="mb-4" key={l}><div className="mb-2 flex justify-between text-sm"><b>{l}</b>{count} of {group.length} answered</div><div className="h-2 overflow-hidden rounded bg-muted"><div className="h-full bg-primary" style={{width:(count*100/(group.length||1))+"%"}}/></div></div>})}
   </CardBody></Card>}
   <div className="zc-twocol">
    <Card><CardHeader title={role==="IP phone"?"My sample calls":"Test call history"} description="Select a row for call details. All times are in Riyadh."/>
      <CardBody><div className="max-h-[430px] overflow-y-auto scroll-thin">{data.map(r=>
       <button key={r.peer} className="zc-contact w-full rounded-md text-left hover:bg-subtle aria-pressed:bg-primary/10" aria-pressed={r===active} onClick={()=>select(r.peer)}>
        {r.seconds?<PhoneIncoming size={16} className="text-success"/>:<PhoneMissed size={16} className="text-danger"/>}
        <span className="min-w-0 flex-1"><b>{r.peer}</b><small>{r.direction} · {r.language}</small></span><span className="text-right">{r.result}<small>{shortDuration(r.seconds)} · {Math.floor(r.minute/60)}:{String(r.minute%60).padStart(2,"0")}</small></span>
       </button>)}{!data.length&&<p className="py-8 text-center text-muted-fg">No matching samples</p>}</div></CardBody></Card>
    <div className="space-y-4">
     {role==="Agent"&&<Exercise/>}
     <Card><CardHeader title={active?.peer??"Call details"}/><CardBody className="space-y-3 text-[13px]">
      {active?<><p>{active.language} · {active.direction} · {active.result}</p><div className="zc-contact">Ringing <b className="ml-auto">12s</b></div><div className="zc-contact">Talk time <b className="ml-auto">{shortDuration(active.seconds)}</b></div><p className="text-muted-fg">Synthetic record. No audio or transcript was created.</p></>:<p className="text-muted-fg">Choose a QA-DS ID to inspect its timing and result.</p>}
     </CardBody></Card>
    </div>
   </div>
 </>
}

const labels:Record<Step,string>={ready:"Ready for practice",ringing:"Incoming sample call",connected:"Connected",held:"On hold",transfer:"Confirm mock transfer",wrap:"Wrap-up",done:"Exercise completed",overflow:"Routed to the overflow queue"};
function Exercise(){
 const [step,setStep]=useState<Step>("ready");
 const [note,setNote]=useState("");
 const [result,setResult]=useState("");
 function move(next:Step){setStep(current=>advance(current,next))}
 return <Card><CardHeader title="Agent practice" description="Local simulation · no phone or network actions"/>
 <CardBody><div className="mb-4 flex items-center gap-2 rounded-lg bg-subtle p-3 text-sm font-semibold" role="status">{step==="done"?<Check size={17}/>:<Activity size={17}/>}{labels[step]}</div>
 <div className="flex flex-wrap gap-2">
 {step==="ready"&&<Button onClick={()=>move("ringing")}>Start practice call</Button>}
 {step==="ringing"&&<><Button onClick={()=>move("connected")}>Answer</Button><Button variant="secondary" onClick={()=>move("overflow")}>Test overflow</Button></>}
 {step==="connected"&&<><Button onClick={()=>move("held")}>Hold</Button><Button variant="secondary" onClick={()=>move("transfer")}>Transfer</Button><Button variant="secondary" onClick={()=>{setResult("Ended");move("wrap")}}>End</Button></>}
 {step==="held"&&<Button onClick={()=>move("connected")}>Resume</Button>}
 {step==="transfer"&&<><Button onClick={()=>{setResult("Transferred to QA support");move("wrap")}}>Transfer to QA support</Button><Button variant="ghost" onClick={()=>move("connected")}>Cancel</Button></>}
 {step==="wrap"&&<><select className="zc-select" value={note} aria-label="Practice disposition" onChange={e=>setNote(e.target.value)}><option value="">Select outcome</option><option>Resolved</option><option>Follow-up</option><option>Escalated</option></select><Button disabled={!note} onClick={()=>move("done")}>Finish wrap-up</Button></>}
 {step==="done"&&<p className="w-full text-sm">{result} · {note}</p>}
 {(step==="done"||step==="overflow")&&<Button variant="secondary" onClick={()=>{setNote("");setResult("");move("ready")}}>Restart</Button>}
 </div></CardBody></Card>
}
