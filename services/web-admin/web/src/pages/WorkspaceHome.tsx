import { td } from "@/i18n";
import { displayZone, partsOf, zoneName } from "@/lib/zone";
import { answerRate } from "@server/lib/call-outcome";
import { useQueryClient } from "@tanstack/react-query";
import { useMeetings,useMeetingsInstalled,openMeeting } from "@/lib/meetings";
import { Video,Voicemail,Headphones } from "lucide-react";
import { post } from "@/lib/api";
import { toast } from "sonner";
import type { VoicemailMessage } from "./PhonePage";
import { VoicemailText } from "@/components/phone/VoicemailText";
import "./workspace.css";
import { activity,localDays } from "@/lib/workspaceData";
import { usePhone } from "@/lib/phone";
import { publicPilot } from "@/lib/pilot";
import { Dialer, StatusDot } from "@/components/phone/parts";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Activity, ArrowDownLeft, ArrowRight, ArrowUpRight, ChartColumn, Clock3, Inbox, MessageCircle, Phone, PhoneIncoming, PhoneMissed, Search, Users } from "lucide-react";
import { PhoneDetailsLink } from "@/components/phone/PhoneDetails";
import { Avatar, PageHeader, Skeleton } from "@/components/ui/misc";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { LiveIndicator, StateChip } from "@/components/live";
import { CallVolume, Metric, RatioRing } from "@/components/Insights";
import { usePeopleRows, usePresenceOf } from "@/components/phone/PeopleView";
import { useOpenChat } from "@/components/collab/actions";
import { PresenceDot, AVAILABILITY_LABEL } from "@/components/collab/presence";
import { useCollab } from "@/lib/collab";
import { useLive } from "@/lib/live";
import { api } from "@/lib/api";
import { shortDuration, relative } from "@/lib/format";
import { queueTotals } from "@/lib/insights";
import { useMyCalls, useCallSummary, STATUS_LABEL } from "@/lib/call-history";
import { rolesIn, tenantPath } from "@/lib/session";
import type { Me } from "@/lib/types";
import type { Overview } from "./admin/OverviewPage";

type Props = { me:Me; tid:string; ready:boolean; onCall:(number:string,name?:string)=>void; onHistory:(number:string)=>void };

function PeoplePanel({tid,onCall,ready}:Props){
  const [term,setTerm]=useState("");
  const [available,onlyAvailable]=useState(false);
  const {rows,error,loading,refetch}=usePeopleRows(tid);
  const presence=usePresenceOf();
  const chat=useOpenChat();
  const collab=useCollab();
  const people=rows.filter(p=>!p.is_me && (!available||presence(p)?.availability==="available") && [p.name,p.extension,p.department,p.title].join(" ").toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a,b)=> Number(b.favorite)-Number(a.favorite) || Number(presence(b)?.availability==="available")-Number(presence(a)?.availability==="available") || a.name.localeCompare(b.name));
  return <Card className="min-w-0"><CardHeader title="My team" action={<Link className="zc-link" to={tenantPath(tid,"phone")}>Directory <ArrowRight size={14}/></Link>}/>
    <CardBody>
      <label className="zc-find"><Search size={15}/><input value={term} onChange={e=>setTerm(e.target.value)} aria-label="Find teammates" placeholder="Name, team or extension"/></label>
      <label className="mb-2 flex cursor-pointer items-center gap-2 text-xs text-muted-fg"><input type="checkbox" checked={available} onChange={e=>onlyAvailable(e.target.checked)}/>Available now</label>
      {loading ? <Skeleton className="mt-4 h-24"/> : error ? <Retry retry={refetch}/> : !people.length ? <p className="py-6 text-muted-fg">{available?"No available teammates":term ? "No matches" : "No teammates in your directory"}</p> :
      people.slice(0,6).map(p=>{
        const a=presence(p)?.availability;
        return <div className="zc-contact" key={p.key} title={p.name+(p.extension?" · "+p.extension:"")}>
          <span className="relative"><Avatar name={p.name} size={34}/>{a&&<PresenceDot className="absolute bottom-0 right-0 ring-2 ring-card" availability={a}/>}</span>
          <Link className="min-w-0 flex-1" to={tenantPath(tid,"phone?find="+encodeURIComponent(p.extension||p.name))}>
            <b className="block truncate">{p.name}</b><small>{[p.extension || p.department,a ? AVAILABILITY_LABEL[a] : null].filter(Boolean).join(" · ") || "Status unavailable"}</small>
          </Link>
          {collab?.enabled && p.user_id && <Button size="iconSm" variant="ghost" disabled={chat.busy} aria-label={"Message "+p.name} onClick={()=>void chat.open(p.user_id!)}><MessageCircle size={16}/></Button>}
          {p.extension && <Button size="iconSm" variant="secondary" title={ready ? "Call "+p.extension : "Phone is offline or busy"} disabled={!ready} aria-label={"Call "+p.name} onClick={()=>onCall(p.extension!,p.name)}><Phone size={15}/></Button>}
        </div>
      })}
      {people.length>6&&<Link className="zc-link mt-2" to={tenantPath(tid,"phone?find="+encodeURIComponent(term))}>See all {people.length} people <ArrowRight size={14}/></Link>}
    </CardBody></Card>
}

