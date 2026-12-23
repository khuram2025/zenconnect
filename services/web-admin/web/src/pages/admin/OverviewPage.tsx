import { word } from "@/lib/words";
import { fromServer } from "@/i18n";
import { displayZone, zoneName } from "@/lib/zone";
import { answerRate } from "@server/lib/call-outcome";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import * as Dialog from "@radix-ui/react-dialog";
import { Link } from "react-router-dom";
import {
  Activity, ArrowRight, ArrowUpRight, AudioLines, Building2, Cable, CheckCircle2, ChevronRight,
  CircleAlert, Clock3, Headset, ListOrdered, Phone, PhoneCall, PhoneIncoming, PhoneMissed,
  Plus, Radio, RefreshCw, Server, X, type LucideIcon,
} from "lucide-react";
import { api } from "@/lib/api";
import { useTenantId, useMe, rolesIn, tenantPath } from "@/lib/session";
import { useLive, useNow, type LiveCall, type QueueStat } from "@/lib/live";
import { emergencyAlerts } from "@server/live/projection";
import { EmergencyBanner } from "@/components/EmergencyBanner";
import { duration, relative, shortDuration, time as clock } from "@/lib/format";
import { SERVICE_LABEL, svc } from "@/lib/svc";
import type { Trunk } from "@/lib/lines";
import { useTrunkMonitor } from "@/components/lines/TrunkMonitor";
import { useGettingStarted } from "@/lib/getting-started";
import "./overview.css";

export interface Overview {
  tenant: { id: string; name: string; slug: string; sip_domain: string | null; created_at: string };
  counts: { extensions: number; users: number; agents: number };
  /** The zone "today" and the hours below are in: the company's own, else the one the console asked for. */
  time_zone: string;
  /** menu_only: calls that only reached the phone menu, neither answered nor missed (server lib/call-outcome.ts). */
  today: { calls: number; answered: number; menu_only: number; avg_talk_seconds: number; talk_seconds: number };
  hourly: Array<{ hour: number; calls: number }>;
  recent_calls: Array<{ id: string; caller_id_number: string | null; destination_number: string | null; start_stamp: string; billsec: number; hangup_cause: string | null; answered: boolean; menu_only: boolean }>;
}

type Service = { name:string; available:boolean };
type Usage = {trunk_id:string;live:{in:number;out:number;total:number}|null};
type Monitor = {alerts_firing?:Array<{id:number;severity:string;summary:string}>};
const groups:Record<string,string> = {
  acd:"Telephony", "ivr-studio":"Telephony", dialer:"Telephony", recordings:"Telephony",
  "voice-agent":"AI & intelligence","ai-gateway":"AI & intelligence","conv-intel":"AI & intelligence",
  collab:"Communication",channels:"Communication",integrations:"Communication",
  reporting:"Operations",ops:"Operations","device-provisioning":"Operations"
};
const serviceName=(name:string)=>name==="voice-agent"?"AI voice agents":SERVICE_LABEL[name]??name;
const time=(h:number)=>String(h).padStart(2,"0")+":00";
const fmt=(n:number|undefined)=>n===undefined?"—":n.toLocaleString();
const clean=(s:string)=>s.replace(/_/g," ");
const states={ringing:"Ringing",talking:"Connected",held:"On hold",queued:"Waiting",ended:"Ended"};

function Metric({icon:Icon,label,value,note,tone}:{icon:LucideIcon;label:string;value:ReactNode;note:ReactNode;tone:string}){
  return <div className={"ov-stat ov-card ov-"+tone}>
    <div><span>{label}</span><Icon size={17}/></div>
    <strong>{value}</strong><small>{note}</small>
  </div>;
}

function Heading({icon:Icon,title,children}:{icon:LucideIcon;title:string;children?:ReactNode}){
  return <div className="ov-heading"><h2><Icon size={17}/>{title}</h2>{children}</div>;
}

function Go({tid,to,children}:{tid:string;to:string;children:ReactNode}){
  return <Link className="ov-link" to={tenantPath(tid,to)}>{children}<ArrowRight size={14}/></Link>;
}
function Hint({children}:{children:ReactNode}){
  return <div className="ov-hint">{children}</div>;
}

