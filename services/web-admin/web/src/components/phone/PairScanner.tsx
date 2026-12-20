import { useEffect, useRef, useState } from "react";
import { Camera, ImagePlus, RefreshCw, SwitchCamera } from "lucide-react";
import { readPairCode } from "@/lib/phone-app";
import { Button } from "@/components/ui/button";

const wrong="Use a ZenConnect PWA QR from this server. Native app codes are different.";
function explain(e:unknown){
  switch((e as Error)?.name){
    case "NotAllowedError": case "SecurityError": return "Camera access is blocked. Allow camera access in site settings, then try again.";
    case "NotFoundError": case "OverconstrainedError": return "No camera was found on this device. Try the QR image option instead.";
    case "NotReadableError": case "AbortError": return "The camera may be in use. Close other camera apps, then try again.";
    default: return "The camera could not start. Try again or choose a QR image.";
  }
}

function frame(source:CanvasImageSource,w:number,h:number,limit:number,canvas:HTMLCanvasElement){
  const scale=Math.min(1,limit/Math.max(w,h));
  const width=Math.max(1,Math.round(w*scale)),height=Math.max(1,Math.round(h*scale));
  if(canvas.width!==width || canvas.height!==height){canvas.width=width;canvas.height=height;}
  const ctx=canvas.getContext("2d",{willReadFrequently:true})!;
  ctx.drawImage(source,0,0,width,height);
  return ctx.getImageData(0,0,width,height);
}