function Retry({retry}:{retry:()=>void}) {
  return <div className="flex flex-wrap items-center justify-between gap-2 p-4 text-muted-fg" role="status">Data unavailable <Button variant="secondary" size="sm" onClick={retry}>Retry</Button></div>
}

function MailPreview({tid}:{tid:string}){
  const qc=useQueryClient();
  const vm=useQuery({
    queryKey:["voicemail",tid],
    queryFn:()=>api<{extension:string;new:number;total:number;items:VoicemailMessage[]}>("/tenants/"+tid+"/me/voicemail"),
    retry:false,refetchInterval:30000,
  });
  const items=vm.data?.items||[];
  const first=items.find(m=>!m.read_at)||items[0];
  const [playing,setPlaying]=useState<string|null>(null);
  const item=items.find(m=>m.id===playing)??first;
  return <Card className="studio-mail">
    <CardHeader title={item&&!item.read_at?"New voicemail":"Voicemail"} action={<Link className="zc-link" to={tenantPath(tid,"phone?tab=voicemail")}>Inbox</Link>}/>
    <CardBody>
      {vm.isLoading?<Skeleton className="h-16"/>:vm.isError?<Retry retry={vm.refetch}/>:item?
        <div className="space-y-3">
          <div className="flex justify-between gap-2"><strong dir="auto">{item.caller_name||item.caller_number||"Unknown caller"}</strong><small>{item.created_at?relative(item.created_at)+" · ":""}{shortDuration(item.duration_seconds)}</small></div>
          {item.audio?<audio controls preload="none" key={item.id} className="w-full h-10" aria-label="Play voicemail"
            src={"/api/v1/tenants/"+tid+"/me/voicemail/"+item.id+"/audio"} onPlay={()=>{
              setPlaying(item.id);
              if (!item.read_at) void post("/tenants/"+tid+"/me/voicemail/"+item.id,{action:"read"}).then(()=>qc.invalidateQueries({queryKey:["voicemail",tid]})).catch(()=>toast.error("Unable to mark the message as read."));
            }}/> : <p className="text-muted-fg">Audio unavailable</p>}
          <VoicemailText transcript={item.transcript} short/>
        </div>:<div className="studio-empty"><Voicemail size={20}/>No voicemail messages</div>}
    </CardBody>
  </Card>
}

