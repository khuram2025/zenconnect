import { word } from "@/lib/words";
import {useQuery} from "@tanstack/react-query";
import {useEffect,useState} from "react";
import {useSearchParams} from "react-router-dom";
import {ArrowDownLeft,ArrowUpRight,Copy,Pause,Play,RefreshCw,Search,ShieldCheck} from "lucide-react";
import {api,errorText} from "@/lib/api";
import type {Trunk} from "@/lib/lines";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {sipHint} from "@/components/SignalDetails";

type Row={id:string;at:string;method:string;seq:string;cid:string;status:number|null;direction:"sent"|"received";transport:string;hop:string;src:string;dst:string;line:string;trunk:string|null};
const methods=["REGISTER","INVITE","ACK","BYE","CANCEL","PRACK","UPDATE","OPTIONS","INFO","REFER","NOTIFY"];
const options=(vals:string[])=>vals.map(v=><option key={v} value={v}>{v}</option>);
const timeOf=(at:string)=>new Date(at).toISOString().slice(11,23);
const hopName=(hop:string)=>hop==="pbx"?"PBX":hop==="probe"?"Direct check":"Phone / carrier";
const color=(r:Row)=>!r.status?"text-primary":r.status===401||r.status===407?"text-warning":r.status>=400?"text-danger":r.status>=200&&r.status<300?"text-success":"text-muted-fg";
const select="zc-select min-w-0 max-w-full w-full text-sm";
export function SipTrace({tid,trunks}:{tid:string;trunks:Trunk[]}){
  const [params,setParams]=useSearchParams();
  const [live,setLive]=useState(true);
  const [history,setHistory]=useState<string[]>([]);
  const [picked,pick]=useState<Row|null>(null);
  const [term,setTerm]=useState("");
  const [q,setQ]=useState("");
  const [code,setCode]=useState("");
  const [copied,setCopied]=useState("");
  const [dialog,setDialog]=useState("");
  const [filters,setFilters]=useState({method:"",trunk:params.get("traceTrunk")||"",direction:"",hop:"",window:"1440",call:params.get("traceCall")||""});
  function clearPage(){setHistory([]);pick(null);setCopied("")}
  function change(k:keyof typeof filters,v:string){clearPage();setFilters(s=>({...s,[k]:v}))}
  function reset(id=""){
    clearPage();setTerm("");setQ("");setCode("");setDialog(id);
    setFilters({method:"",trunk:"",direction:"",hop:"",window:"1440",call:""});
    const next=new URLSearchParams(params);next.delete("traceTrunk");next.delete("traceCall");setParams(next,{replace:true});
  }
  const query=new URLSearchParams();
  for(const [k,v] of Object.entries({...filters,q,code,dialog,before:history.at(-1)}))if(v)query.set(k,v);
  const url="/tenants/"+tid+"/sip-trace";
  const list=useQuery({queryKey:["sip-trace",tid,query.toString()],queryFn:()=>api<{items:Row[];more:boolean}>(url+"?"+query),gcTime:0,retry:1,refetchInterval:live&&!history.length?4000:false,refetchOnWindowFocus:live});
  const rows=list.data?.items??[];
  const active=picked??rows[0];
  const detail=useQuery({queryKey:["sip-message",tid,active?.id],queryFn:()=>api<{message:string}>(url+"/"+active!.id),enabled:!!active,gcTime:0,retry:1});
  useEffect(()=>setCopied(""),[active?.id]);
  const message=detail.data?.message;
  return <div className="min-w-0 space-y-4" data-testid="sip-trace">
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-base font-semibold">SIP message trace</h2><p className="text-xs text-muted-fg">Last 24 hours · UTC · Newest first · Directions relative to ZCC</p></div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={()=>{setLive(!live);setHistory([]);pick(null)}}>{live?<Pause className="h-4 w-4"/>:<Play className="h-4 w-4"/>}{live?"Pause updates":"Resume live"}</Button>
          <Button size="sm" variant="secondary" onClick={()=>void list.refetch()}><RefreshCw className="h-4 w-4"/>Refresh</Button>
        </div>
      </div>
      <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();clearPage();setQ(term.trim());setCode(code.trim())}}>
        <input type="search" aria-label="Search SIP messages" placeholder="Number, Call-ID, IP or message text" className="min-w-0 flex-1 rounded-lg border border-border bg-transparent px-3 py-2 text-sm" value={term} minLength={2} maxLength={160} onChange={e=>setTerm(e.target.value)}/>
        <Button size="sm" type="submit" disabled={!!term.trim()&&term.trim().length<2}><Search className="h-4 w-4"/>Search</Button>
        <Button size="sm" variant="ghost" type="button" onClick={()=>reset()}>Reset</Button>
      </form>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-3 xl:grid-cols-6">
        <select className={select} aria-label="Trace range" value={filters.window} onChange={e=>change("window",e.target.value)}>{[["5","Last 5 minutes"],["15","Last 15 minutes"],["60","Last hour"],["360","Last 6 hours"],["1440","Last 24 hours"]].map(([v,l])=><option value={v} key={v}>{l}</option>)}</select>
        <select className={select} aria-label="Trace trunk" value={filters.trunk} onChange={e=>change("trunk",e.target.value)}><option value="">All trunks &amp; phones</option>{trunks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select>
        <select className={select} aria-label="SIP method" value={filters.method} onChange={e=>change("method",e.target.value)}><option value="">All methods</option>{options(methods)}</select>
        <select className={select} aria-label="SIP direction" value={filters.direction} onChange={e=>change("direction",e.target.value)}><option value="">Both directions</option><option value="sent">Sent</option><option value="received">Received</option></select>
        <select className={select} aria-label="Network hop" value={filters.hop} onChange={e=>change("hop",e.target.value)}><option value="">All hops</option><option value="peer">Phone / carrier</option><option value="pbx">PBX</option><option value="probe">Direct check</option></select>
        <select className={select} aria-label="SIP response" value={code} onChange={e=>{clearPage();setCode(e.target.value)}}><option value="">All responses</option>{options(["1xx","2xx","3xx","4xx","5xx","6xx","100","180","183","200","401","403","404","407","408","423","480","486","487","488","500","503","603"])}</select>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-fg">
        <ShieldCheck className="h-4 w-4"/>Admin only · Sensitive headers, keypad input and media keys are hidden. No audio.
        {(filters.call||dialog||q)&&<button className="font-medium text-primary" onClick={()=>reset()}>{filters.call?"Selected call":dialog?"Selected Call-ID":"Search active"} · Clear</button>}
      </div>
    </Card>
    {list.isError?<Card className="p-5 text-danger" role="alert">{errorText(list.error)}</Card>:list.isLoading?<Card className="p-5">Loading messages…</Card>:!active?<Card className="p-8 text-center"><strong>No matching SIP messages</strong><p className="mt-2 text-sm text-muted-fg">Check the filters or wait for a call or registration. Only attributed traffic captured in the last 24 hours is available.</p></Card>:
    <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(320px,2fr)_minmax(0,3fr)]">
      <Card className="min-w-0 overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-4 py-3 text-xs"><b>{rows.length}{list.data?.more?"+":""} messages</b><span className="text-muted-fg">{history.length?"Earlier page":live?"Refresh every 4s":"Updates paused"}</span></div>
        <div className="max-h-[340px] overflow-y-auto xl:max-h-[600px]" data-testid="sip-rows">
          {rows.map(r=><button type="button" key={r.id} aria-pressed={active.id===r.id} className={"block w-full min-w-0 border-b border-border px-3 py-3 text-left hover:bg-subtle "+(active.id===r.id?"bg-primary/10":"")} onClick={()=>{pick(r);setLive(false)}}>
            <span className="flex flex-wrap items-center gap-1.5 text-xs">
              {r.direction==="sent"?<ArrowUpRight className="h-4 w-4 text-primary"/>:<ArrowDownLeft className="h-4 w-4 text-success"/>}
              <span className="capitalize">{word(r.direction)}</span><b className={color(r)}>{r.status||""} {r.method}</b>
              <time className="ml-auto font-mono text-muted-fg">{timeOf(r.at)}</time>
            </span>
            <span className="mt-1 block truncate text-[13px] font-medium">{r.line}</span>
            <span className="mt-1 block truncate text-xs text-muted-fg">{r.transport} · {r.trunk||hopName(r.hop)} · CSeq {r.seq}</span>
          </button>)}
        </div>
        <div className="flex items-center justify-between p-2">
          <Button size="sm" variant="ghost" disabled={!history.length} onClick={()=>{pick(null);setHistory(h=>h.slice(0,-1))}}>Newer</Button>
          <Button size="sm" variant="ghost" disabled={!list.data?.more} onClick={()=>{pick(null);setLive(false);setHistory(h=>[...h,rows.at(-1)!.id])}}>Older</Button>
        </div>
      </Card>
      <Card className="min-w-0 space-y-3 p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Raw SIP message</h3>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={()=>{reset(active.id);pick(active);setLive(false)}}>Follow Call-ID</Button>
            <Button size="sm" variant="secondary" disabled={!message} onClick={async()=>{try{await navigator.clipboard.writeText(message!);setCopied("Copied")}catch{setCopied("Select text to copy")}}}><Copy className="h-4 w-4"/>{copied||"Copy"}</Button>
          </div>
        </div>
        <div className="space-y-1 break-all text-xs text-muted-fg">
          <p><b className={color(active)}>{active.method} {active.status}</b> · {new Date(active.at).toISOString()} · {active.transport} · {hopName(active.hop)}</p>
          <p className="font-mono">{active.src} → {active.dst}</p>
          <p>Call-ID {active.cid}</p>
        </div>
        {active.status&&<div className="rounded-lg bg-subtle p-3 text-xs">{sipHint(active.status)}</div>}
        {detail.isError?<p role="alert">{errorText(detail.error)}</p>:<pre data-testid="sip-message" className="max-h-[510px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950 p-4 font-mono text-xs leading-5 text-slate-100" dir="ltr">{message??"Loading message…"}</pre>}
        <p className="text-xs text-muted-fg">Headers keep their original order. Redaction changes the visible length. A message sent to the PBX does not confirm a carrier response.</p>
      </Card>
    </div>}
  </div>
}