function Traffic({data}:{data?:Overview}){
  const [hours,range]=useState(24);
  const [focus,select]=useState<number|null>(null);
  const bins=(data?.hourly??[]).slice(-hours);
  const peak=Math.max(0,...bins.map(b=>b.calls));
  const total=bins.reduce((sum,b)=>sum+b.calls,0);
  const top=Math.max(4,Math.ceil(peak/4)*4);
  const picked=bins.find(b=>b.hour===focus);
  const best=bins.find(b=>b.calls===peak);
  return <section className="ov-card ov-traffic">
    <Heading icon={Activity} title="Call volume">
      <div role="group" aria-label="Chart period" className="ov-toggle">
        {[6,12,24].map(h=><button key={h} aria-pressed={hours===h} onClick={()=>{range(h);select(null)}}>{h}h</button>)}
      </div>
    </Heading>
    {bins.length?<><div className="ov-chart-note">
      <span><b>{fmt(total)}</b> calls in {hours} hours</span>
      <span aria-live="polite">{picked?time(picked.hour)+" · "+fmt(picked.calls)+" calls":best&&peak?"Peak "+fmt(peak)+" at "+time(best.hour):"No calls"} · {zoneName(data?.time_zone)}</span>
    </div>
    <div className="ov-plot" onMouseLeave={()=>select(null)}>
      {[0,1,2,3,4].map(n=><div key={n} className="ov-gridline" style={{bottom:n*25+"%"}}><span>{fmt(n*top/4)}</span></div>)}
      {bins.map((b,i)=><button key={b.hour} type="button" aria-label={time(b.hour)+", "+b.calls+" calls"}
        onFocus={()=>select(b.hour)} onBlur={()=>select(null)} onMouseEnter={()=>select(b.hour)} onClick={()=>select(b.hour)}
        data-picked={picked===b} data-current={i===bins.length-1}>
        <i style={{height:b.calls?Math.max(2,b.calls/top*100)+"%":"2px"}} data-empty={!b.calls}/>
        {(i%Math.max(1,Math.floor(hours/4))===0||i===bins.length-1)&&<span>{time(b.hour)}</span>}
      </button>)}
    </div></>:<Hint>Hourly call volume is unavailable.</Hint>}
  </section>;
}

function Health({items,checked,tid,admin}:{items?:Service[];checked:number;tid:string;admin:boolean}){
  const services=items??[];
  const up=services.filter(x=>x.available).length;
  const issue=services.length-up;
  const categories=Array.from(new Set(services.map(s=>groups[s.name]??"Other")));
  return <section className="ov-card ov-health" data-testid="service-health">
    <Heading icon={Server} title="System health">
      {admin&&<Go tid={tid} to="audit/system">Details</Go>}
    </Heading>
    {services.length?<><div className={"ov-health-summary "+(issue?"ov-warn":"ov-good")}>
      <div className="ov-meter" style={{background:"conic-gradient(currentColor "+(100*up/services.length)+"%, hsl(var(--muted)) 0)"}}>
        <span>{issue?<CircleAlert size={24}/>:<CheckCircle2 size={24}/>}</span>
      </div>
      <div><strong>{up} of {services.length} services reachable</strong>
        <small>{issue?issue+" unavailable · Check details":"Last checked "+clock(checked)}</small></div>
    </div>
    <Dialog.Root>
      <Dialog.Trigger asChild><button className="ov-services" aria-label="View individual service checks">
        {categories.map(g=>{
          const list=services.filter(s=>(groups[s.name]??"Other")===g);
          const count=list.filter(s=>s.available).length;
          return <span key={g}><span>{g}</span><span className="ov-segments">{list.map(s=><i key={s.name} className={s.available?"ov-good":"ov-warn"}/>)}</span>
            <b>{count}/{list.length}</b><ChevronRight size={13}/></span>;
        })}
      </button></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-slate-950/50"/>
        <Dialog.Content className="ov-services-detail fixed left-1/2 top-1/2 z-50 max-h-[88dvh] w-[min(460px,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-2xl bg-card p-5 text-fg shadow-2xl">
          <Dialog.Title className="text-lg font-semibold">Application services</Dialog.Title>
          <Dialog.Description className="mb-3 mt-1 text-xs text-muted-fg">Checked every 30 seconds. Unavailable services may be offline or not installed.</Dialog.Description>
          <Dialog.Close aria-label="Close service details" className="absolute right-4 top-4 rounded-md p-1 hover:bg-muted"><X size={18}/></Dialog.Close>
          {[...services].sort((a,b)=>Number(a.available)-Number(b.available)).map(s=><div key={s.name}>
            {serviceName(s.name)}<span className={s.available?"ov-good":"ov-warn"}>{s.available?"Reachable":"Unavailable"}</span>
          </div>)}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root></>:<Hint>Service checks unavailable</Hint>}
  </section>;
}

