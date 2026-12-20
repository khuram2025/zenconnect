import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AudioLines, Headphones, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { api,errorText } from "@/lib/api";
import { svc as regular } from "@/lib/svc";
import { publicPilot, pilotDid } from "@/lib/pilot";
import { Button } from "@/components/ui/button";

export {pilotQueue, pilotDid} from "@/lib/pilot";
export function svc<T=unknown>(service:string,path:string,init:{method?:string;body?:unknown}={}){
 if(!publicPilot||service!=="dialer"||!init.method||init.method==="GET")return regular<T>(service,path,init);
 const [,tid,...segments]=path.split("/");
 return api<T>("/tenants/"+tid+"/campaign-pilot",{method:"POST",body:{path:decodeURIComponent(segments.join("/")),method:init.method,body:init.body??{}}});
}
export function PilotBanner(){
 return <div className="mb-5 grid gap-3 rounded-xl border border-border bg-card p-4 text-sm lg:grid-cols-3">
  <div><h3 className="flex items-center gap-2 font-semibold"><AudioLines size={16} className="text-primary"/>Progressive dialing</h3><p className="mt-1 text-xs text-muted-fg">One automated call per free agent. Only VM test destinations can ring.</p></div>
  <div><h3 className="flex items-center gap-2 font-semibold"><Headphones size={16} className="text-primary"/>DS practice · 8099</h3><p className="mt-1 text-xs text-muted-fg">Connect the browser phone and set the agent to Available in <a className="text-primary underline" href="/agent">Agent desktop</a>.</p></div>
  <div><h3 className="font-semibold">Caller ID · {pilotDid}</h3><p className="mt-1 text-xs text-muted-fg">3CX is inbound only. No live carrier or customer calls.</p></div>
 </div>;
}
type Brief={overview:string;next:string;arabic:string;model:string;at:string;cost?:number;cached?:boolean};
export function PilotTools({id,tid,status}:{id:string;tid:string;status:string}){
 const qc=useQueryClient(),path="tenants/"+tid+"/campaigns/"+id;
 const load=useMutation({
  mutationFn:(kind:string)=>svc<{added:number;duplicates:number;rejected?:unknown[]}>("dialer",path+"/lists",{method:"POST",body:{name:"DS "+kind,records:[
    {phone:"+99900000003",fields:{scenario:"Busy"}},
    {phone:"+99900000001",fields:{scenario:"Arabic trip change"}},
    {phone:"+99900000002",fields:{scenario:"English refund delay"}}
  ].filter((_,i)=>kind==="busy"?i===0:i>0)}}),
  onSuccess:r=>{toast.success(r.added+" added · "+r.duplicates+" duplicates · "+(r.rejected?.length??0)+" rejected");qc.invalidateQueries({queryKey:["dialer",tid]})},
  onError:e=>toast.error(errorText(e))
 });
 const ai=useMutation({mutationFn:()=>svc<Brief>("dialer",path+"/brief",{method:"POST"})});
 const r=ai.data;
 return <div className="mb-5 grid gap-3 lg:grid-cols-2">
  <section className="rounded-xl border border-border bg-card p-4">
    <h3 className="text-sm font-semibold">VM test contacts · Queue 8099</h3>
    <p className="my-2 text-xs leading-5 text-muted-fg">+99900000001 plays Arabic. +99900000002 plays English. +99900000003 returns busy. Add contacts, then start the campaign with an available agent. One attempt per test number.</p>
    {(status==="draft"||status==="paused")&&<div className="flex flex-wrap gap-2">
     <Button size="sm" variant="secondary" disabled={load.isPending} onClick={()=>load.mutate("busy")}>Add busy test</Button>
     <Button size="sm" disabled={load.isPending} onClick={()=>load.mutate("bilingual")}>Add Arabic and English tests</Button>
    </div>}
    {status==="running"&&<p className="text-xs font-medium">Running · Pause to change the contact list.</p>}
  </section>
  <section className="rounded-xl border border-border bg-card p-4">
   <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="flex items-center gap-2 text-sm font-semibold"><Sparkles size={16} className="text-primary"/>AI campaign briefing</h3>
    <Button size="sm" variant="secondary" loading={ai.isPending} onClick={()=>ai.mutate()}>{r?"Refresh briefing":"Generate briefing"}</Button></div>
   <p className="my-2 text-xs text-muted-fg">Only counts and campaign state go to OpenRouter. Uses the shared $5 pilot budget. Suggestions require human review.</p>
   {ai.error&&<p className="text-xs text-danger" role="alert">{errorText(ai.error)}</p>}
   {r&&<div className="space-y-2 text-sm"><p>{r.overview}</p><p>{r.next}</p><p dir="rtl" lang="ar">{r.arabic}</p><p className="text-xs text-muted-fg">{r.model} · {new Date(r.at).toLocaleString()} · {r.cached?"Saved result":r.cost!=null?"$"+r.cost.toFixed(6):"Cost pending"}</p></div>}
  </section>
 </div>;
}
