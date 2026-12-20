import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Bell, Camera, Check, Mic, QrCode, Smartphone, Volume2, X } from "lucide-react";
import { toast } from "sonner";
import { api, errorText, post } from "@/lib/api";
import { phonePath, isPhoneApp, phoneWorker } from "@/lib/phone-app";
import type { Softphone } from "@/lib/softphone";
import { tenantPath } from "@/lib/session";
import { Button } from "@/components/ui/button";
import { Qr } from "@/components/MobileSetup";

export function PhoneDetailsLink({tid}:{tid:string}) {
  return <Link to={tenantPath(tid,"phone?tab=details")} className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border bg-card px-3 text-sm font-medium text-primary shadow-sm hover:bg-muted">
    <QrCode size={17}/> Phone details &amp; QR
  </Link>;
}

type Device = {id:string;name:string;platform:string;last_seen_at:string;signed_in:boolean;created_at:string};
type Ticket = { code:string; seconds:number; extension:string; until:number };
const cancel=(t:Ticket|null)=> t ? post("/phone-app/cancel",{code:t.code}).catch(()=>{}) : Promise.resolve();

export function PhoneDetails({tid,uid,extension,name,sp}:{tid:string;uid:string;extension:string;name:string;sp:Softphone}) {
  const [ticket,show]=useState<Ticket|null>(null);
  const [busy,working]=useState(false);
  const [seconds,left]=useState(0);
  const current=useRef<Ticket|null>(null);
  const mounted=useRef(true);
  const url=`/tenants/${tid}/users/${uid}/mobile-devices`;
  const phones=useQuery({queryKey:["mobile-devices",tid,uid],queryFn:()=>api<{devices:Device[]}>(url),refetchInterval:ticket?3500:30000});
  const devices=phones.data?.devices.filter(d=>d.platform==="web" && d.signed_in);
  useEffect(()=>{
    mounted.current=true;
    return ()=>{ mounted.current=false; void cancel(current.current); };
  },[]);
  function hide(){
    const old=current.current; current.current=null; show(null); void cancel(old);
  }
  useEffect(()=>{
    if(!ticket) return;
    const timer=setInterval(()=>{
      const next=Math.max(0,Math.ceil((ticket.until-Date.now())/1000));
      left(next);
      if(!next) hide();
    },1000);
    return ()=>clearInterval(timer);
  },[ticket]);
  useEffect(()=>{
    if(!ticket || !devices?.some(d=>Date.parse(d.created_at)>ticket.until-ticket.seconds*1000)) return;
    hide();
  },[phones.data,ticket]);
  async function generate(){
    working(true);
    try{
      const issued=Date.now();
      const t=await post<Ticket>(`/tenants/${tid}/me/phone-pair`);
      if(!mounted.current){void cancel(t);return;}
      current.current={...t,until:issued+t.seconds*1000};show(current.current);left(t.seconds);
    }catch(e){toast.error(errorText(e));}finally{working(false);}
  }
  async function remove(d:Device){
    if(!window.confirm("Sign this phone out of ZenConnect? It will need a new QR code.")) return;
    try{await post(url+"/"+d.id+"/sign-out");await phones.refetch();toast.success("Phone signed out");}
    catch(e){toast.error(errorText(e));}
  }

  return <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(310px,1fr)]">
    <div className="space-y-5">
      <section className="flex flex-wrap items-center gap-4 rounded-2xl bg-[#142747] p-5 text-white">
        <img src="/phone/app/192.png" alt="" className="h-14 w-14 rounded-2xl"/>
        <div className="min-w-0 flex-1"><p className="text-xs font-medium text-blue-200">My extension · {extension}</p>
          <h2 className="truncate text-xl font-semibold">{name}</h2></div>
        <span className="flex items-center gap-2 rounded-full bg-white/10 px-3 py-1.5 text-xs capitalize">
          <span className={sp.status==="ready"?"h-2 w-2 rounded-full bg-emerald-400":"h-2 w-2 rounded-full bg-amber-300"}/>{sp.status}</span>
      </section>
      <div className="flex items-center justify-between gap-3"><h2 className="font-semibold">This browser</h2>
        <Button variant="secondary" onClick={()=>sp.setEnabled(!sp.enabled)} disabled={!!sp.call}>{sp.enabled?"Turn phone off":"Enable phone"}</Button>
      </div>
      <Permissions sp={sp}/>
      <h2 className="border-t border-border pt-5 font-semibold">Connected web phones</h2>
      {phones.isError?<Button variant="secondary" onClick={()=>void phones.refetch()}>Retry devices</Button>:!devices?.length?<p className="text-sm text-muted-fg">{phones.isLoading?"Checking devices…":"No web phones connected yet."}</p>:devices.map(d=>
        <div key={d.id} className="flex items-center gap-3 text-sm"><Smartphone size={19}/><div className="min-w-0 flex-1"><strong>{d.name}</strong>
          <p className="text-xs text-muted-fg">Last active {new Date(d.last_seen_at).toLocaleString()}</p></div>
          <Button variant="secondary" size="sm" onClick={()=>void remove(d)}>Sign out</Button></div>)}
    </div>
    <section className="rounded-2xl border border-border bg-muted/40 p-4 sm:p-6" data-testid="phone-qr">
      <h2 className="text-lg font-semibold">Connect your mobile</h2>
      <p className="mt-1 text-sm text-muted-fg">Use extension {extension} on your phone with the ZenConnect web app.</p>
      <div className="my-5 flex flex-col items-center gap-3">
        {ticket ? <>
          <Qr text={location.origin+phonePath+"#pair="+ticket.code} label="One-time phone pairing QR code" size={222}/>
          <p className="text-xs font-medium tabular-nums">Single use · expires in {Math.floor(seconds/60)}:{String(seconds%60).padStart(2,"0")}</p>
          <Button variant="secondary" onClick={hide}><X size={15}/>Hide &amp; cancel</Button>
          <p className="text-center text-xs text-muted-fg">Keep this private. Anyone with this code can connect to your line.</p>
        </>:<Button size="lg" disabled={busy} onClick={()=>void generate()}><QrCode size={18}/>{busy?"Preparing…":"Show my QR code"}</Button>}
      </div>
      <ol className="space-y-4 text-sm leading-relaxed">
        {["Scan with your phone camera and open the link. Keep this page open while pairing.",
          "Tap Connect phone, then allow the microphone. Enable notifications and camera if you want them.",
          "Install from Chrome on Android or use Share → Add to Home Screen in Safari on iPhone.",
          "Open the ZenConnect icon. If asked, generate a new QR code here and use Scan QR in the installed app."].map((line,i)=>
          <li className="flex gap-3" key={line}><span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{i+1}</span><span>{line}</span></li>)}
      </ol>
      <p className="mt-4 text-xs leading-5 text-muted-fg">Keep the phone app open and Ready for incoming calls. A sleeping or closed web app may miss calls.</p>
    </section>
  </div>;
}

