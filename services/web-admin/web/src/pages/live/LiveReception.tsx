import {useEffect,useRef,useState} from "react";
import {AudioLines,Phone,PhoneOff} from "lucide-react";
import {api} from "@/lib/api";
import {Button} from "@/components/ui/button";

type Turn={route:string;reply:string;transcript:string;ms:number;wav:string};
type Phase="idle"|"connecting"|"listening"|"thinking"|"speaking";
type Session={active:boolean;stream?:MediaStream;ctx:AudioContext;cancel?:()=>void};
const labels={idle:"Ready",connecting:"Connecting",listening:"Listening",thinking:"Understanding speech",speaking:"Replying"};
function close(s:Session){
 s.active=false;s.cancel?.();s.stream?.getTracks().forEach(t=>t.stop());
 if(s.ctx.state!=="closed")void s.ctx.close().catch(()=>{});
}
function capture(s:Session,level:(v:number)=>void){
 return new Promise<string>((resolve,reject)=>{
  const input=s.ctx.createMediaStreamSource(s.stream!);
  const node=s.ctx.createScriptProcessor(1024,1,1);
  const pcm=new DataView(new ArrayBuffer(192000));
  let n=0,spoken=0,quiet=0,done=false;
  function finish(cancel=false){
   if(done)return;
   done=true;window.clearTimeout(timer);node.onaudioprocess=null;input.disconnect();node.disconnect();
   s.stream?.getAudioTracks().forEach(t=>{t.enabled=false});
   level(0);
   if(cancel||n<8000)return reject(new Error("Microphone unavailable"));
   if(!spoken)return resolve("");
   let raw="";
   for(let i=0;i<n*2;i+=8192)raw+=String.fromCharCode(...new Uint8Array(pcm.buffer,i,Math.min(8192,n*2-i)));
   resolve(btoa(raw));
  }
  const timer=window.setTimeout(()=>finish(),6900);
  s.cancel=()=>finish(true);
  s.stream?.getAudioTracks().forEach(t=>{t.enabled=true});
  node.onaudioprocess=e=>{
   const data=e.inputBuffer.getChannelData(0);
   let sum=0;
   for(let i=0;i<data.length&&n<96000;i++){
    const v=data[i];sum+=v*v;pcm.setInt16(2*n++,Math.round(32767*Math.max(-1,Math.min(1,v))),true)
   }
   const rms=Math.sqrt(sum/data.length);level(Math.min(100,Math.round(rms*950)));
   if(rms>.012){spoken++;quiet=0}else quiet++;
   if(n>=96000||(spoken>=3&&quiet>=12&&n>=16000))finish();
  };
  input.connect(node);node.connect(s.ctx.destination);
 });
}
async function play(s:Session,wav:string){
 const buf=await s.ctx.decodeAudioData(Uint8Array.from(atob(wav),c=>c.charCodeAt(0)).buffer);
 if(!s.active)return;
 await new Promise<void>(resolve=>{
  const audio=s.ctx.createBufferSource();audio.buffer=buf;audio.connect(s.ctx.destination);
  audio.onended=()=>resolve();s.cancel=()=>{audio.stop();resolve()};audio.start();
 });
}
export function LiveReception({base,lang,onRoute}:{base:string;lang:string;onRoute:(key:string)=>void}){
 const ref=useRef<Session|null>(null);
 const [phase,set]=useState<Phase>("idle");
 const [level,meter]=useState(0);
 const [turns,show]=useState<Omit<Turn,"wav">[]>([]);
 const [note,notify]=useState("");
 const [route,suggest]=useState("");
 const ar=lang==="ar";
 const idle=phase==="idle";
 function end(){
  const s=ref.current;ref.current=null;if(s)close(s);set("idle");meter(0);
 }
 useEffect(()=>{
  const hidden=()=>{if(document.hidden&&ref.current){end();notify("Session ended when you left the page.")}};
  document.addEventListener("visibilitychange",hidden);
  return ()=>{document.removeEventListener("visibilitychange",hidden);if(ref.current)close(ref.current)};
 },[]);
 async function start(){
  if(ref.current)return;
  notify("");suggest("");show([]);set("connecting");
  let s:Session|undefined;
  try{
   s={active:true,ctx:new AudioContext({sampleRate:16000})};ref.current=s;
   if(s.ctx.sampleRate!==16000)throw Error();
   await s.ctx.resume();
   if(!s.active)return;
   s.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true},video:false});
   if(!s.active){s.stream.getTracks().forEach(t=>t.stop());return}
   let misses=0;
   for(let i=0;i<3&&s.active;i++){
    set("listening");
    const pcm=await capture(s,meter);
    if(!s.active)return;
    if(!pcm){notify("No speech heard. Check your microphone and start again.");break}
    set("thinking");
    const {wav,...t}=await api<Turn>(base+"/speech",{method:"POST",body:{practice:true,lang,pcm}});
    if(!s.active)return;
    if(t.route==="optout"){show([]);suggest("");notify("Stopped for privacy. No workflow opened.");break}
    show(prev=>[...prev,t]);
    if(t.route!=="uncertain")suggest(t.route);
    set("speaking");await play(s,wav);
    if(!s.active)return;
    if(t.route==="handoff"||t.route==="refund"){notify("Human review suggested. No live transfer was made.");break}
    if(t.route==="uncertain"&&++misses>=2){suggest("handoff");notify("Speech was unclear. Try a training handoff.");break}
    if(i===2)notify("Three turns complete. Review the suggested workflow below.");
   }
  }catch{
   if(!s||s.active)notify("Voice unavailable. Check microphone permission or use text practice.");
  }finally{if(!s||ref.current===s)end()}
 }
 return <section className="rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm">
  <div className="flex flex-wrap items-center justify-between gap-3">
   <div><h3 className="flex items-center gap-2 font-semibold"><AudioLines size={18}/>Live AI receptionist · {ar?"العربية":"English"}</h3>
   <p className="mt-1 text-xs text-muted-fg">Private microphone test · Up to three turns, six seconds each. Use fictional details only.</p></div>
   {idle?<Button onClick={()=>void start()}><Phone size={15}/> Start voice session</Button>:<Button onClick={()=>{end();notify("Stopped.")}}><PhoneOff size={15}/> End session</Button>}
  </div>
  <div className="mt-3 flex flex-wrap items-center gap-3">
   <span role="status" className="font-medium">{labels[phase]}</span>
   {!idle&&<div className="h-1.5 w-28 overflow-hidden rounded bg-muted"><div className="h-full bg-primary" style={{width:level+"%"}}/></div>}
   <span dir="auto" className="text-muted-fg">{ar?"جرّب: أريد التحدث إلى موظف":"Try saying “When is the next bus?”"}</span>
  </div>
  {turns.map((t,i)=><div key={i} className="mt-3 rounded-lg border border-border bg-card p-3">
   <div className="flex justify-between text-xs text-muted-fg"><span>Turn {i+1} · {t.route}</span><span>{(t.ms/1000).toFixed(1)} s</span></div>
   <p dir="auto" className="mt-2">{t.transcript||"No clear words"}</p><p dir="auto" className="mt-1 font-medium text-primary">{t.reply}</p></div>)}
  {note&&<p className="mt-3" role="status">{note}</p>}
  {idle&&route&&<button className="mt-3 font-medium text-primary underline" onClick={()=>onRoute(route)}>Select {route} training scenario</button>}
  {idle&&turns.length>0&&<button className="ms-4 mt-3 text-muted-fg underline" onClick={()=>{show([]);suggest("");notify("")}}>Clear conversation</button>}
 </section>
}
