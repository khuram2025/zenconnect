import {useState, useEffect, useRef} from "react";
import {api} from "@/lib/api";
import {Button} from "@/components/ui/button";

type Turn={transcript:string,reply:string,wav:string,ms:number,route:string};
export function VoicePractice({base,lang,onDraft}:{base:string,lang:string,onDraft:(s:string)=>void}){
 const [state,set]=useState("idle");
 const [message,notify]=useState("");
 const [turn,show]=useState<Turn|null>(null);
 const [url,setUrl]=useState("");
 useEffect(()=>{
   if(!turn){setUrl("");return}
   const bytes=Uint8Array.from(atob(turn.wav),v=>v.charCodeAt(0));
   const href=URL.createObjectURL(new Blob([bytes],{type:"audio/wav"}));
   setUrl(href);
   return ()=>URL.revokeObjectURL(href);
 },[turn]);
 const stop=useRef<null|(()=>void)>(null);
 const serial=useRef(0);
 useEffect(()=>()=>{serial.current++;stop.current?.()},[]);
 const ar=lang==="ar";
 async function start(){
   if(state!=="idle")return;
   const id=++serial.current;
   show(null);notify("");set("asking");
   let stream:MediaStream|undefined,ctx:AudioContext|undefined,timer=0;
   const release=()=>{
     window.clearTimeout(timer);
     stream?.getTracks().forEach(t=>t.stop());
     if(ctx&&ctx.state!=="closed")void ctx.close().catch(()=>{});
     stop.current=null;
   };
   try{
     if(!navigator.mediaDevices?.getUserMedia)throw Error();
     ctx=new AudioContext({sampleRate:16000});
     stop.current=release;
     await ctx.resume();
     if(id!==serial.current)return release();
     stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
     if(id!==serial.current)return release();
     const input=ctx.createMediaStreamSource(stream);
     const node=ctx.createScriptProcessor(2048,1,1);
     const samples=new DataView(new ArrayBuffer(192000));
     let count=0,ended=false;
     async function finish(){
       if(ended||id!==serial.current)return;
       ended=true;
       node.disconnect();input.disconnect();release();set("thinking");
       try{
         if(count<8000){notify("Too short. Speak for at least half a second.");return}
         let raw="";
         for(let i=0;i<count*2;i+=8192)raw+=String.fromCharCode(...new Uint8Array(samples.buffer,i,Math.min(8192,count*2-i)));
         const answer=await api<Turn>(base+"/speech",{method:"POST",body:{practice:true,lang,pcm:btoa(raw)}});
         if(id!==serial.current)return;
         show(answer);
       }catch{if(id===serial.current)notify("Voice busy or unavailable. Try again or use text.")}
       finally{if(id===serial.current)set("idle")}
     }
     stop.current=()=>{ended=true;node.disconnect();input.disconnect();release()};
     node.onaudioprocess=(e)=>{
       if(ended)return;
       const src=e.inputBuffer.getChannelData(0);
       for(let i=0;i<src.length&&count<96000;i++)samples.setInt16(2*count++,Math.round(Math.max(-1,Math.min(1,src[i]!))*32767),true);
       if(count>=96000)void finish();
     };
     input.connect(node);node.connect(ctx.destination);
     set("recording");
     timer=window.setTimeout(()=>void finish(),6000);
   }catch{
     release();
     if(id===serial.current){notify("Microphone unavailable. Check permission or type below.");set("idle")}
   }
 }
 return <div className="space-y-2 rounded-lg border p-3 text-sm">
   <div className="flex flex-wrap items-center justify-between gap-2">
    <b>{ar?"تجربة صوتية · العربية":"Voice practice · English"}</b>
    {state==="idle"?<Button variant="secondary" onClick={()=>void start()}>Speak for 6 seconds</Button>:
     <Button variant="secondary" onClick={()=>{serial.current++;stop.current?.();set("idle")}}>Discard</Button>}
   </div>
   <p className="text-xs text-muted-fg">Fictional requests only. One microphone turn goes to this VM for a spoken preview. No phone call, saved recording or case.</p>
   <div role="status">{message||(state==="recording"?"Listening…":state==="thinking"?"Transcribing on the VM…":state==="asking"?"Waiting for microphone…":"")}</div>
   {turn&&<div className="space-y-2">
     <div className="text-xs text-muted-fg">Suggested route · {turn.route} · {(turn.ms/1000).toFixed(1)} s processing</div>
     <div dir="auto" className="break-words">{turn.transcript||"No draft available"}</div>
     <div dir="auto" className="font-medium">{turn.reply}</div>
     {url&&<audio className="w-full" autoPlay controls controlsList="nodownload" src={url}/>}
     <div className="flex flex-wrap gap-2">
       {turn.transcript&&<Button variant="secondary" onClick={()=>{onDraft(turn.transcript);show(null)}}>Review in text box</Button>}
       <Button variant="secondary" onClick={()=>show(null)}>Clear preview</Button>
     </div>
   </div>}
 </div>
}
