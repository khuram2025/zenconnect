import { fromServer } from "@/i18n";
import { displayZone } from "@/lib/zone";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Activity, AlertTriangle, Network, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import type { Trunk } from "@/lib/lines";
import { judgeTrunk } from "@server/lib/trunk-status";
import { Button } from "@/components/ui/button";

type State = "up" | "down" | "degraded" | "unknown" | "off";
type Sample = { at:string; state:State; detail:string; interface:string|null; link:boolean|null; code:number|null; rtt_ms:number|null; registration:string|null };
type MonitorRow = { trunk_id:string; server_time:string; history:Sample[]|null; reply_at:string|null; code:number|null; rtt_ms:number|null; inbound_at:string|null; outbound_at:string|null; last_call_at:string|null; last_up_at:string|null; live:{in:number;out:number;total:number;at:string}|null };
const styles = {
  up: {label:"Operational", dot:"bg-success", text:"text-success", bg:"bg-success/5 border-success/25"},
  down: {label:"Disconnected",dot:"bg-danger", text:"text-danger", bg:"bg-danger/5 border-danger/25"},
  degraded: {label:"Degraded",dot:"bg-warning",text:"text-warning",bg:"bg-warning/5 border-warning/25"},
  unknown: {label:"Unknown",dot:"bg-muted-fg",text:"text-muted-fg",bg:"bg-subtle border-border"},
  off: {label:"Disabled",dot:"bg-muted-fg",text:"text-muted-fg",bg:"bg-subtle border-border"}
};
const clock = (s:string) => new Date(s).toLocaleTimeString([], { timeZone: displayZone(), hour:"2-digit",minute:"2-digit",second:"2-digit"});
const stamp = (s?:string|null) => s ? new Date(s).toLocaleString([], { timeZone: displayZone(), month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"}) : "No record";

export function useTrunkMonitor(tid:string) {
  const q=useQuery({queryKey:["trunk-monitor",tid],queryFn:()=>api<{items:MonitorRow[]}>("/tenants/"+tid+"/trunk-monitor"),refetchInterval:10000,retry:1,staleTime:4000});
  const [,tick]=useState(0);
  useEffect(()=>{const t=setInterval(()=>tick(n=>n+1),5000);return ()=>clearInterval(t)},[]);
  function read(t:Trunk) {
    const row=q.data?.items.find(r=>r.trunk_id===t.id);
    const sample=row?.history?.[0];
    const now=row?Date.parse(row.server_time)+Math.max(0,Date.now()-q.dataUpdatedAt):0;
    const fresh=!!sample && !q.isError && now-Date.parse(sample.at)<75000 && Date.parse(sample.at)>=Date.parse(t.updated_at);
    const live=row?.live&&!q.isError&&now-Date.parse(row.live.at)<30000?row.live:null;
    const checked=!t.enabled?"Automatic checks are paused.":q.isError?"Monitoring feed unavailable.":fresh?sample.detail:sample?"Waiting for a fresh check.":"Awaiting the first check.";
    // The checks are only a sign: a trunk that carries calls works, and not knowing is not a fault.
    const verdict=judgeTrunk({enabled:t.enabled,state:fresh&&sample.state!=="off"?sample.state:"unknown",detail:checked,link:fresh?sample.link:null,code:fresh?sample.code:null,
      registration:fresh?sample.registration:null,last_call_at:q.isError?null:row?.last_call_at??null,last_up_at:row?.last_up_at??null},now);
    return {...styles[verdict.state],...verdict,detail:fromServer(verdict.detail),label:verdict.by_calls?"Working":styles[verdict.state].label,row,sample,fresh,live};
  }
  return {read,refresh:()=>void q.refetch(),loading:q.isFetching,error:q.isError};
}
type Feed=ReturnType<typeof useTrunkMonitor>;
export function MonitorBar({feed,items}:{feed:Feed;items:Trunk[]}) {
  const alerts=items.filter(t=>["down","degraded"].includes(feed.read(t).state));
  return <div className="mb-4 space-y-3">
    <div className="flex flex-wrap items-center gap-3 text-[13px]">
      <span className="flex items-center gap-2 font-semibold"><Activity size={16} className="text-primary"/>Live SIP monitoring</span>
      <span className="text-muted-fg">Checks every 30 seconds · Updates every 10 seconds</span>
      <Button className="ml-auto" variant="secondary" size="sm" onClick={feed.refresh} disabled={feed.loading}><RefreshCw size={14}/>Refresh status</Button>
    </div>
    {(alerts.length>0 || feed.error) && <div role="status" className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/5 px-4 py-3 text-sm"><AlertTriangle className="mt-0.5 shrink-0 text-warning" size={16}/>
      <span>{feed.error?"Monitoring feed unavailable. Live status cannot be confirmed.":alerts.map(t=>t.name+" · "+feed.read(t).label).join("  /  ")}</span></div>}
  </div>
}

export function ConnectionCard({trunk:t,feed}:{trunk:Trunk;feed:Feed}){
  const {state,bg,text,dot,label,row,sample,detail,fresh,live}=feed.read(t);
  const reg=sample?.registration;
  const history=row?.history??[];
  const room=(max:number|null,count:number)=>max==null?"No limit":Math.max(0,max-count)+" free";
  const free=(max:number|null,count:number)=>{
    const available=Math.min(max==null?Infinity:max-count,t.max_channels==null?Infinity:t.max_channels-(live?.total??0));
    return Number.isFinite(available)?Math.max(0,available)+" free":"No limit";
  };
  const link=sample?.link;
  const facts=[
    ["Carrier link",fresh&&link!=null?(sample?.interface+" · "+(link?"Up":"Down")):"Unverified"],
    ["Registration",t.auth_mode==="ip"?"IP authentication":!t.register?"Off":!fresh?"Unknown":reg==="up"?"Registered":reg==="registering"?"Registering":reg==="failed"?"Failed":"Unknown"],
    ["Latest OPTIONS",fresh&&sample?.code?"SIP "+sample.code+" · "+sample.rtt_ms+" ms":fresh&&link===false?"Skipped · link down":fresh&&state!=="unknown"?"No reply":"Unverified"],
    ["Active calls",live?live.total+" · "+room(t.max_channels,live.total):"Not reporting"],
    ["Inbound",live&&t.allow_inbound?live.in+" active · "+free(t.max_inbound,live.in):t.allow_inbound?"Not reporting":"Off"],
    ["Outbound",live&&t.allow_outbound?live.out+" active · "+free(t.max_outbound,live.out):t.allow_outbound?"Not reporting":"Off"],
    ["Last inbound answer",stamp(row?.inbound_at)],["Last outbound answer",stamp(row?.outbound_at)]
  ];
  return <section data-testid="trunk-monitor" data-state={state} className={"my-3 rounded-xl border px-4 py-3 "+bg}>
    <header className="flex flex-wrap items-center justify-between gap-1">
      <strong className={"flex items-center gap-2 text-[15px] "+text}><span className={"size-2.5 rounded-full "+dot}/>{label}</strong>
      {sample&&t.enabled&&<span className="text-xs text-muted-fg">Checked {clock(sample.at)}</span>}
    </header>
    <div className="mt-1 text-[13px]">{detail}</div>
    {t.enabled&&<>
      <dl className="my-3 grid grid-cols-2 gap-3 border-y border-border py-3 text-[12.5px]">{facts.map(([key,value])=><div key={key}><dt className="text-xs text-muted-fg">{key}</dt><dd className="mt-0.5 break-words font-medium">{value}</dd></div>)}</dl>
      {row?.reply_at&&row.reply_at!==sample?.at&&<p className="mb-2 text-xs text-muted-fg">Previous reply · SIP {row.code} · {row.rtt_ms} ms · {stamp(row.reply_at)}</p>}
      <details>
        <summary className="cursor-pointer text-xs font-semibold"><Network size={13} className="mx-1 inline"/>Connectivity history · {history.length} checks</summary>
        <div className="mt-2 max-h-52 space-y-2 overflow-auto text-xs">
          {history.map(h=><div key={h.at} className="border-b border-border pb-2"><span className="tabular">{clock(h.at)}</span> · <b className={styles[h.state].text}>{styles[h.state].label}</b> {h.code&&" · SIP "+h.code+" · "+h.rtt_ms+" ms"}<p className="text-muted-fg">{h.detail}</p></div>)}
          {!history.length && "No checks recorded yet."}
        </div>
      </details>
      <div className="mt-2 flex gap-[3px]" aria-hidden>{Array.from({length:30},(_,i)=>{const h=history[29-i];return <span key={i} title={h?clock(h.at)+" · "+styles[h.state].label:undefined} className={"h-3 flex-1 rounded-sm "+(h?styles[h.state].dot:"bg-muted-fg/15")}/>})}</div>
    </>}
  </section>
}
