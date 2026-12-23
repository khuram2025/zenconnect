import {useQuery} from "@tanstack/react-query";
import {Link} from "react-router-dom";
import {api} from "@/lib/api";
import {tenantPath} from "@/lib/session";
import {dateTime,duration} from "@/lib/format";
import type {Cdr} from "@/lib/types";

export type LogRow=Cdr & {
  leg_codes?:number[];direction:string|null;trunk_id:string|null;trunk_name:string|null;sip_code:number|null;
  raw_destination:string|null;read_codec:string|null;write_codec:string|null;
  pdd_ms:number|null;mos:number|null;jitter_ms:number|null;loss_pct:number|null;
};
export type CallStats={total:number;answered:number;menu_only:number;recorded:number;average:number|null;seconds:number;
  observed?:{code:number;n:number}[];routes?:string[];codes?:{code:number|null;n:number}[];causes?:{cause:string;n:number}[]};
export type Signal={at:string;leg:string;method:string;sip_status:number|null;phrase:string|null;source:string;disposition:string|null;q850:number|null;trunk:string|null};
const hints:Record<number,string>={
  200:"Successful response",400:"Request not accepted. Review the number format and SIP domain.",
  401:"Authentication challenge. Check whether a retry succeeded before changing credentials.",
  403:"Forbidden. Review carrier permissions, caller ID and allowed source addresses.",
  404:"Destination not found. Check numbering, prefixes and the SIP domain.",
  405:"Method not supported. Some carriers disable OPTIONS.",
  407:"Proxy authentication challenge. Check the subsequent exchange and proxy settings.",
  408:"Timeout. Check carrier reachability, transport and routing.",
  423:"Registration interval too short. Check the carrier’s minimum expiry.",
  480:"Destination temporarily unavailable. Check registration and availability.",
  484:"Address incomplete. Check dialling rules and prefixes.",
  486:"Destination busy.",487:"Request terminated, often after cancellation or another leg answering.",
  488:"Media offer rejected. Check codecs, SRTP and media policy.",
  500:"Server error. Review the timestamp and call ID with the provider.",
  502:"Gateway error. Check the upstream route.",503:"Service unavailable. Check capacity, route and failover.",
  504:"Upstream timeout. Check the next hop.",603:"Call declined."
};
export function sipHint(code?:number|null){return code?hints[code]??"Check the source and reason phrase in the event log.":null}
export function SignalDetails({tid,c}:{tid:string;c:LogRow}){
  const log=useQuery({queryKey:["signaling",tid,c.id],queryFn:()=>api<{sip_call_id:string|null;items:Signal[]}>("/tenants/"+tid+"/cdrs/"+c.id+"/signaling"),retry:1,gcTime:0});
  const fields:Record<string,string|number|null>={
    "Call UUID":c.call_uuid,"SIP Call-ID":log.data?.sip_call_id??null,
    "Call direction":c.direction,"Route":c.route_tag||"Direct","PBX destination":c.raw_destination,
    "Hangup cause":c.hangup_cause,"CDR SIP code":c.sip_code,"Read / write codec":[c.read_codec||"—",c.write_codec||"—"].join(" / "),
    "Post-dial delay":c.pdd_ms==null?null:c.pdd_ms+" ms","Audio quality (MOS)":c.mos,
    "Jitter":c.jitter_ms==null?null:c.jitter_ms+" ms","Packet loss":c.loss_pct==null?null:c.loss_pct+"%"
  };
  return <section className="space-y-3 text-[13px]" data-testid="signal-details">
    <div className="flex flex-wrap items-center justify-between gap-2"><b>Call diagnostics</b>
      {c.trunk_id&&<Link className="font-semibold text-primary" to={tenantPath(tid,"lines?tab=trunks&health="+c.trunk_id)}>{c.trunk_name||"Trunk"} · Troubleshoot →</Link>}
    </div>
    <div className="rounded-xl border border-border bg-subtle p-3">
      <div className="flex flex-wrap gap-x-4 gap-y-1"><span>Started {dateTime(c.start_stamp)}</span>
      <span>{c.answered&&c.answer_stamp?"Answered "+dateTime(c.answer_stamp):c.menu_only?"Reached the menu only":"Unanswered"}</span><span>Ended {dateTime(c.end_stamp)}</span>
      <span>Talk {duration(c.talk_seconds)}</span></div>
      <dl className="mt-3 grid gap-2 sm:grid-cols-2">{Object.entries(fields).map(([k,v])=><div key={k} className="min-w-0"><dt className="text-xs text-muted-fg">{k}</dt><dd className="break-all font-mono text-xs">{v??"—"}</dd></div>)}</dl>
    </div>
    <p className="text-xs text-muted-fg">A call record can contain an inferred SIP code. Only reported signaling fields appear below. {sipHint(c.sip_code)}</p>
    <Link data-testid="trace-call" className="inline-block font-medium text-primary" to={tenantPath(tid,"lines?tab=trace&traceCall="+c.call_uuid)}>View raw SIP messages for this call →</Link>
    <div className="flex items-center justify-between"><b>Signaling log · UTC</b><button type="button" className="text-primary" onClick={()=>void log.refetch()}>Reload</button></div>
    {log.isPending?"Loading…":log.isError?<div role="alert">Unable to load signaling.</div>:!log.data.items.length?<p>No signaling saved for this call.</p>:
      <div className="space-y-2">{log.data.items.map((s,i)=><div key={i} className="rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-100">
        <div className="text-sky-300">{new Date(s.at).toISOString()} · {s.leg} leg {s.trunk||""}</div>
        <div>{s.method} · {s.source} {s.sip_status??""} {s.phrase}</div>
        <div>{s.disposition||"No disposition"} · Q.850 {s.q850??"—"}</div>
        {s.sip_status&&<p className="mt-1 font-sans text-slate-300">{sipHint(s.sip_status)}</p>}
      </div>)}</div>}
    <p className="text-xs text-muted-fg">Seven-day history of PBX leg events. A local hangup does not establish a carrier response. Sensitive headers and media are excluded.</p>
  </section>;
}