// Keep camera frames and selected photos entirely on this device.
export function ImagePair({onRead}:{onRead:(code:string)=>void}){
  const input=useRef<HTMLInputElement>(null);
  const [busy,setBusy]=useState(false);
  const [error,report]=useState("");
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  async function read(file:File){
    report("");
    if(file.size>16*1024*1024){report("Choose a QR image smaller than 16 MB.");return;}
    setBusy(true);
    let bitmap:ImageBitmap|undefined;
    try{
      bitmap=await createImageBitmap(file);
      const {default:decode}=await import("jsqr");
      const canvas=document.createElement("canvas");
      for(const size of [1600,900]){
        const image=frame(bitmap,bitmap.width,bitmap.height,size,canvas);
        const result=decode(image.data,image.width,image.height);
        if(!alive.current)return;
        if(!result)continue;
        const code=readPairCode(result.data);
        if(code)onRead(code);else report(wrong);
        return;
      }
      report("No QR code found. Crop the image to show the full code and its white border.");
    }catch{report("Unable to read that image. Try a PNG or JPEG of the QR code.");}
    finally{bitmap?.close();if(alive.current)setBusy(false);}
  }
  return <div>
    <input type="file" hidden aria-label="QR image file" accept="image/*" ref={input} onChange={e=>{
      const file=e.target.files?.[0];e.target.value="";if(file)void read(file);
    }}/>
    <Button className="w-full" variant="secondary" loading={busy} onClick={()=>input.current?.click()}><ImagePlus size={18}/>Choose QR image</Button>
    {error&&<p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
  </div>;
}

type Props={onRead:(code:string)=>void;cancel:()=>void;showCode:()=>void};
export function PairScanner({onRead,cancel,showCode}:Props){
  const el=useRef<HTMLVideoElement>(null);
  const [error,report]=useState("");
  const [live,ready]=useState(false);
  const [hint,guide]=useState("");
  const [attempt,retry]=useState(0);
  const [front,flip]=useState(false);
  useEffect(()=>{
    let stopped=false,timer=0,watchdog=0;
    let stream:MediaStream|undefined;
    const video=el.current!;
    function close(){
      stopped=true;clearTimeout(timer);clearTimeout(watchdog);
      stream?.getTracks().forEach(t=>t.stop());
      if(video.srcObject===stream)video.srcObject=null;
    }
    function fail(message:string){
      if(stopped)return;
      close();ready(false);report(message);
    }
    function interrupted(){fail("Camera paused. Restart the scan when you’re ready.");}
    async function start(){
      ready(false);report("");guide("");
      if(!navigator.mediaDevices?.getUserMedia){
        fail("This browser cannot open the camera. Use your phone’s Camera app or choose a QR image.");return;
      }
      watchdog=window.setTimeout(()=>fail("No camera preview. Check camera permission and the privacy shutter, then retry."),12000);
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:front?"user":"environment"},width:{ideal:1280}}});
      if(stopped){close();return;}
      stream.getVideoTracks()[0]?.addEventListener("ended",interrupted,{once:true});
      video.muted=true;video.playsInline=true;video.srcObject=stream;
      await video.play();
      if(stopped)return;
      const {default:decode}=await import("jsqr");
      const canvas=document.createElement("canvas");
      let lastLight=performance.now(),lastFrame=lastLight,lastTime=-1;
      function read(){
        if(stopped)return;
        const now=performance.now();
        try{
          if(video.readyState>=2 && video.videoWidth && video.videoHeight && video.currentTime!==lastTime){
            lastTime=video.currentTime;lastFrame=now;
            const image=frame(video,video.videoWidth,video.videoHeight,960,canvas);
            let light=false;
            for(let i=0;i<image.data.length;i+=128){
              if(image.data[i]!>26||image.data[i+1]!>26||image.data[i+2]!>26){light=true;break;}
            }
            if(light){
              clearTimeout(watchdog);lastLight=now;ready(true);
              const result=decode(image.data,image.width,image.height,{inversionAttempts:"dontInvert"});
              if(result){
                const code=readPairCode(result.data);
                if(code){close();onRead(code);return;}
                guide(wrong);
              }
            }else ready(false);
          }
          if(now-lastFrame>5000){fail("The camera stopped sending video. Try another camera or choose a QR image.");return;}
          if(now-lastLight>4500){fail("The camera image is dark. Open the privacy shutter, check the lighting or switch cameras.");return;}
        }catch{fail("The preview could not be read. Try another camera or choose a QR image.");return;}
        timer=window.setTimeout(read,180);
      }
      read();
    }
    // Avoid requesting two camera streams during a strict-mode remount.
    const begin=window.setTimeout(()=>void start().catch(e=>fail(explain(e))),0);
    window.addEventListener("pagehide",interrupted);
    return ()=>{clearTimeout(begin);window.removeEventListener("pagehide",interrupted);close();};
  },[attempt,front,onRead]);
  return <section className="space-y-3">
    <div className="relative overflow-hidden rounded-2xl border border-border bg-slate-100">
      <video ref={el} aria-label="QR scanner" playsInline autoPlay muted
        style={{visibility:live?"visible":"hidden",height:error?0:"min(39dvh,330px)",width:"100%",objectFit:"contain"}}/>
      {!live?<div className={error?"p-5 text-center":"absolute inset-0 grid content-center justify-items-center p-4 text-center"}>
        <Camera size={32} className="mx-auto mb-2 text-blue-700"/>
        <p role={error?"alert":"status"} className="text-sm font-medium text-slate-800">{error||"Starting camera… Allow access when prompted."}</p>
      </div>:null}
    </div>
    {live&&<p role="status" className="text-sm">{hint||"Point your phone at the PWA QR on the computer. Keep the entire code in view."}</p>}
    <div className="flex flex-wrap gap-2">
      {error&&<Button className="flex-1" onClick={()=>retry(a=>a+1)}><RefreshCw size={16}/>Retry camera</Button>}
      <Button variant="secondary" className="flex-1" onClick={()=>flip(v=>!v)}><SwitchCamera size={16}/>Switch camera</Button>
    </div>
    <ImagePair onRead={onRead}/>
    <Button className="w-full" variant="secondary" onClick={showCode}>Show my QR code on this computer</Button>
    <Button variant="ghost" className="w-full" onClick={cancel}>Cancel scan</Button>
  </section>;
}