function Active({calls,tid}:{calls:LiveCall[];tid:string}){
  const now=useNow();
  return <section className="ov-card ov-active" data-testid="ongoing-calls">
    <Heading icon={Radio} title={"Ongoing calls · "+calls.length}><Go tid={tid} to="wallboard">Monitor</Go></Heading>
    <div className="ov-scroll">
    {calls.map(c=><div key={c.call_uuid} className="ov-live-row">
      <b dir="auto">{c.caller_id_number||c.caller_name||"Unknown caller"}</b>
      <span>{word(c.direction)}</span>
      <span>{[c.queue&&clean(c.queue),c.agent_extension&&"Ext "+c.agent_extension].filter(Boolean).join(" · ")||"—"}</span>
      <span className={"ov-pill "+(c.state==="talking"?"ov-good":"ov-warn")}>{states[c.state]}</span>
      <time title="Time since call started">{duration((now-c.started_at)/1000)}</time>
    </div>)}
    </div>
  </section>;
}

function Trunks({tid,items,usage}:{tid:string;items?:Trunk[];usage?:Usage[]}){
  const list=items??[];
  const enabled=list.filter(t=>t.enabled);
  // The same status as the Lines page: a trunk that carries calls works, and an unchecked one is not a fault.
  const feed=useTrunkMonitor(tid);
  const failed=enabled.filter(t=>feed.read(t).fault);
  return <section className="ov-card" data-testid="sip-trunks">
    <Heading icon={Cable} title="SIP trunks"><Go tid={tid} to="lines?tab=trunks">View trunks</Go></Heading>
    {!items?<Hint>Trunk status unavailable</Hint>:!list.length?<Hint>No SIP trunks configured</Hint>:<>
      <div className="ov-caption"><span>{enabled.length} of {list.length} enabled</span><span>{list.reduce((n,t)=>n+Number(t.did_count),0)} DIDs</span></div>
      <div className="ov-scroll">{list.map(t=>{
        const {state,label,detail}=feed.read(t);
        const live=usage?.find(l=>l.trunk_id===t.id)?.live;
        const tone=state==="up"?"ov-good":state==="down"?"ov-bad":state==="degraded"?"ov-warn":"";
        return <Link key={t.id} className="ov-trunk" to={tenantPath(tid,"lines?tab=trunks&health="+encodeURIComponent(t.id))}>
          <div><b>{t.name}</b><small>{t.transport.toUpperCase()} · {t.did_count} DID{t.did_count===1?"":"s"}{t.is_default_outbound?" · Default":""}</small>
            <small>{t.enabled?(live?live.total+" channels in use":"Usage unavailable")+(t.max_channels?" · "+t.max_channels+" max":""):t.max_channels?t.max_channels+" channels configured":"No channel limit set"}</small>
          </div>
          <span className={"ov-pill "+tone} title={detail}>{label}</span><ChevronRight size={15}/>
        </Link>;
      })}</div>
      {!!failed.length&&<div className="ov-caption ov-bad">{failed.length} enabled trunk{failed.length===1?" is":"s are"} down</div>}
      {!enabled.length&&<div className="ov-caption">No carrier trunk is enabled for external calls.</div>}
    </>}
  </section>;
}

function Queues({queues,tid}:{queues?:QueueStat[];tid:string}){
  const now=useNow();
  return <section className="ov-card">
    <Heading icon={ListOrdered} title="Queues"><Go tid={tid} to="queues">View queues</Go></Heading>
    {!queues?<Hint>Waiting for live data</Hint>:!queues.length?<Hint>No queues reporting</Hint>:
      <div className="ov-scroll">
        <div className="ov-queue ov-label"><span>Queue</span><span>Waiting</span><span>Longest</span><span>Answered</span></div>
        {[...queues].sort((a,b)=>b.waiting-a.waiting||b.offered-a.offered||a.name.localeCompare(b.name)).map(q=>
          <div className="ov-queue" key={q.id??q.name}>
            <span title={q.name}>{clean(q.name)}{!!q.below_target?.length&&<small className="ov-warn">Below target</small>}</span>
            <b className={q.waiting?"ov-warn":""}>{q.waiting}</b>
            <span>{q.longest_wait_since&&q.waiting?duration((now-q.longest_wait_since)/1000):"—"}</span>
            <span title="Answered / offered">{q.answered} / {q.offered}</span>
          </div>)}
      </div>}
  </section>;
}

