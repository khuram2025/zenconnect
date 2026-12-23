import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BellRing, Phone } from "lucide-react";
import { api, del, post, errorText, ApiError } from "@/lib/api";
import { phoneWorker } from "@/lib/phone-app";
import type { Softphone } from "@/lib/softphone";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

const path="/phone-app/push";
type State={enabled:boolean;publicKey:string|null;offer:{attempt:string;until:number;source?:string}|null};
const supports=()=> "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const keyBytes=(key:string)=>Uint8Array.from(atob(key.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));

export function useAlerts(line:string,paused:boolean){
  const query=useQuery({queryKey:["phone-alerts",line],enabled:!paused,queryFn:()=>api<State>(path),retry:false,
    refetchInterval:q=>q.state.data?.offer?1700:false,refetchOnWindowFocus:"always"});
  const refresh=query.refetch;
  useEffect(()=>{
    if(paused) return;
    const check=()=>{if(!document.hidden)void refresh();};
    const message=(e:MessageEvent)=>{if(e.data==="phone-offer")check();};
    navigator.serviceWorker?.addEventListener("message",message);
    document.addEventListener("visibilitychange",check);
    return ()=>{
      navigator.serviceWorker?.removeEventListener("message",message);
      document.removeEventListener("visibilitychange",check);
    };
  },[refresh,paused]);
  return query;
}

const KIND:Record<string,string>={queue:"Incoming queue call",group:"Incoming group call",campaign:"Incoming campaign call",
  callback:"Callback: answer to call the customer back"};
type Alerts=ReturnType<typeof useAlerts>;
export function PendingCall({alerts,sp}:{alerts:Alerts;sp:Softphone}){
  const offer=alerts.data?.offer;
  const [hidden,hide]=useState("");
  const [busy,setBusy]=useState(false);
  if(!offer || hidden===offer.attempt || offer.until<=Date.now() || alerts.isError) return null;
  async function answer(attempt:string){
    setBusy(true);
    void sp.unlockRinger().catch(()=>{});
    try{
      const current=await alerts.refetch({throwOnError:true});
      if(current.data?.offer?.attempt!==attempt) return toast.message("This call has ended or was answered elsewhere.");
      sp.resumeOffer(attempt);
    }catch{toast.error("Unable to connect. Check that your phone is ready.");}
    finally{setBusy(false);}
  }
  return <section role="alertdialog" aria-label="Incoming call" className="mb-4 rounded-2xl bg-slate-900 p-5 text-white">
    <div className="flex items-center gap-2 font-semibold"><Phone size={18}/> {KIND[offer.source??""]??"Incoming call"}</div>
    <p className="my-3 text-sm">{sp.status==="ready"?"Answer this call on your phone.":"Connecting your phone…"}</p>
    <div className="flex gap-3"><button disabled={busy||sp.status!=="ready"} className="rounded-full bg-emerald-600 px-6 py-3 font-semibold disabled:opacity-50"
      onClick={()=>void answer(offer.attempt)}>Answer call</button>
      <button disabled={busy} className="px-3" onClick={()=>hide(offer.attempt)}>Dismiss</button></div>
  </section>;
}

export function CallAlerts({alerts}:{alerts:Alerts}){
  const [busy,work]=useState(false);
  const [message,report]=useState("");
  const [local,registered]=useState<boolean|null>(null);
  const enabled=!!alerts.data?.enabled;
  const key=alerts.data?.publicKey;
  const available=supports();
  const ios=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);
  const install=ios&&!matchMedia("(display-mode: standalone)").matches&&!(navigator as Navigator & {standalone?:boolean}).standalone;
  useEffect(()=>{
    if(!available || !enabled) return;
    void navigator.serviceWorker.ready.then(async r=>{
      const sub=await r.pushManager.getSubscription();
      registered(!!sub && Notification.permission==="granted");
    }).catch(()=>registered(false));
  },[available,enabled]);
  async function act(action:"enable"|"disable"|"test"){
    work(true);report("");
    try{
      if(action==="enable"&&key){
        if(await Notification.requestPermission()!=="granted") throw Error("Allow notifications for ZenConnect in your phone settings.");
        await phoneWorker();
        const r=await navigator.serviceWorker.ready;
        // A provider may have retired the old endpoint (404/410) even though
        // the browser still returns it. Repair with a new subscription.
        const prior=await r.pushManager.getSubscription();
        if(prior && (!enabled || local===false)) await prior.unsubscribe();
        const sub=await r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:keyBytes(key)});
        await post(path,sub.toJSON());
        registered(true);
        report("Alerts enabled. Send a test to check delivery.");
      }else if(action==="disable"){
        await del(path);
        registered(false);
        await navigator.serviceWorker.ready.then(r=>r.pushManager.getSubscription()).then(s=>s?.unsubscribe()).catch(()=>{});
        report("Call alerts are off for this phone.");
      }else if(action==="test"){
        await post(path+"/test");
        report("Test sent. Check your notifications.");
      }
    }catch(e){
      report(e instanceof ApiError?errorText(e):e instanceof DOMException?"Could not register. Check notification permissions and internet access.":e instanceof Error?e.message:"Try enabling alerts again.");
    }finally{
      const latest=await alerts.refetch();
      if(action==="test"&&latest.data?.enabled===false) report("This device registration expired. Enable call alerts again.");
      work(false);
    }
  }
  const on=enabled&&local!==false;
  return <section className="my-4 rounded-2xl border border-border bg-card p-4 text-sm">
    <div className="flex items-center gap-2"><BellRing size={18} className="text-primary"/><b>Background calls</b>
      {on&&<span className="ml-auto rounded-full bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-900">On</span>}</div>
    <p className="my-2 text-muted-fg">{install?"On iOS 16.4 or later, use Share → Add to Home Screen, then open ZenConnect from its icon to enable alerts.":
      !available?"Web Push is unavailable in this browser. Open the installed app in a supported browser.":
      "Get a notification for direct, group, queue and campaign calls even when the app is closed. Tap the alert, then Answer call. Sound and lock-screen visibility follow your phone settings."}</p>
    {!install&&available&&<div className="flex flex-wrap gap-2">
      {alerts.isError?<Button onClick={()=>void alerts.refetch()}>Retry</Button>:!key?<span>{alerts.isPending?"Checking…":"Call alerts unavailable on this server."}</span>:
        <Button disabled={busy} onClick={()=>void act(on?"test":"enable")}>{busy?"Checking…":on?"Send test alert":enabled?"Repair alerts":"Enable call alerts"}</Button>}
      {enabled&&<Button disabled={busy} variant="secondary" onClick={()=>void act("disable")}>Turn off</Button>}
    </div>}
    {message&&<p role="status" className="mt-2 text-xs">{message}</p>}
  </section>;
}
