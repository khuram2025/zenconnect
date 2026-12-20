import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Clock3, QrCode, ShieldCheck } from "lucide-react";
import { errorText, post } from "@/lib/api";
import { phonePath } from "@/lib/phone-app";
import { Qr } from "./MobileSetup";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";

type Ticket={code:string;extension:string;seconds:number};
type Props={tid:string;uid:string;extension:string;name:string;close:()=>void};

function cancel(code:string){
  // A tab close may happen while a request is in flight. The server also
  // enforces a hard five-minute expiry independently of this browser.
  void fetch("/api/v1/phone-app/cancel",{method:"POST",keepalive:true,credentials:"same-origin",
    headers:{"Content-Type":"application/json","X-Requested-With":"zenconnect"},
    body:JSON.stringify({code})}).catch(()=>{});
}

export function UserPhoneQr({tid,uid,extension,name,close}:Props){
  const qc=useQueryClient();
  const [ticket,show]=useState<Ticket|null>(null);
  const [left,count]=useState(0);
  const [error,report]=useState("");
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    let ended=false;
    let code="";
    let timer:number|undefined;
    let check:number|undefined;
    function stop(){
      ended=true;
      window.clearInterval(timer);
      window.clearTimeout(check);
      if(code) cancel(code);
      code="";
    }
    function leave(){stop();show(null);report("This code was closed. Generate another to continue.");}
    window.addEventListener("pagehide",leave);
    async function checkUse(){
      try{
        const state=await post<{pending:boolean}>("/phone-app/pair-status",{code});
        if(ended)return;
        if(!state.pending){
          code="";
          stop();
          show(null);
          report("This code is no longer active. Check the phone under Mobile app before creating another code.");
          void qc.invalidateQueries({queryKey:["mobile-devices",tid,uid]});
          return;
        }
      }catch{ /* A transient network error must never be reported as success. */ }
      if(!ended) check=window.setTimeout(checkUse,3000);
    }
    async function issue(){
      const start=Date.now();
      try{
        const t=await post<Ticket>(`/tenants/${tid}/users/${uid}/phone-pair`,{extension});
        if(ended){cancel(t.code);return;}
        code=t.code;
        const expires=start+t.seconds*1000;
        function tick(){
          const remaining=Math.max(0,Math.ceil((expires-Date.now())/1000));
          count(remaining);
          if(!remaining){
            stop();show(null);report("The QR code expired. Generate a new one when the phone is ready.");
          }
        }
        show(t);
        timer=window.setInterval(tick,1000);
        tick();
        if(!ended) check=window.setTimeout(checkUse,2500);
      }catch(e){if(!ended)report(errorText(e));}
    }
    const begin=window.setTimeout(issue,0);
    return ()=>{window.clearTimeout(begin);window.removeEventListener("pagehide",leave);stop();};
  },[tid,uid,extension,attempt,qc]);

  return <Dialog open onOpenChange={v=>{if(!v)close();}} wide title="Connect a web phone (PWA)"
    description={`${name} · Extension ${extension}`}
    footer={<Button variant="secondary" onClick={close}>{ticket?"Hide & cancel QR":"Close"}</Button>}>
    <div className="grid items-center gap-6 sm:grid-cols-[248px_minmax(0,1fr)]">
      <div className="flex min-h-[275px] flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-muted/40 p-3 text-center">
        {ticket?<><Qr text={location.origin+phonePath+"#pair="+ticket.code} size={220} label="One-time PWA pairing QR code"/>
          <span className="flex items-center gap-1.5 text-xs font-medium tabular-nums"><Clock3 size={14}/> Single use · {Math.floor(left/60)}:{String(left%60).padStart(2,"0")} left</span></>:
          error?<><p role="status" className="text-sm">{error}</p>
            <Button size="sm" onClick={()=>{report("");retry(a=>a+1);}}><QrCode size={16}/>New PWA QR</Button></>:
          <p role="status" className="text-sm text-muted-fg">Preparing a secure code…</p>}
      </div>
      <div className="space-y-4 text-sm">
        <div className="flex items-center gap-3"><img alt="" className="h-10 w-10 rounded-xl" src="/phone/app/192.png"/>
          <div><b>ZenConnect Phone</b><p className="text-xs text-muted-fg">Android &amp; iPhone</p></div></div>
        <ol className="list-decimal space-y-3 pl-4 leading-5 marker:font-semibold marker:text-primary">
          <li>Scan with the phone camera and tap <b>Connect phone</b>. Keep this code open until connected.</li>
          <li>Install from Chrome on Android or use <b>Share → Add to Home Screen</b> in Safari on iPhone.</li>
          <li>Open the app icon. If asked to pair again, scan a new code inside the app. Allow the microphone and choose <b>Details → Enable call alerts</b>.</li>
        </ol>
        <p className="flex gap-2 rounded-xl bg-primary/5 p-3 text-xs leading-5"><ShieldCheck size={17} className="mt-0.5 shrink-0 text-primary"/>Show this code only to the owner of extension {extension}. It grants access to their calls and history.</p>
      </div>
    </div>
  </Dialog>;
}