function Recent({data,tid,canMonitor}:{data?:Overview;tid:string;canMonitor:boolean}){
  return <section className="ov-card">
    <Heading icon={Clock3} title="Recent calls">{canMonitor&&<Go tid={tid} to="calls">Call history</Go>}</Heading>
    {!data?<Hint>Call history unavailable</Hint>:!data.recent_calls.length?<Hint>No calls recorded yet</Hint>:
      data.recent_calls.map(c=>{
        const status=c.answered?"Answered":c.menu_only?"Menu only":c.hangup_cause==="USER_BUSY"?"Busy":c.hangup_cause==="CALL_REJECTED"?"Declined":"Unanswered";
        const tone=c.answered?"ov-good":c.menu_only?"":"ov-bad";
        const row=<><span className={"ov-call-icon "+tone}>{c.answered||c.menu_only?<PhoneIncoming size={15}/>:<PhoneMissed size={15}/>}</span>
          <span className="ov-numbers"><bdi>{c.caller_id_number||"Unknown"}</bdi><ArrowRight size={13}/><bdi>{c.destination_number||"—"}</bdi></span>
          <span className="ov-when" title={new Date(c.start_stamp).toLocaleString(undefined, { timeZone: displayZone() })}>{relative(c.start_stamp)}</span>
          <span className={tone}>{status}</span>
          <time>{c.answered?duration(c.billsec):"—"}</time></>;
        return canMonitor?<Link key={c.id} className="ov-recent" to={tenantPath(tid,"calls")} state={{number:c.caller_id_number||c.destination_number||""}}>{row}</Link>:
          <div key={c.id} className="ov-recent">{row}</div>;
      })}
  </section>;
}

function Company({data,tid,admin,monitor}:{data?:Overview;tid:string;admin:boolean;monitor:boolean}){
  const setup=useGettingStarted(tid,admin);
  const mail=useQuery({queryKey:["mail-overview",tid],enabled:admin,retry:false,queryFn:async()=>{
    const data=await api<{configured:boolean;settings:{enabled:boolean}}>("/tenants/"+tid+"/email");
    return !data.configured?"Set up SMTP":data.settings.enabled?"Enabled":"Delivery off";
  }});
  const departments=useQuery({queryKey:["departments",tid],queryFn:()=>api<{items:{id:string}[]}>("/tenants/"+tid+"/departments"),enabled:monitor,staleTime:30000});
  const ring=useQuery({queryKey:["ring-groups",tid,"all"],queryFn:()=>api<{items:{id:string}[]}>("/tenants/"+tid+"/ring-groups"),enabled:monitor,staleTime:30000});
  const paging=useQuery({queryKey:["paging-groups",tid,"all"],queryFn:()=>api<{items:{id:string}[]}>("/tenants/"+tid+"/paging-groups"),enabled:monitor,staleTime:30000});
  const next=setup.steps.flatMap(s=>s.items).find(i=>!i.done&&!i.optional);
  return <section className="ov-card">
    <Heading icon={Building2} title="Company">{admin&&<Link className="ov-link" to={tenantPath(tid,"users?new=1")}><Plus size={14}/>User</Link>}</Heading>
    {data&&<>
      <div className="ov-company">
        <div><strong>{fmt(data.counts.extensions)}</strong>Extensions</div>
        <div><strong>{fmt(data.counts.users)}</strong>Users</div>
        <div><strong>{fmt(data.counts.agents)}</strong>Agents</div>
      </div>
      {monitor&&<div className="my-3 flex flex-wrap gap-2 text-xs font-medium text-primary" data-testid="company-groups">
        <Link className="rounded-lg bg-subtle px-2 py-2 hover:underline" to={tenantPath(tid,"departments")}>Departments · {departments.data?.items.length??"—"}</Link>
        <Link className="rounded-lg bg-subtle px-2 py-2 hover:underline" to={tenantPath(tid,"departments?tab=ring")}>Ring groups · {ring.data?.items.length??"—"}</Link>
        <Link className="rounded-lg bg-subtle px-2 py-2 hover:underline" to={tenantPath(tid,"departments?tab=paging")}>Paging · {paging.data?.items.length??"—"}</Link>
      </div>}
      <div className="ov-caption">SIP domain <b>{data.tenant.sip_domain||"Not set"}</b></div>
      {monitor&&<div className="ov-caption"><Go tid={tid} to="extensions">Extensions</Go>
        {admin?<Link className="ov-link" to={tenantPath(tid,"extensions?new=1")}><Plus size={14}/>Extension</Link>:<Go tid={tid} to="users">Users</Go>}
      </div>}
      {admin&&<Link className="ov-setup" to={tenantPath(tid,"email")}><span><b>SMTP &amp; email · {mail.data??"Settings"}</b><small>Provisioning, password resets and notifications</small></span><ChevronRight size={16}/></Link>}
      {admin&&next&&<Link className="ov-setup" data-testid="setup-card" to={tenantPath(tid,"overview/getting-started")}>
        <span><b>Finish setup · {setup.done}/{setup.required}</b><small>Next · {fromServer(next.title)}</small></span><ChevronRight size={16}/>
      </Link>}
      <details className="ov-meta"><summary>Company details</summary>
        <div>Created {new Date(data.tenant.created_at).toLocaleDateString(undefined, { timeZone: displayZone() })}</div>
        <div>Company ID · {data.tenant.id}</div>
      </details>
    </>}
  </section>;
}

