// Public build settings only. Server authorization remains authoritative.
// Enable pilot behavior only on the configured host with a complete test route.
const host = import.meta.env.VITE_PILOT_HOST?.trim().toLowerCase();
export const pilotQueue: string = import.meta.env.VITE_PILOT_QUEUE_ID?.trim() || "";
export const pilotDid: string = import.meta.env.VITE_PILOT_DID?.trim() || "";
export const pilotPrefix = /^\+9661[123467]\d{6}2$/.test(pilotDid) ? "0" + pilotDid.slice(4,-1) : "";
export const pilotScope = pilotDid.slice(-4) || "pilot";
export const publicPilot = typeof window !== "undefined" && !!host && window.location.hostname === host
  && !!pilotPrefix && !!pilotQueue;

export function displayQueue(name:string) {
  return name.replaceAll("_"," ").replace(/\s+/g," ").trim();
}

export function agentLabel(state:string|null|undefined){
  if(!state)return "Status unavailable";
  const words=state.toLowerCase().replaceAll("_"," ");
  return words.slice(0,1).toUpperCase()+words.slice(1);
}
export function queueCount(count:number) {
  return count+" "+(count===1?"queue":"queues");
}

// Separate from the live query cache. This fixture follows the synthetic QA-DS seed.
export const sampleCalls=Array.from({length:12},(_,i)=>{
 const outbound=i%3===1;
 const seconds=[2,5,7,11].includes(i)?0:38+i*13;
 return {peer:"QA-DS-"+String.fromCharCode(65+i),language:i%2?"English":"Arabic",
   direction:outbound?"Outgoing":"Incoming",result:seconds?"Answered":outbound?"No answer":"Missed",
   seconds,wait:12,minute:22*60+59-i*11};
});

export const steps={
  ready:["ringing"],ringing:["connected","overflow"],connected:["held","transfer","wrap"],held:["connected"],
  transfer:["connected","wrap"],overflow:["ready"],wrap:["done"],done:["ready"]
} as const;
export type Step=keyof typeof steps;
export function advance(current:Step,next:Step):Step {
  return (steps[current] as readonly Step[]).includes(next)?next:current;
}
