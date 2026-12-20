import {LiveReception} from "./LiveReception";
import {VoicePractice} from "./VoicePractice";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { AlertCircle, CheckCircle2, FlaskConical, RefreshCw, ShieldCheck } from "lucide-react";

const scenarios=[
 ["complaint","Missed bus · new complaint"],["timeout","Lost receipt after commit"],
 ["schedule","Public timetable"],["stale","Expired trip information"],
 ["denied","Booking ownership mismatch"],["refund","Refund request"],
 ["handoff","Ask for a person"],["fault","Speech outage"],["optout","Decline recording"],
 ["sensitive","Sensitive information"],["review","Review, appeal and coaching"]
].map(([value,label])=>({value:value!,label:label!}));
const actions:Record<string,string>={verify:"Check demo identity",clarify:"Use demo route and date",confirm:"Simulate caller confirmation",approve:"Approve training case",reconcile:"Find original receipt",human:"Hand off",cancel:"Withdraw",revise:"Correct trip",challenge:"Dispute finding",correct:"Correct from evidence",coach:"Assign practice",recheck:"Check second example"};
interface Run{
 id:string;lang:"ar"|"en";scenario:string;stage:string;revision:number;actions:string[];
 expires:number|null;data:{next:string;summary:string;reason:string;reference:string;trip?:string;verified?:boolean;receipt?:string;owner?:string;coachDue?:string;match?:{via:string;similarity:number|null}}
}
interface Lab{
 runs:Run[];stats:{runs:number;receipts:number;escalated:number;unresolved:number};
 qa:{total:number;approved:number;waiting:number};events:{run_id:string;step:string;revision:number;occurred_at:string}[]
}
export function DsLab({tid}:{tid:string}){
 const base="/tenants/"+tid+"/ds-lab";
 const [chosen,select]=useState("");
 const [scenario,setScenario]=useState("complaint");
 const [lang,setLang]=useState("ar");
 const [text,setText]=useState("");
 const [busy,wait]=useState(false);
 const [error,setError]=useState("");
 const query=useQuery({queryKey:["ds-lab",tid],queryFn:()=>api<Lab>(base),refetchOnWindowFocus:true});
 const info=query.data;
 const current=info?.runs.find(r=>r.id===chosen)??info?.runs[0];
 async function perform(action?:string,infer=false){
  if(busy)return;
  wait(true);setError("");
  try{
   const out=await api<Run>(action&&current?base+"/"+current.id:base,{method:"POST",body:action?{action,revision:current?.revision}:infer?{text,lang}:{scenario,lang}});
   select(out.id);if(infer)setText("");
  }catch(e){setError(e instanceof Error?e.message:"Request failed. Refresh before retrying.")}
  finally{await query.refetch();wait(false)}
 }
 if(!info)return <Card><div className="p-6">{query.isError?"Lab unavailable. Check supervisor permissions.":"Loading lab…"}</div></Card>;
 const stats=info.stats;
 const done=current?.stage==="verified";
 return <div className="space-y-4">
   <div className="flex flex-wrap items-center gap-3 rounded-xl border border-sky-500/30 bg-sky-500/5 p-4">
    <FlaskConical className="size-5 text-sky-600"/><div className="flex-1 text-sm"><b>DS training workspace</b>
    <p className="text-muted-fg">Synthetic cases only. Caller confirmation, identity and handoff are simulated. No live calls, booking changes or staff scores.</p></div>
    <Button variant="secondary" onClick={()=>void query.refetch()}><RefreshCw className="size-4"/>Refresh</Button>
   </div>
   <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
    {[[stats.runs,"Practice runs"],[stats.receipts,"Verified receipts"],[stats.unresolved,"Awaiting reconciliation"],[stats.escalated,"Human handoffs"]].map(([v,l])=><Card key={String(l)}><div className="p-4"><div className="text-xs text-muted-fg">{l}</div><div className="mt-1 text-2xl font-semibold tabular">{v}</div></div></Card>)}
   </div>
   <LiveReception key={base+lang} base={base} lang={lang} onRoute={setScenario}/>
   <Card><div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
    <div className="lg:col-span-2"><div className="mb-1 text-xs text-muted-fg">Training scenario</div><Select options={scenarios} value={scenario} onValueChange={setScenario}/></div>
    <div><div className="mb-1 text-xs text-muted-fg">Caller language</div><Select value={lang} onValueChange={setLang} options={[{value:"ar",label:"العربية"},{value:"en",label:"English"}]}/></div>
    <div className="flex items-end"><Button className="w-full" disabled={busy} onClick={()=>void perform()}>Start practice</Button></div>
   </div></Card>
   <Card><div className="space-y-2 p-4">
    <VoicePractice key={base+lang} base={base} lang={lang} onDraft={setText}/>
    <label className="block text-sm font-semibold" htmlFor="ds-utterance">Try a synthetic request · local intent model</label>
    <div className="flex flex-wrap gap-2"><input id="ds-utterance" value={text} dir="auto" autoComplete="off" maxLength={200}
      onChange={e=>setText(e.target.value)} className="min-w-48 flex-1 rounded-md border bg-transparent px-3 py-2 text-sm"
      placeholder={lang==="ar"?"فاتني الباص وأريد تقديم شكوى":"I missed my bus and need to file a complaint"}/>
     <Button disabled={busy||text.trim().length<2} onClick={()=>void perform(undefined,true)}>Find workflow</Button>
    </div>
    <p className="text-xs text-muted-fg">Practice text only. Do not enter personal information. The model picks a training example. Only its match and subsequent actions are saved. Unclear requests go to a human.</p>
   </div></Card>
   {error&&<div role="alert" className="flex items-center gap-2 text-sm text-red-600"><AlertCircle className="size-4"/>{error}</div>}
   <div className="grid gap-4 lg:grid-cols-3">
   <div className="space-y-4 lg:col-span-2"><Card><div className="space-y-4 p-5">
    {current?<><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">{scenarios.find(s=>s.value===current.scenario)?.label??"Needs clarification"}</h3><Badge tone={done?"success":"neutral"}>{current.stage}</Badge></div>
    {current.data.match&&<div className="rounded-md border p-3 text-sm">Matched example · {current.data.match.via}{current.data.match.similarity!=null?" · Similarity "+current.data.match.similarity.toFixed(3):""}<p className="mt-1 text-xs text-muted-fg">The following example is training content, not a caller transcript.</p></div>}
    <div className="rounded-lg bg-subtle p-4" lang={current.lang} dir={current.lang==="ar"?"rtl":"ltr"}>
     <p className="text-lg font-medium">{current.data.reason}</p>
     {current.data.summary&&<p className="mt-3 border-t pt-3">{current.data.summary}</p>}
     <p aria-live="polite" className="mt-2 text-sm">{current.data.next}</p>
    </div>
    <div className="flex flex-wrap gap-3 text-xs text-muted-fg"><span>Fixture {current.data.reference}</span><span>Revision {current.revision}</span>
    {current.data.verified&&<span>Demo identity verified</span>}{current.expires&&<span>Confirm by {new Date(current.expires).toLocaleTimeString()}</span>}</div>
    {current.data.receipt&&<div className="flex flex-wrap items-center gap-2 text-sm"><CheckCircle2 className="size-4 text-emerald-600"/><code className="break-all">{current.data.receipt}</code></div>}
    {current.data.owner&&<div className="text-sm">Owner · {current.data.owner} {current.data.coachDue&&" · Due "+current.data.coachDue}</div>}
    <div className="flex flex-wrap gap-2">{current.actions.map((a,i)=><Button key={a} disabled={busy} variant={i===0?undefined:"secondary"} onClick={()=>void perform(a)}>{actions[a]}</Button>)}</div>
    <div className="border-t pt-3"><b className="text-sm">Action history</b><ol className="mt-2 space-y-1 text-sm">{info.events.filter(e=>e.run_id===current.id).map(e=><li className="flex gap-4" key={e.revision}><span className="text-muted-fg">{new Date(e.occurred_at).toLocaleTimeString()}</span>{e.step}</li>)}</ol></div>
    </>:<div className="py-8 text-center text-sm text-muted-fg">Start a practice run to inspect the steps and evidence.</div>}
   </div></Card>
   <Card><div className="p-4 text-sm"><div className="flex items-center gap-2"><ShieldCheck className="size-4"/><b>Pilot quality · separate from training</b></div><p className="mt-2 text-muted-fg">{info.qa.approved} approved · {info.qa.waiting} waiting for review · {info.qa.total} recorded evaluations</p></div></Card>
   </div>
   <Card><div className="p-4"><h3 className="font-semibold">Your latest runs</h3><p className="mt-1 text-xs text-muted-fg">Select a run to resume or inspect its receipt.</p>
    <div className="mt-3 max-h-96 space-y-1 overflow-auto">{info.runs.map(r=><button type="button" key={r.id} disabled={busy} aria-pressed={r.id===current?.id} onClick={()=>{select(r.id);setError("")}} className={"block w-full rounded-lg p-3 text-left text-sm hover:bg-subtle "+(r.id===current?.id?"bg-subtle font-semibold":"")}><span>{scenarios.find(s=>s.value===r.scenario)?.label??"Needs clarification"}</span><span className="block text-xs text-muted-fg">{r.lang.toUpperCase()} · {r.stage} · {r.id.slice(0,8)}</span></button>)}</div>
   </div></Card></div></div>
}
