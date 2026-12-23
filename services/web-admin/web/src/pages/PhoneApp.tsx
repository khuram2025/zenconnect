import { word } from "@/lib/words";
import { displayZone } from "@/lib/zone";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight, ChevronLeft, ContactRound, Delete, Download, Grid3x3, History, Phone, QrCode, Settings, Video, Voicemail, Volume2 } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, del, errorText, post } from "@/lib/api";
import { useSoftphone, type Softphone } from "@/lib/softphone";
import { dialDigits } from "@/lib/saudi-dial";
import { clearInstall, installEvent, type InstallEvent, phonePath, readPairCode } from "@/lib/phone-app";
import type { HistoryItem } from "@/lib/call-history";
import { UserPhoneQr } from "@/components/UserPhoneQr";
import { ImagePair, PairScanner } from "@/components/phone/PairScanner";
import { ParkedCalls } from "@/components/phone/Calls";
import { InCall, Keypad } from "@/components/phone/parts";
import { CallAlerts, PendingCall, useAlerts } from "@/components/phone/CallAlerts";
import { AppVoicemail } from "@/components/phone/AppVoicemail";
import { Permissions } from "@/components/phone/PhoneDetails";
import { Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import "./phone-app.css";

type Identity={tid:string;name:string;extension:string};
type Person={name:string;extension:string;is_me:boolean};
const tabs=[["dial",Grid3x3,"Keypad"],["calls",History,"Recents"],["people",ContactRound,"People"],["voicemail",Voicemail,"Voicemail"],["details",Settings,"Details"]] as const;
type View=typeof tabs[number][0];
const homeIcon=phonePath+"192.png";
const start=new URLSearchParams(location.search).get("view");
const msg=(e:unknown)=>e instanceof Error?e.message:errorText(e);

function Install(){
  const [prompt,offer]=useState<InstallEvent|null>(installEvent);
  const [installed,done]=useState(()=>matchMedia("(display-mode: standalone)").matches || !!(navigator as Navigator & {standalone?:boolean}).standalone);
  useEffect(()=>{
    const capture=(e:Event)=>{e.preventDefault();offer(e as InstallEvent);};
    const complete=()=>done(true);
    window.addEventListener("beforeinstallprompt",capture);
    window.addEventListener("appinstalled",complete);
    return ()=>{window.removeEventListener("beforeinstallprompt",capture);window.removeEventListener("appinstalled",complete);};
  },[]);
  if(installed) return null;
  return <div className="zp-install"><div className="flex items-center gap-2 font-semibold"><Download size={16}/> Add to Home Screen</div>
    <p className="mt-1">On iPhone, use Safari → Share → Add to Home Screen. On Android, open Chrome’s menu and choose Install app or Add to Home screen.</p>
    {prompt&&<Button className="mt-3" onClick={async()=>{try{await prompt.prompt();await prompt.userChoice;}finally{clearInstall();offer(null);}}}>Install ZenConnect</Button>}</div>;
}

export default function PhoneApp({pairing}:{pairing:string}){
  const qc=useQueryClient();
  const [ticket,choose]=useState(pairing);
  const [scanning,scan]=useState(false);
  const [displayQr,showQr]=useState(false);
  function display(){scan(false);report("");showQr(true);}
  const [error,report]=useState("");
  const [busy,working]=useState(false);
  const session=useQuery({queryKey:["phone-identity"],queryFn:async()=>{
    try{return await api<Identity>("/phone-app/session");}
    catch(e){if(e instanceof ApiError && e.status===401) return null;throw e;}
  },refetchInterval:20000,refetchIntervalInBackground:true,refetchOnWindowFocus:"always",retry:1});
  useEffect(()=>{
    const update=()=>{const code=readPairCode(location.href);history.replaceState(null,"",phonePath);if(code)choose(code);};
    window.addEventListener("hashchange",update);
    return ()=>window.removeEventListener("hashchange",update);
  },[]);
  const connect=async()=>{
    working(true);report("");
    try{
      await qc.cancelQueries({queryKey:["phone-identity"]});
      const who=await post<Identity>("/phone-app/connect",{code:ticket});
      qc.setQueryData(["phone-identity"],who);
      choose("");scan(false);
    }catch(e){report(msg(e));choose("");scan(false);}
    finally{working(false);}
  };
  async function logout(){
    await del("/phone-app/session");
    qc.clear();
    location.replace(phonePath);
  }
  return <div className="zp-root">
    {session.data && !ticket ? <Handset key={session.data.tid+session.data.extension} me={session.data} logout={logout}/> :
      <main className="zp-welcome">
        <img src={homeIcon} width={72} height={72} alt=""/>
        <p className="mt-5 text-sm font-semibold text-primary">ZenConnect Phone</p>
        <h1 className="mb-2 mt-1 text-3xl font-semibold tracking-tight">{ticket?"Connect this phone":scanning?"Scan a PWA QR":"Your work phone"}</h1>
        {session.isPending?<p>Checking your device…</p>:session.isError?<Button onClick={()=>void session.refetch()}>Retry connection</Button>:ticket?
          <div className="space-y-4"><p>{session.data?"This will replace the extension currently linked to this device. ":""}Only connect if you or your administrator generated this code for your extension.</p>
            <Button className="w-full" size="lg" disabled={busy} onClick={()=>void connect()}>{busy?"Connecting…":"Connect phone"}</Button>
            <Button className="w-full" variant="secondary" disabled={busy} onClick={()=>{choose("");scan(false);}}>Cancel</Button></div>:
          scanning?<PairScanner onRead={choose} cancel={()=>scan(false)} showCode={display}/>:
          <div className="flex flex-col gap-4">
            {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 md:order-2">
              <h2 className="font-semibold">On your phone</h2>
              <p className="text-sm text-slate-600">Scan the code displayed on your computer or choose a QR image saved on this phone.</p>
              <Button className="w-full" size="lg" onClick={()=>{report("");scan(true);}}><QrCode size={20}/>Scan QR code</Button>
              <ImagePair onRead={choose}/>
            </div>
            <div className="space-y-3 rounded-2xl border border-blue-200 bg-blue-50 p-4">
              <h2 className="font-semibold">On your computer</h2>
              <p className="text-sm text-slate-700">Display a code for your signed-in extension. No camera needed.</p>
              <Button className="w-full" variant="secondary" onClick={display}><QrCode size={18}/>Show my QR code</Button>
              <p className="text-xs text-slate-600">Setting up someone else? Open <a className="font-semibold text-blue-800 underline" href="/users" target="_blank" rel="noopener noreferrer">Users</a>, select their profile and choose <b>PWA QR</b>.</p>
            </div>
          </div>}
        {displayQr&&!ticket&&<UserPhoneQr close={()=>showQr(false)}/>}
        {!scanning&&!ticket&&<Install/>}
      </main>}
  </div>;
}

function Handset({me,logout}:{me:Identity;logout:()=>Promise<void>}){
  const line=useSoftphone(me.tid,true);
  const sp:Softphone={...line,missed:0,markMissedSeen:()=>{}};
  const qc=useQueryClient();
  const [signingOut,signOut]=useState(false);
  const alerts=useAlerts(me.tid+":"+me.extension,signingOut);
  const [view,select]=useState<View>(tabs.find(t=>t[0]===start)?.[0]??"dial");
  const [digits,type]=useState("");
  const [search,find]=useState("");
  const [record,inspect]=useState<HistoryItem|null>(null);
  const [armed,arm]=useState(false);
  const [clock,tick]=useState(Date.now);
  const [online,network]=useState(navigator.onLine);
  const base="/tenants/"+me.tid;
  const ready=sp.status==="ready" && !sp.call && online;
  const recent=useQuery({queryKey:["my-calls",me.tid,me.extension],queryFn:()=>api<{items:HistoryItem[]}>(base+"/me/calls?limit=50"),enabled:view==="calls",refetchInterval:30000});
  const directory=useQuery({queryKey:["my-people",me.tid,search],queryFn:()=>api<{items:Person[];truncated:boolean}>(base+"/directory?limit=100&q="+encodeURIComponent(search)),enabled:view==="people"});
  useEffect(()=>{
    if(!sp.call) return;
    tick(Date.now());
    const timer=setInterval(()=>tick(Date.now()),1000);return ()=>clearInterval(timer);
  },[sp.call?.id]);
  useEffect(()=>{
    if(!sp.lastEnded)return;
    if(sp.lastEnded.result==="missed") toast.message("Missed call from "+(sp.lastEnded.peerName||sp.lastEnded.peer));
    if(sp.lastEnded.result==="failed") toast.error(sp.lastEnded.reason||"Call failed. Check the number and microphone.");
    // The phone system writes a call to the history when it ends.
    const timer=setTimeout(()=>void qc.invalidateQueries({queryKey:["my-calls",me.tid]}),1500);
    return ()=>clearTimeout(timer);
  },[sp.lastEnded]);
  useEffect(()=>{
    const update=()=>{network(navigator.onLine);if(!document.hidden && navigator.onLine && !sp.call && sp.status==="failed")sp.retry();};
    window.addEventListener("online",update);window.addEventListener("offline",update);document.addEventListener("visibilitychange",update);
    return ()=>{window.removeEventListener("online",update);window.removeEventListener("offline",update);document.removeEventListener("visibilitychange",update);};
  },[sp.status,sp.call?.id]);
  function dial(number:string,name?:string,video=false){
    const value=dialDigits(number);
    if(!/^\+?[0-9*#]{1,24}$/.test(value)) return toast.error("Enter a valid extension or phone number.");
    try{sp.dial(value,name,{video});type("");}catch(e){toast.error(msg(e));}
  }
  const enable=async()=>{
    try{
      void sp.unlockRinger().then(()=>arm(true)).catch(()=>{});
      const media=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
      media.getTracks().forEach(t=>t.stop());arm(true);sp.testRinger();
    }catch{arm(false);toast.error("Allow microphone access in your site settings to use voice calls.");}
  };
  const selected=record?.party.number||record?.party.extension;
  return <div className="zp-phone">
    <header className="zp-top"><img src={homeIcon} width={42} height={42} alt=""/>
      <div className="min-w-0 flex-1"><h1 className="truncate font-semibold">{me.name}</h1><p className="text-xs text-blue-200">Extension {me.extension}</p></div>
      <span role="status" className="flex items-center gap-2 rounded-full bg-white/10 px-3 py-2 text-xs font-semibold capitalize">
        <span className={online&&sp.status==="ready"?"h-2 w-2 rounded-full bg-emerald-400":"h-2 w-2 rounded-full bg-amber-300"}/>
        {!online?"Offline":sp.call?.state??sp.status}</span>
    </header>
    <main className="zp-main" key={sp.call?.id||view}>
      {sp.call?<section className="zp-active" role={sp.call.state==="ringing"?"alertdialog":"region"} aria-label={sp.call.state==="ringing"?"Incoming call":"Call controls"}>
        <InCall sp={sp} now={clock} tenant={me.tid}/>
      </section>:<>
      <PendingCall alerts={alerts} sp={sp}/>
      {view==="dial"&&online&&<div className="mb-3 empty:hidden"><ParkedCalls tid={me.tid} sp={sp}/></div>}
      {!online?<p className="zp-install">Reconnect to make and receive calls.</p>:!sp.enabled?<Button onClick={()=>sp.setEnabled(true)}>Enable phone</Button>:sp.status==="failed"?
        <div role="alert" className="mb-4 text-sm">{sp.error}<Button variant="secondary" onClick={sp.retry}>Retry</Button></div>:
        !armed && view==="dial"?<button className="zp-arm" onClick={()=>void enable()}><Volume2 size={18}/>Enable microphone &amp; test ring</button>:null}
      {view==="dial"&&<div className="zp-dial">
        <div className="relative"><input aria-label="Number" inputMode="tel" autoComplete="off" value={digits} placeholder="Number or extension" maxLength={24} onChange={e=>type(e.target.value)}
          onKeyDown={e=>{if(e.key==="Enter"&&ready)dial(digits);}}/>
          {digits&&<button className="absolute right-0 top-1/2 -translate-y-1/2 p-2" aria-label="Backspace" onClick={()=>type(digits.slice(0,-1))}><Delete/></button>}</div>
        <Keypad onKey={k=>type(n=>(n+k).slice(0,24))}/>
        <div className="mt-5 flex justify-center gap-3"><button className="zp-call" aria-label="Call" disabled={!ready||!digits} onClick={()=>dial(digits)}><Phone size={22}/> Call</button>
          <button className="zp-video" aria-label="Video call" disabled={!ready||!digits} onClick={()=>dial(digits,undefined,true)}><Video size={24}/></button></div>
        <p className="mt-4 text-center text-xs leading-5 text-muted-fg">Keep this app open and Ready to receive calls.</p>
        <Install/>
      </div>}
      {view==="calls" && (record?<section className="space-y-4">
        <Button variant="ghost" onClick={()=>inspect(null)}><ChevronLeft size={17}/>Recents</Button>
        <h2>{record.party.name||selected||"Unknown caller"}</h2>
        <p>{selected} · {new Date(record.started_at).toLocaleString(undefined, { timeZone: displayZone() })}</p>
        <p className="capitalize">{record.direction} · {record.status} · {record.talk_seconds}s talking</p>
        <Button size="lg" disabled={!ready||!selected} onClick={()=>selected&&dial(selected,record.party.name??undefined)}><Phone size={18}/>Call back</Button>
      </section>:<><h2>Recent calls</h2>
        {recent.isError?<Button onClick={()=>void recent.refetch()}>Retry history</Button>:!recent.data?.items.length?<p>{recent.isLoading?"Loading calls…":"No recent calls."}</p>:recent.data.items.map(c=>{
          const Arrow=c.direction==="incoming"?ArrowDownLeft:ArrowUpRight;
          const number=c.party.number||c.party.extension;
          return <div className="zp-row" key={c.id}><Arrow size={21} className={c.status==="missed"?"text-danger":"text-primary"}/>
            <button className="min-w-0 flex-1 text-left" onClick={()=>inspect(c)}><b>{c.party.name||number||"Unknown"}</b><small>{word(c.status)} · {new Date(c.started_at).toLocaleString(undefined, { timeZone: displayZone(), month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})}</small></button>
            <button className="zp-icon" disabled={!number||!ready} aria-label={"Call back "+number} onClick={()=>number&&dial(number,c.party.name??undefined)}><Phone size={18}/></button></div>;
        })}</>)}
      {view==="people" && <><h2>People</h2><input type="search" aria-label="Search people" placeholder="Name or extension" className="mb-3 w-full rounded-xl border border-border bg-card p-3" value={search} onChange={e=>find(e.target.value)}/>
        {directory.isError?<Button onClick={()=>void directory.refetch()}>Retry directory</Button>:directory.isLoading?<p>Loading people…</p>:!directory.data?.items.some(p=>!p.is_me)?<p>No matching colleagues.</p>:
          directory.data.items.filter(p=>!p.is_me).map(p=><div key={p.extension} className="zp-row">
            <Avatar name={p.name} size={36}/><div className="min-w-0 flex-1"><b dir="auto">{p.name}</b><small>Ext {p.extension}</small></div>
            <button className="zp-icon" aria-label={"Video call "+p.name} disabled={!ready} onClick={()=>dial(p.extension,p.name,true)}><Video size={18}/></button>
            <button className="zp-icon" aria-label={"Call "+p.name} disabled={!ready} onClick={()=>dial(p.extension,p.name)}><Phone size={18}/></button></div>)}
        {directory.data?.truncated&&<p className="pt-3 text-xs">Search to see more people.</p>}
      </>}
      {view==="voicemail" && <AppVoicemail tid={me.tid} extension={me.extension} canCall={ready} call={dial}/>}
      {view==="details" && <><h2>Phone details</h2>
        <div className="mb-5 rounded-2xl border border-border bg-card p-4"><b>{me.name}</b><p className="text-sm text-muted-fg">Extension {me.extension} · {location.host}</p></div>
        <CallAlerts alerts={alerts}/><Permissions sp={sp}/><Install/>
        <Button variant="outlineDanger" disabled={signingOut} onClick={async()=>{
          if(!window.confirm("Disconnect this phone? You’ll need a new QR code."))return;
          signOut(true);
          // Keep alerts paused through navigation. Restart the line only if sign-out failed and the session is still valid.
          try{await sp.unregisterPhone();await logout();}
          catch(e){
            toast.error(errorText(e));
            const identity = await qc.refetchQueries({queryKey:["phone-identity"],exact:true}).then(()=>qc.getQueryState<Identity|null>(["phone-identity"]));
            if(identity?.status==="success" && identity.data?.tid===me.tid && identity.data.extension===me.extension && !sp.call)sp.retry();
            signOut(false);
          }
        }}>Sign out of this phone</Button>
      </>}
      </>}
    </main>
    {!sp.call&&<nav aria-label="Phone navigation" className="zp-tabs">{tabs.map(([id,Icon,label])=>
      <button key={id} aria-current={view===id?"page":undefined} onClick={()=>{inspect(null);select(id);}}><Icon size={21}/>{label}</button>)}</nav>}
  </div>;
}