export function OverviewPage(){
  const tid=useTenantId();
  const roles=rolesIn(useMe().data);
  const admin=roles.has("tenant_admin");
  const monitor=admin||roles.has("supervisor");
  return monitor?<Connected key={tid} tid={tid} admin={admin}/>:<Dashboard key={tid} tid={tid} admin={false}/>;
}

// Only the roles admitted by the live endpoint subscribe. Remount on company change.
function Connected({tid,admin}:{tid:string;admin:boolean}){
  const stream=useLive(tid);
  return <Dashboard tid={tid} admin={admin} stream={stream}/>;
}
function Dashboard({tid,admin,stream}:{tid:string;admin:boolean;stream?:ReturnType<typeof useLive>}){
  const monitor=!!stream;
  const live=stream?.status==="live"?stream.live:null;
  const base="/tenants/"+tid;
  const overview=useQuery({queryKey:["overview",tid],queryFn:()=>api<Overview>(base+"/overview?time_zone="+encodeURIComponent(displayZone())),refetchInterval:30000});
  const trunks=useQuery({queryKey:["trunks",tid],queryFn:()=>api<{items:Trunk[]}>(base+"/trunks"),enabled:monitor,refetchInterval:30000});
  const usage=useQuery({queryKey:["trunks-usage",tid],queryFn:()=>api<{items:Usage[];reporting:boolean}>(base+"/trunks-usage"),enabled:monitor,refetchInterval:10000});
  const services=useQuery({queryKey:["services"],queryFn:()=>api<{items:Service[]}>("/services"),refetchInterval:30000});
  const ops=useQuery({queryKey:["ops",tid,"status"],queryFn:()=>svc<Monitor>("ops","tenants/"+tid+"/system/status"),enabled:admin,retry:false,refetchInterval:30000});
  const [refreshing,setRefreshing]=useState(false);
  const sources=[overview,services,...(monitor?[trunks,usage]:[]),...(admin?[ops]:[])];
  async function refresh(){
    setRefreshing(true);
    try {await Promise.all(sources.map(q=>q.refetch()));}
    finally {setRefreshing(false);}
  }
  const data=overview.data;
  const today=data?.today;
  const rate=today?answerRate(today.calls,today.answered,today.menu_only):null;
  const calls=live?[...live.calls.values()].filter(c=>c.state!=="ended"):[];
  const agents=live?[...live.agents.values()]:[];
  const queues=live?[...live.queues.values()]:undefined;
  const waiting=queues?.reduce((sum,q)=>sum+q.waiting,0);
  const held=calls.filter(c=>c.state==="held").length;
  const ringing=calls.filter(c=>c.state==="ringing").length;
  const available=agents.filter(a=>a.state==="available").length;
  const busy=agents.filter(a=>a.state==="busy"||a.state==="ringing").length;
  const issues=ops.isError?[]:ops.data?.alerts_firing??[];
  const {refetch}=overview;
  const previous=useRef(0);
  useEffect(()=>{
    const ended=previous.current>calls.length && !!live;
    previous.current=calls.length;
    if(!ended)return;
    const timer=setTimeout(()=>void refetch(),1800);
    return ()=>clearTimeout(timer);
  },[calls.length,live,refetch]);
  const errors=[overview.isError&&"Call records",services.isError&&"Service checks",monitor&&trunks.isError&&"Trunks",monitor&&usage.isError&&"Channel usage",admin&&ops.isError&&"Alerts"].filter(Boolean);
  return <div className="ov-page" data-testid="company-dashboard">
    {live&&<EmergencyBanner alerts={emergencyAlerts(live.alerts)}/>}
    <header className="ov-header">
      <div><h1>Company dashboard</h1>
        <div className="ov-subtitle">{data?.tenant.name} · {new Date().toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric",timeZone:data?.time_zone??displayZone()})} · {zoneName(data?.time_zone)}</div>
      </div>
      <div className="ov-actions">
        {stream&&<span className={"ov-feed "+(live&&!stream.simulated?"ov-good":"ov-warn")} role="status" data-testid="live-status">
          {live?stream.simulated?"Simulation":"Live":stream.status==="connecting"?"Connecting":"Reconnecting"}
        </span>}
        <button className="ov-refresh" aria-label="Refresh dashboard" title="Refresh dashboard" disabled={refreshing} onClick={refresh}>
          <RefreshCw size={15} className={refreshing?"animate-spin":""}/>
        </button>
        {monitor&&<Link className="ov-primary" to={tenantPath(tid,"wallboard")}><Radio size={16}/>Live wallboard<ArrowUpRight size={14}/></Link>}
      </div>
    </header>
    {!!errors.length&&<div className="ov-notice" role="alert"><CircleAlert size={16}/>Update failed · {errors.join(", ")}. Figures may be out of date.<button onClick={refresh}>Retry</button></div>}
    {issues.length>0&&<Link className="ov-notice" to={tenantPath(tid,"audit/system?tab=alerts")}><CircleAlert size={16}/><b>{issues.length} open {issues.length===1?"alert":"alerts"}</b><span>{issues[0].summary}</span><ArrowRight size={16}/></Link>}
    <div className="ov-stats">
      {monitor&&<Metric label="Active calls" icon={AudioLines} tone="navy" value={<span data-testid="active-count">{live?fmt(calls.length):"—"}</span>}
        note={live?fmt(waiting)+" waiting · "+(held?held+" held":ringing+" ringing"):"Awaiting live data"}/>}
      <Metric label="Calls today" icon={Phone} tone="blue" value={fmt(today?.calls)}
        note={today?fmt(today.answered)+" answered · "+fmt(today.calls-today.answered-today.menu_only)+" unanswered"+(today.menu_only?" · "+fmt(today.menu_only)+" menu only":""):"Completed calls"}/>
      <Metric label="Answer rate" icon={PhoneCall} tone="teal" value={rate!==null?rate+"%":"—"}
        note={today?.answered?shortDuration(today.avg_talk_seconds)+" avg · "+shortDuration(today.talk_seconds)+" total talk":today?"No answered calls today":"Today"}/>
      {monitor?<Metric label="Agents ready" icon={Headset} tone="purple" value={live?fmt(available):"—"}
        note={live?busy+" busy · "+agents.filter(a=>a.state==="away").length+" away":"Awaiting live data"}/>:
        <Metric label="Total talk time" icon={Clock3} tone="purple" value={today?shortDuration(today.talk_seconds):"—"} note="Today"/>}
    </div>
    {!!calls.length&&<Active calls={calls} tid={tid}/>}
    <div className="ov-grid">
      <Traffic data={data}/>
      <Health items={services.isError?undefined:services.data?.items} checked={services.dataUpdatedAt} tid={tid} admin={admin}/>
      <Recent tid={tid} data={data} canMonitor={monitor}/>
      {monitor&&<Trunks tid={tid} items={trunks.isError?undefined:trunks.data?.items} usage={usage.isError?undefined:usage.data?.items}/>}
      {monitor&&<Queues tid={tid} queues={queues}/>}
      <Company tid={tid} data={data} admin={admin} monitor={monitor}/>
    </div>
  </div>;
}
