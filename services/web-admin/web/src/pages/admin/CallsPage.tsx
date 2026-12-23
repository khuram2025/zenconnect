import { word } from "@/lib/words";
import { SignalDetails, type CallStats, type LogRow } from "@/components/SignalDetails";
import * as Dialog from "@radix-ui/react-dialog";
import type {Trunk} from "@/lib/lines";
import { RecordingsLibrary } from "./RecordingsLibrary";
import { useSearchParams, useLocation } from "react-router-dom";
import { Clock3, Disc3, RefreshCw } from "lucide-react";
import { Metric } from "@/components/Insights";
import { type Outcome } from "@/lib/insights";
import { Fragment, useEffect, useState } from "react";
import { useInfiniteQuery,useQuery } from "@tanstack/react-query";
import { FileText, Lock, PhoneCall, PhoneIncoming, PhoneMissed, Play, Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Cdr, Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import { CallDetail } from "@/components/CallDetail";
import { useServiceAvailable } from "@/lib/svc";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime, duration } from "@/lib/format";
import { answerRate } from "@server/lib/call-outcome";
import { parseYmd, zoneName } from "@/lib/zone";

const CAUSE: Record<string, string> = {
  NORMAL_CLEARING: "Completed",
  ORIGINATOR_CANCEL: "Caller hung up",
  NO_ANSWER: "No answer",
  USER_BUSY: "Busy",
  NO_USER_RESPONSE: "Not reachable",
  CALL_REJECTED: "Rejected",
  UNALLOCATED_NUMBER: "Number not found",
};

export function CallsPage() {
  const [params]=useSearchParams();
  const loc=useLocation();
  const number=typeof loc.state?.number==="string"?loc.state.number:"";
  if (params.get("view")==="recordings") return <RecordingsLibrary/>;
  return <CallList key={loc.key} number={number}/>;
}