type Access="microphone"|"camera"|"notifications";
export function Permissions({sp}:{sp:Softphone}){
  const [access,set]=useState<Record<Access,string>>({microphone:"Check",camera:"Check",notifications:"Check"});
  const [busy,working]=useState("");
  const [note,report]=useState("");
  useEffect(()=>{
    let alive=true;
    function refresh(){
      for(const name of ["camera","microphone"] as const) {
        void navigator.permissions?.query({name:name as PermissionName}).then(p=>{
          if(alive)set(s=>({...s,[name]:p.state==="granted"?"Allowed":p.state==="denied"?"Blocked":"Enable"}));
        }).catch(()=>{});
      }
      set(s=>({...s,notifications:!("Notification" in window)?"Unavailable":Notification.permission==="granted"?"Allowed":Notification.permission==="denied"?"Blocked":"Enable"}));
    }
    refresh();window.addEventListener("focus",refresh);
    return ()=>{alive=false;window.removeEventListener("focus",refresh);};
  },[]);
  async function request(name:Access){
    working(name);report("");
    void sp.unlockRinger().catch(()=>{});
    try{
      if(name==="notifications"){
        if(!("Notification" in window)) throw Error("Install the app on the Home Screen first, then open it and try again.");
        const state=await Notification.requestPermission();
        if(state!=="granted") throw Error("Allow notifications in your browser or device settings.");
        if(isPhoneApp && "serviceWorker" in navigator){
          await phoneWorker(); const sw=await navigator.serviceWorker.ready;
          await sw.showNotification("ZenConnect Phone",{body:"Call notifications are enabled.",tag:"zc-test",icon:phonePath+"192.png"});
        }
      }else{
        const stream=await navigator.mediaDevices.getUserMedia({audio:name==="microphone",video:name==="camera"});
        stream.getTracks().forEach(t=>t.stop());
      }
      set(s=>({...s,[name]:"Allowed"})); report(name==="notifications"?"Notifications enabled.":"Access verified. Test finished.");
    }catch(e){report(name==="notifications"&&e instanceof Error?e.message:"Check "+name+" access in site settings and make sure the device is available.");}
    finally{working("");}
  }
  return <div className="text-sm">
    <div className="divide-y divide-border rounded-2xl border border-border bg-card px-4">
      {([["microphone",Mic,"Voice calls"],["camera",Camera,"Video and QR scanning"],["notifications",Bell,"Incoming call alerts"]] as const).map(([key,Icon,hint])=>
        <div key={key} className="flex items-center gap-3 py-3"><Icon size={19} className="text-primary"/>
          <div className="flex-1"><b className="capitalize">{key}</b><p className="text-xs text-muted-fg">{hint}</p></div>
          <Button variant="secondary" size="sm" disabled={!!busy||!!sp.call} onClick={()=>void request(key)}>{access[key]==="Allowed"&&<Check size={13}/>}{busy===key?"Checking…":access[key]}</Button></div>)}
      <div className="flex items-center gap-3 py-3"><Volume2 size={19} className="text-primary"/><b className="flex-1">Ringtone</b><Button size="sm" variant="secondary" disabled={!!sp.call} onClick={()=>sp.testRinger()}>Play test</Button></div>
    </div>
    <p role="status" className="mt-2 text-xs leading-5 text-muted-fg">{note || "Tap a permission to test access. Camera and microphone stop after the test."}</p>
  </div>;
}