function Agenda({tid}:{tid:string}){
  const installed=useMeetingsInstalled();
  const meetings=useMeetings(tid,"upcoming",!!installed.data?.installed);
  const today=new Date().toDateString();
  const events=meetings.data?.items.filter(m=>m.status==="live" || (m.status==="scheduled"&&new Date(m.next_start||m.starts_at||"").toDateString()===today))??[];
  if(installed.data?.installed===false) return null;
  return <Card className="studio-agenda"><CardHeader title="Today" action={<Link className="zc-link" to={tenantPath(tid,"meet")}>Meetings</Link>}/>
    <CardBody>
      {installed.isError?<Retry retry={installed.refetch}/>:meetings.isError?<Retry retry={meetings.refetch}/>:installed.isLoading||meetings.isLoading?<Skeleton className="h-12"/>:
        !events.length?<Link className="studio-empty" to={tenantPath(tid,"meet")}><Video size={18}/>No meetings scheduled</Link>:
          events.slice(0,3).map(m=><div className="studio-event" key={m.id}>
            <span className="min-w-0 flex-1"><b className="block truncate" dir="auto">{m.title}</b>
            <small>{m.status==="live"?"In progress":new Date(m.next_start||m.starts_at!).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})} · {m.duration_minutes} min</small></span>
            <Button size="sm" onClick={()=>openMeeting(m.code)}>Join</Button>
          </div>)}
    </CardBody></Card>
}

