import { ScanText } from "lucide-react";
import { duration } from "@/lib/format";

export type AutoReview={state:"privacy"|"uncertain"|"review";partial?:boolean;cues?:{kind:string;line:number}[];hits:{kind:string;line:number}[]};
const details:Record<string,[string,string]>={
 handoff:["Human assistance · طلب موظف","Check whether a person joined or a callback was agreed."],
 refund:["Booking or refund · الحجز والاسترداد","Verify the request and any promised follow-up before updating the case."],
 complaint:["Complaint · شكوى","Check the complaint details, owner and next update."],
 schedule:["Timetable · مواعيد الرحلات","Verify the route and date against an approved schedule."]
};
export function LocalReview({review,lines,seek}:{review:AutoReview;lines:{start:number;text:string}[];seek:(t:number)=>void}){
 const primary=details[review.hits[0]?.kind??""];
 return <section aria-label="Automatic call review" className="mb-4 rounded-xl border border-primary/25 bg-primary/5 p-4 text-sm">
  <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="flex items-center gap-2 font-semibold"><ScanText size={17}/>Automatic call review</h3><span className="text-xs text-muted-fg">On this VM · Draft {review.partial?"· Limited evidence":""}</span></div>
  {review.state==="privacy"?<p className="mt-2">Possible recording objection. Check consent before further use.</p>:!primary?<p className="mt-2">No reliable topic detected. Review the audio before assigning follow-up.</p>:<>
   <p className="mt-2 font-medium">{primary[0]}</p><p>{primary[1]}</p>
   <div className="mt-3 grid gap-2 sm:grid-cols-2">{review.hits.map(({line,kind})=>{
    const item=lines[line];
    if(!item||!details[kind])return null;
    return <button key={kind} onClick={()=>seek(item.start)} className="min-w-0 rounded-lg border border-border bg-card p-3 text-start hover:border-primary">
     <span className="flex justify-between gap-2 text-xs font-semibold text-primary"><span>{details[kind]?.[0]}</span><span>{duration(Math.floor(item.start))}</span></span>
     <span dir="auto" className="mt-1 block line-clamp-2 break-words">{item.text}</span></button>
   })}</div>
  </>}
  {review.cues?.length?<div className="mt-3 flex flex-wrap items-center gap-2 text-xs"><span>Speech cues</span>{review.cues.map(({kind,line})=>
   <button key={line} className="rounded-full border border-border bg-card px-3 py-1" onClick={()=>seek(lines[line]?.start??0)}>
    {kind==="concern"?"Possible concern":kind==="thanks"?"Thanks":"Follow-up language"} · {duration(Math.floor(lines[line]?.start??0))}
   </button>)}</div>:null}
  <p className="mt-2 text-xs text-muted-fg">Select evidence to listen. Verify speaker roles before assessing sentiment or coaching.</p>
 </section>
}