/** Team call history. Recordings (view=recordings) have their own page: RecordingsLibrary. */
function CallList({number}:{number:string}) {
  const tid = useTenantId();
  const [filter,setFilter]=useState<Outcome>("all");
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const [route,setRoute]=useState("");
  const [q, setQ] = useState(number);
  const [search,change]=useState(number);
  const [playing, setPlaying] = useState<string | null>(null);
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor") || roles.has("quality");
  const insights = useServiceAvailable("conv-intel");
  const [url]=useSearchParams();
  const [trunk,setTrunk]=useState(url.get("trunk")||"");
  const [direction,setDirection]=useState("");
  const [code,setCode]=useState("");
  const [signal,setSignal]=useState("");
  const [cause,setCause]=useState("");
  const [inspect,setInspect]=useState<LogRow|null>(null);
  const trunks=useQuery({queryKey:["trunks",tid],queryFn:()=>api<Page<Trunk>>("/tenants/"+tid+"/trunks")});
  const params=new URLSearchParams({q:search,limit:"50",outcome:filter,metrics:"1"});
  for(const [key,value] of Object.entries({direction,route,trunk,code,cause,signal}))if(value)params.set(key,value);
  if(from)params.set("from",parseYmd(from).toISOString());
  if(to)params.set("until",parseYmd(to,1).toISOString());
  const query = useInfiniteQuery({
    queryKey: ["cdrs",tid,admin,params.toString()],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<LogRow>&{metrics?:CallStats}>("/tenants/"+tid+"/cdrs?"+params+(pageParam?"&cursor="+encodeURIComponent(pageParam):"")),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const rows=query.data?.pages.flatMap(p=>p.items)??[];
  const summary=query.data?.pages[0]?.metrics;
  const stats={...summary,rate:summary?answerRate(summary.total,summary.answered,summary.menu_only):null};
  const routes=Array.from(new Set([...(summary?.routes??[]),route].filter(Boolean))).sort();
  const unavailable=!summary||query.isError;
  const canPlay=me?.user.recording_playback_allowed===true;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Team call history" description={admin?"Search a number, call UUID or SIP Call-ID. Totals include all matching records.":"Search a number or call UUID. Totals include all matching records."}
        actions={<Button variant="secondary" onClick={()=>void query.refetch()} loading={query.isFetching&&!query.isFetchingNextPage}><RefreshCw size={15}/>Refresh</Button>}/>
      <div className="zc-metrics">
        <Metric label="Matching calls" icon={PhoneCall} value={unavailable?"—":stats.total??0}/>
        <Metric label="Answer rate" icon={PhoneIncoming} tone="teal" value={unavailable||stats.rate==null?"—":stats.rate+"%"} note={unavailable?undefined:stats.answered+" answered"+(stats.menu_only?" · "+stats.menu_only+" menu only, not counted":"")}/>
        <Metric label="Average talk" icon={Clock3} tone="amber" value={unavailable||stats.average==null?"—":duration(stats.average)}/>
        <Metric label="Recorded" icon={Disc3} tone="violet" value={unavailable?"—":stats.recorded??0}/>
      </div>
      {admin&&inspect&&<Dialog.Root open onOpenChange={v=>{if(!v)setInspect(null)}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-slate-950/50"/>
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 max-h-[92dvh] w-[min(680px,95vw)] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-2xl bg-card p-5 shadow-2xl">
          <Dialog.Title className="mb-4 pr-8 text-lg font-semibold">{inspect.caller_id_number||"Unknown"} → {inspect.destination_number}</Dialog.Title>
          <Dialog.Close aria-label="Close log" className="absolute right-4 top-4 rounded-lg p-2 hover:bg-muted"><X size={18}/></Dialog.Close>
          <SignalDetails tid={tid} c={inspect}/>
        </Dialog.Content>
      </Dialog.Portal></Dialog.Root>}
      <Card>
        <form
          className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            setPlaying(null);
            change(q.trim());
          }}
        >
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Number or call UUID" className="pl-9" aria-label="Search calls by number" />
          </div>
          <Button type="submit" variant="secondary">Search</Button>
          {<select className="zc-select" aria-label="Call outcome" value={filter} onChange={e=>{setFilter(e.target.value as Outcome);setPlaying(null)}}>
            <option value="all">All outcomes</option><option value="answered">Answered</option><option value="unanswered">Unanswered</option><option value="menu_only">Reached the menu only</option><option value="recordings">Recorded only</option>
          </select>}
          <select className="zc-select" aria-label="Call route" value={route} onChange={e=>{setRoute(e.target.value);setPlaying(null)}}><option value="">All routes</option>{routes.map(r=><option key={r}>{r}</option>)}</select>
          <label className="text-xs text-muted-fg">From <input className="zc-select" type="date" max={to||undefined} value={from} onChange={e=>{setFrom(e.target.value);setPlaying(null)}}/></label>
          <label className="text-xs text-muted-fg">To <input className="zc-select" type="date" min={from||undefined} value={to} onChange={e=>{setTo(e.target.value);setPlaying(null)}}/></label>
          <select className="zc-select max-w-full" aria-label="Direction" value={direction} onChange={e=>setDirection(e.target.value)}>
            <option value="">All directions</option>{["internal","inbound","outbound"].map(v=><option key={v} value={v}>{v}</option>)}
          </select>
          <select className="zc-select max-w-full" aria-label="Trunk" value={trunk} onChange={e=>setTrunk(e.target.value)}>
            <option value="">All trunks</option>{trunks.data?.items.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <select className="zc-select" aria-label="SIP outcome" value={code} onChange={e=>setCode(e.target.value)}>
            <option value="">All CDR codes</option>{["1xx","2xx","3xx","4xx","5xx","6xx","none",...new Set([code,...(summary?.codes??[]).map(x=>String(x.code??""))].filter(x=>/^\d{3}$/.test(x)))].map(v=><option key={v} value={v}>{v==="none"?"No SIP code":"SIP "+v}</option>)}
          </select>
          {admin&&<select className="zc-select max-w-full" aria-label="PBX signaling" value={signal} onChange={e=>setSignal(e.target.value)}>
            <option value="">All calls</option><option value="any">Has signaling log</option>
            {["1xx","2xx","3xx","4xx","5xx","6xx",...Array.from(new Set([signal,...(summary?.observed??[]).map(x=>String(x.code))].filter(x=>/^\d{3}$/.test(x))))].map(x=><option key={x} value={x}>PBX status {x}</option>)}
          </select>}
          {cause&&<button type="button" className="text-xs font-medium text-primary" onClick={()=>setCause("")}>{cause} ×</button>}
          {(q||search||from||to||route||code||cause||signal||trunk||direction||filter!=="all") && <Button type="button" variant="ghost" onClick={() => { setQ("");setRoute("");setSignal("");setCause("");setCode("");setDirection("");setTrunk("");setPlaying(null);setFrom("");setTo("");setFilter("all");change(""); }}>Reset</Button>}
        </form>
        {summary&&<div className="space-y-2 border-b border-border bg-subtle/50 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2"><b>CDR SIP codes</b>{summary.codes?.map(x=><button key={x.code??"none"} className="rounded-md border border-border bg-card px-2 py-1 hover:text-primary" onClick={()=>setCode(String(x.code??"none"))}>{x.code??"Not reported"} · {x.n}</button>)}</div>
          {admin&&!!summary.observed?.length&&<div className="flex flex-wrap items-center gap-2"><b>PBX leg statuses · 7 days</b>{summary.observed.map(x=><button key={x.code} className="rounded-md border border-border bg-card px-2 py-1 hover:text-primary" onClick={()=>setSignal(String(x.code))}>SIP {x.code} · {x.n}</button>)}</div>}
          {!!summary.causes?.length&&<div className="flex flex-wrap items-center gap-2"><b>Unanswered calls</b>{summary.causes.map(x=><button className="rounded-md border border-border bg-card px-2 py-1 hover:text-primary" key={x.cause} onClick={()=>setCause(x.cause)}>{x.cause.replace(/_/g," ")} · {x.n}</button>)}</div>}
          <p className="text-muted-fg" aria-live="polite">Showing {rows.length} of {summary.total} matching calls · {duration(summary.seconds)} total talk time · {zoneName()}</p>
        </div>}
        {query.isError && <div role="alert" className="p-5 text-danger">Call history unavailable. <button onClick={()=>void query.refetch()} className="underline">Retry</button></div>}
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : query.isError&&!rows.length ? null : rows.length === 0 ? (
          <EmptyState icon={<PhoneCall />} title={rows.length?"No matching calls in this selection":"No calls found"} description={query.hasNextPage?"Try loading more records or changing your filters.":"Change your search or date range."} />
        ) : (
          <Table>
            <thead><tr><Th>Started</Th>{admin&&<Th>Call log</Th>}<Th>From</Th><Th>To</Th><Th>Result</Th><Th className="text-right">Talk time</Th><Th className="text-right">Total</Th><Th>Route / trunk</Th><Th className="w-px text-right">Recording</Th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const answered = c.answered;
                return (
                  <Fragment key={c.id}>
                  <tr className={playing === c.id ? "bg-subtle/60" : "hover:bg-subtle/60"}>
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(c.start_stamp)}</Td>
                    {admin&&<Td><Button variant="secondary" size="sm" data-testid="call-log" onClick={()=>setInspect(c)}>{c.leg_codes?.length?"SIP "+c.leg_codes.join(" / "):c.sip_code?"CDR "+c.sip_code:"SIP log"}</Button></Td>}
                    <Td className="font-mono">{c.caller_id_number ?? "Unknown"}</Td>
                    <Td className="font-mono">{c.destination_number}</Td>
                    <Td>
                      <span className="inline-flex items-center gap-2">
                        {answered ? <PhoneIncoming className="h-4 w-4 text-success" /> : c.menu_only ? <PhoneIncoming className="h-4 w-4 text-muted-fg" /> : <PhoneMissed className="h-4 w-4 text-danger" />}
                        <span>{answered ? "Answered" : c.menu_only ? "Menu only" : CAUSE[c.hangup_cause ?? ""] ?? c.hangup_cause ?? "Not answered"}</span>
                      </span>
                    </Td>
                    <Td className="text-right tabular">{answered ? duration(c.talk_seconds) : "–"}</Td>
                    <Td className="text-right tabular text-muted-fg">{duration(c.duration)}</Td>
                    <Td>{c.trunk_name&&<div>{c.trunk_name}</div>}{c.direction&&<div className="text-xs text-muted-fg">{word(c.direction)}</div>}{c.route_tag ? <Badge>{c.route_tag}</Badge> : <span className="text-muted-fg">Direct</span>}</Td>
                    <Td className="text-right">
                      {c.recorded || (answered && insights) ? (
                        <Tip label={playing === c.id ? "Close" : c.recorded && canPlay ? "Play recording" : "See available call details"}>
                          <Button
                            variant={playing === c.id ? "secondary" : "ghost"}
                            size="sm"
                            aria-label={playing === c.id ? "Close call details" : `Open call from ${c.caller_id_number ?? "unknown"}`}
                            onClick={() => setPlaying((p) => (p === c.id ? null : c.id))}
                          >
                            {playing === c.id ? <X className="h-4 w-4" /> : c.recorded && canPlay ? <Play className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                            {playing === c.id ? "Close" : c.recorded && canPlay ? "Play" : "Details"}
                          </Button>
                        </Tip>
                      ) : (
                        <span className="whitespace-nowrap text-[12px] text-muted-fg">Not recorded</span>
                      )}
                    </Td>
                  </tr>
                  {playing === c.id && (
                    <tr className="bg-subtle/60">
                      <td colSpan={admin?9:8} className="px-5 pb-3 pt-0">
                        <CallDetail
                          tid={tid}
                          callId={c.call_uuid}
                          audioSrc={c.recorded && canPlay ? `/api/v1/tenants/${tid}/cdrs/${c.id}/recording` : undefined}
                          fallbackSeconds={c.billsec}
                          privileged={privileged}
                          admin={admin}
                          autoPlay={c.recorded && canPlay}
                        />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </Table>
        )}
        {query.hasNextPage && (
          <div className="flex justify-center border-t border-border p-3">
            <Button variant="ghost" loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