function Personal(props:Props) {
  const {me,tid,onHistory,onCall,ready}=props;
  const {phone}=usePhone();
  const ext=me.user.extension;
  const summary=useCallSummary(tid,!!ext);
  const days=localDays(new Date());
  const recent=useMyCalls(tid,{from:days[0].toISOString()},!!ext);
  const calls=recent.data?.pages.flatMap(p=>p.items??[])??[];
  const week=activity(days,calls);
  const [selected,select]=useState<number|null>(null);
  const t=summary.data?.today;
  const c=useCollab();
  const picked=week.find(b=>+b.day===selected);
  const range=picked?.calls??calls;
  const shown=range.slice(0,5);
  const max=Math.max(1,...week.map(b=>b.calls.length));
  const incoming=range.filter(x=>x.direction==="incoming").length;
  const answered=range.filter(x=>x.status==="answered");
  const talk=answered.reduce((n,x)=>n+x.talk_seconds,0);
  const unseen=summary.data?.missed_new;
  const partial=!!recent.hasNextPage;
  const oldest=partial?Math.min(...calls.map(i=>Date.parse(i.started_at))):0;
  const pick=(v:number|null)=>{select(v)};
  const fmt=(day:Date)=>day.toLocaleDateString("en-GB", { timeZone: displayZone(), day:"numeric",month:"short"});
  return <div className="studio-columns">
    <div className="studio-stack">
      {!ext?<Card><CardBody><Link className="zc-link" to={tenantPath(tid,"phone")}>Link an extension to make calls <ArrowRight size={14}/></Link></CardBody></Card>:
        recent.isLoading?<Skeleton className="h-56"/>:recent.isError?<Retry retry={recent.refetch}/>:(
        <Card>
          <div className="desk-head"><h2>Recent calls{picked?" · "+fmt(picked.day):""}</h2>
            <Link className="zc-link" to={tenantPath(tid,"phone?tab=calls")}>See all <ArrowRight size={14}/></Link></div>
          <div className="px-4 pb-2">
            {!shown.length&&<p role="status" className="py-6 text-center text-sm text-muted-fg">No recent calls.</p>}
            {shown.map(item=>{
              const n=item.party.extension||item.party.number;
              const name=item.party.name||n||"Unknown number";
              const Icon=item.status==="missed"?PhoneMissed:item.direction==="incoming"?ArrowDownLeft:ArrowUpRight;
              const allowed=n&&n!==ext&&(!publicPilot||phone?.internal?.some(p=>p.extension===n)||(ext==="1002"&&n==="8099"));
              return <div key={item.id} className="zc-contact desk-row">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" disabled={!n} onClick={()=>n&&onHistory(n)}>
                  <Avatar name={name} size={36}/>
                  <span className="min-w-0 flex-1"><b className="block truncate">{name}{item.party.name&&n&&<span className="ml-2 font-normal text-muted-fg">· {n}</span>}</b><small className={item.status==="missed"?"text-danger":""}><Icon size={12} className="inline-block mr-1"/>{item.status==="answered"?(item.direction==="incoming"?"Incoming":"Outgoing"):STATUS_LABEL[item.status]}{item.recorded?" · Recorded":""}</small></span>
                  <span className="text-right tabular"><b>{item.status==="answered"?shortDuration(item.talk_seconds):item.direction==="incoming"?"Incoming":"Outgoing"}</b><small title={new Date(item.started_at).toLocaleString(undefined, { timeZone: displayZone() })}>{relative(item.started_at)}</small></span>
                </button>
                {allowed && <Button size="iconSm" variant="secondary" aria-label={"Call back "+name} title={ready?"Call "+n:"Phone is offline or busy"} disabled={!ready} onClick={()=>onCall(n!,name)}><Phone size={15}/></Button>}
              </div>
            })}
          </div>
        </Card>
      )}
      {ext&&<MailPreview tid={tid}/>}
      {ext&&<details className="studio-history">
        <summary>Call activity · Last 7 days</summary>
    <div className="zc-metrics">
      <Link to={tenantPath(tid,"phone?tab=calls")}><Metric icon={PhoneIncoming} label="Calls today" value={t?.total??"—"} note={t ? t.incoming+" in · "+t.outgoing+" out" : undefined}/></Link>
      <Link to={tenantPath(tid,"phone?tab=calls&filter=missed")}><Metric icon={PhoneMissed} label="Missed today" value={t?.missed??"—"} tone="rose" note={unseen?unseen+" unseen · all dates":"View missed calls"}/></Link>
      <Metric icon={Clock3} label="Talk time today" value={t?shortDuration(t.talk_seconds):"—"} tone="teal" note={ext ? "Extension "+ext : undefined}/>
      <Link to={tenantPath(tid,"team")}><Metric icon={MessageCircle} label="Unread messages" tone="violet" value={c?.enabled?c.unread:"—"} note={c?.enabled ? c.mentions+" mentions":"Chat unavailable"}/></Link>
    </div>
    {summary.isError&&<Retry retry={summary.refetch}/>}
        <Card className="overflow-hidden">
          <div className="desk-head">
            <div><h2>Call activity</h2><p>Last 7 days · {fmt(days[0])} – {fmt(days[6])}</p></div>
            <div className="desk-key"><span><i/>Incoming</span><span><i/>Outgoing</span></div>
          </div>
          <div className="desk-plot">
            <div className="desk-bars" role="group" aria-label="Filter recent calls by day">
              {week.map((b,i)=>{
                const n=b.calls.length;
                const incomplete=+b.day<oldest;
                const label=fmt(b.day)+" · "+b.incoming+" incoming, "+b.outgoing+" outgoing, "+b.missed+" missed"+(incomplete?" (partial)":"");
                return <button key={+b.day} type="button" aria-pressed={b===picked} title={label} aria-label={label} onClick={()=>pick(b===picked?null:+b.day)}>
                  <strong>{incomplete&&!n?"—":n+(incomplete?"+":"")}</strong>
                  <span><i style={{height:(b.outgoing/max*100)+"%"}}/><i style={{height:(b.incoming/max*100)+"%"}}/></span>
                  <small>{i===6?"Today":b.day.toLocaleDateString("en-GB", { timeZone: displayZone(), weekday:"short"})}</small>
                </button>
              })}
            </div>
            <div className="desk-snapshot" aria-live="polite">
              <span>{picked?fmt(picked.day):partial?"Loaded calls":"Last 7 days"}</span>
              <strong>{range.length} <small>{range.length===1?"call":"calls"}</small></strong>
              <div>{incoming} incoming · {range.length-incoming} outgoing</div>
              <div className="mt-2 border-t border-current/15 pt-2">{answered.length} answered · {answered.length?shortDuration(Math.round(talk/answered.length))+" avg. talk":"No talk time"}</div>
              {picked&&<button onClick={()=>pick(null)} className="mt-2 underline">Show all days</button>}
            </div>
          </div>
          {partial&&<div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-2 text-xs text-muted-fg">Showing the latest {calls.length} calls. Earlier days may be incomplete.<Button size="sm" variant="secondary" disabled={recent.isFetching} onClick={()=>void recent.fetchNextPage()}>Load earlier calls</Button></div>}
        </Card>
      </details>}
    </div>
    <div className="studio-stack"><Agenda tid={tid}/><PeoplePanel {...props}/></div>
  </div>
}

function Supervision({tid}:{tid:string}){
  const {live,status,simulated,lag}=useLive(tid);
  const [state,showState]=useState("all");
  if(!live) return <p className="rounded-xl border bg-card p-8 text-muted-fg" role="status">{status==="reconnecting"?"Live data unavailable. Reconnecting…":"Connecting to the contact center…"}</p>;
  const queues=[...live.queues.values()].sort((a,b)=>b.waiting-a.waiting || b.offered-a.offered);
  const agents=[...live.agents.values()].sort((a,b)=>(a.name||a.extension).localeCompare(b.name||b.extension));
  const total=queueTotals(queues);
  const highest=Math.max(1,...queues.map(q=>q.offered));
  return <>
    <div className="mb-3 flex items-center justify-between text-xs text-muted-fg"><span>Queue activity today</span><LiveIndicator status={status} lag={lag} simulated={simulated}/></div>
    <div className="zc-metrics">
      <Metric icon={Inbox} label="Waiting now" value={total.waiting} tone="amber" note={queues.length+" queues"}/>
      <Metric icon={Users} label="Available agents" value={agents.filter(a=>a.state==="available").length} tone="teal" note={agents.length+" on roster"}/>
      <Metric icon={PhoneIncoming} label="Answered" value={total.answered} note={total.abandoned+" abandoned"+(total.rate==null?"":" · "+total.rate+"% answered (completed)")}/>
      <Metric icon={Clock3} label="Average handle" value={total.aht===null?"—":shortDuration(total.aht)} tone="violet" note="Per answered call"/>
    </div>
    <div className="desk-strip">
      <div><b>{total.waiting ? total.waiting+" waiting · "+queues[0]?.name.replaceAll("_"," "):"No callers waiting"}</b><p>{agents.length && !agents.some(a=>a.state==="available")?"No agents are available to take a new call.":queues.filter(q=>q.waiting>0).length+" queues with callers waiting"}</p></div>
      <Link className="zc-link" to={tenantPath(tid,"reports?preset=today")}>Today's report <ArrowRight size={15}/></Link>
    </div>
    <div className="zc-twocol">
      <Card><CardHeader title="Queues" description="Answered and abandoned calls against total offered" action={<Link className="zc-link" to={tenantPath(tid,"wallboard")}>Wallboard <ArrowRight size={14}/></Link>}/>
        <CardBody>
          <div className="mb-4 flex gap-4 text-xs text-muted-fg"><span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-teal-500"/>Answered</span><span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-rose-400"/>Abandoned</span></div>
          {queues.map(q=><div key={q.id||q.name} className="mb-5">
            <div className="mb-2 flex flex-wrap justify-between gap-1"><b>{q.name.replaceAll("_"," ")}</b><span className="text-xs text-muted-fg">{q.waiting} waiting · {q.offered} offered</span></div>
            <div className="flex h-2 overflow-hidden rounded-full bg-muted" style={{width:Math.max(2,100*q.offered/highest)+"%"}}>
              <i className="bg-teal-500" style={{width:100*q.answered/Math.max(q.offered,1)+"%"}}/><i className="bg-rose-400" style={{width:100*q.abandoned/Math.max(q.offered,1)+"%"}}/>
            </div>
            <small className="mt-1 block text-muted-fg">{q.answered} answered · {q.abandoned} abandoned{q.service_level_pct!=null?" · SLA "+q.service_level_pct.toFixed(1)+"%":""}</small>
          </div>)}
          {!queues.length && <p>No queue activity yet</p>}
        </CardBody></Card>
      <Card><CardHeader title="Agent states" action={<select className="zc-select" aria-label="Filter by agent state" value={state} onChange={e=>showState(e.target.value)}><option value="all">All agents</option>{Array.from(new Set(agents.map(a=>a.state))).map(k=><option key={k} value={k}>{k.replaceAll("_"," ")} ({agents.filter(a=>a.state===k).length})</option>)}</select>}/><CardBody>{state!=="all"&&!agents.some(a=>a.state===state)&&<p>No agents in this state</p>}{agents.filter(a=>state==="all"||state===a.state).map(a=><div className="zc-contact" key={a.extension}><Avatar name={a.name||a.extension}/><span className="min-w-0 flex-1 truncate"><b>{a.name||a.extension}</b><small>{a.extension} · {a.handled} handled</small></span><StateChip state={a.state} reason={a.reason}/></div>)}{!agents.length&&"No agents connected"}</CardBody></Card>
    </div>
  </>
}

function Management({tid}:{tid:string}) {
  const overview=useQuery({queryKey:["overview",tid],queryFn:()=>api<Overview>("/tenants/"+tid+"/overview?time_zone="+encodeURIComponent(displayZone())),refetchInterval:30000});
  if(overview.isError)return <Retry retry={overview.refetch}/>;
  const data=overview.data;
  if(!data)return <Skeleton className="h-64"/>;
  const {today:t,counts}=data;
  const rate=answerRate(t.calls,t.answered,t.menu_only);
  const unanswered=t.calls-t.answered-t.menu_only;
  const menu=t.menu_only?t.menu_only+" reached the menu only":undefined;
  return <>
    <div className="zc-metrics">
      <Metric icon={Phone} label="Calls today" value={t.calls} note={counts.extensions+" extensions"}/>
      <Metric icon={PhoneIncoming} label="Answered" value={t.answered} tone="teal" note={counts.agents+" agents"}/>
      <Metric icon={PhoneMissed} label="Unanswered" value={unanswered} tone="rose" note={menu}/>
      <Metric icon={Clock3} label="Average talk" value={t.answered?shortDuration(t.avg_talk_seconds):"—"} tone="violet" note={shortDuration(t.talk_seconds)+" total"}/>
    </div>
    <div className="desk-strip"><div><b>{rate==null?"No calls today":rate+"% of calls answered today"}</b><p>{unanswered} unanswered{menu?" · "+menu+", not counted":""} · {shortDuration(t.talk_seconds)} of talk time</p></div><div className="flex flex-wrap gap-4"><Link className="zc-link" to={tenantPath(tid,"analytics?section=calls&time_period=today")}>Today's calls <ArrowRight size={15}/></Link><Link className="zc-link" to={tenantPath(tid,"reports?dashboard=agents")}>Agent report <ArrowRight size={15}/></Link>{publicPilot&&<Link className="zc-link" to={tenantPath(tid,"reports?view=daily")}>Daily briefing <ArrowRight size={15}/></Link>}</div></div>
    <div className="zc-twocol">
      <Card><CardHeader title="Call volume" description={"Last 24 hours · "+zoneName(data.time_zone)} action={<Link className="zc-link" to={tenantPath(tid,"analytics")}>Analytics <ArrowRight size={14}/></Link>}/><CardBody><CallVolume hours={data.hourly}/></CardBody></Card>
      <Card><CardHeader title="Answer rate" description="All calls today"/><CardBody><RatioRing rate={rate} label="Answered"/><Link className="zc-link justify-center" to={tenantPath(tid,"reports")}>Open reports <ArrowRight size={14}/></Link></CardBody></Card>
    </div>
    <Card className="mt-5"><CardHeader title="Latest interactions" action={<Link className="zc-link" to={tenantPath(tid,"calls?view=recordings")}>Recordings <ArrowRight size={14}/></Link>}/>
    <CardBody>{data.recent_calls.slice(0,5).map(r=><Link key={r.id} to={tenantPath(tid,"calls")} state={{number:r.caller_id_number||r.destination_number||""}} className="zc-contact hover:bg-subtle">
      <Phone size={16} className={r.answered?"text-success":r.menu_only?"text-muted-fg":"text-danger"}/><span className="min-w-0 flex-1 truncate">{r.caller_id_number||"Unknown"} → {r.destination_number}</span>
      <span className="text-xs">{r.answered?shortDuration(r.billsec):r.menu_only?"Menu only":"Unanswered"}</span><small>{relative(r.start_stamp)}</small>
    </Link>)}{!data.recent_calls.length&&"No recent calls"}</CardBody></Card>
  </>
}

export function WorkspaceHome(props:Props & {speedDial?:React.ReactNode}){
  const {me,tid}=props;
  const {phone}=usePhone();
  const showDial=!!phone && !!me.user.extension;
  const roles=rolesIn(me);
  const manager=roles.has("supervisor")||roles.has("tenant_admin");
  const [choice,setChoice]=useState("My day");
  const summary=useCallSummary(tid,!!me.user.extension);
  const unread=useQuery({queryKey:["voicemail",tid],queryFn:()=>api<{new:number;total:number;items:VoicemailMessage[]}>("/tenants/"+tid+"/me/voicemail"),enabled:!!me.user.extension,retry:false,refetchInterval:60000});
  const hour=partsOf(new Date()).hour;
  const greeting=hour<12?"Good morning":hour<18?"Good afternoon":"Good evening";
  return <div className="zc-home mx-auto max-w-[1650px] px-3 py-5 sm:px-6 sm:py-6">
    <div className="studio-greeting">
      <div><h1>{greeting}, {me.user.display_name.trim().split(/\s+/)[0]}</h1>
        <p>{[new Date().toLocaleDateString("en-GB", { timeZone: displayZone(), weekday:"long",month:"long",day:"numeric"}),summary.data?.missed_new ? summary.data.missed_new+" missed":null,unread.data?.new?unread.data.new+" new voicemail":null].filter(Boolean).join(" · ")}</p>
      </div>
      {phone&&me.user.extension&&<div className="studio-badges">
        <StatusDot status={phone.enabled?phone.status:"off"}/>
        <Link to={tenantPath(tid,"phone?tab=settings")}><Headphones size={15}/>Audio settings</Link>
      </div>}
    </div>
    {manager && <div className="zc-viewtabs">{[["My day",Users],["Supervision",Activity],["Management",ChartColumn]].map(([name,Icon])=>{
      const I=Icon as typeof Users;
      return <button key={String(name)} aria-pressed={name===choice} onClick={()=>setChoice(String(name))}><I size={16}/>{td(String(name))}</button>
    })}</div>}
    <div className={showDial&&choice==="My day"&&!phone.call?"studio-grid":""}>
    {showDial&&choice==="My day"&&!phone.call&&<div className="studio-stack"><HomePhone tid={tid} extension={me.user.extension!}/>{props.speedDial}</div>}
    <div className="min-w-0">
    {manager&&choice==="Management"?<Management tid={tid}/>:manager&&choice==="Supervision"?<Supervision tid={tid}/>:<Personal {...props}/>}
    </div></div>
  </div>
}

export function HomePhone({tid,extension}:{tid:string;extension:string}){
  const {phone:sp}=usePhone();
  if(!sp)return null;
  return <Card className="desk-phone min-w-0 overflow-hidden" data-testid="home-phone">
    <div className="p-5">
      <h2 className="studio-dial-label">Call a number or extension</h2>
      <Dialer tid={tid} sp={sp}/>
      <div className="studio-line"><span>Extension {extension}</span>{!sp.enabled ? <Button size="sm" onClick={()=>sp.setEnabled(true)}>Enable browser phone</Button> : sp.status==="failed" ? <Button size="sm" onClick={sp.retry}>Reconnect</Button>:<PhoneDetailsLink tid={tid}/>}</div>
    </div>
  </Card>
}
