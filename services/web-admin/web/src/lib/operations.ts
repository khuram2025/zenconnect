export type Bucket={day:string;queue:string;hr:number;offered:number;answered:number;abandoned:number;short:number;overflowed:number;within_target:number;longest:number|null};
export type Signal={day:string;lab:boolean;scope:string;intents:string[];cues:string[];partial:boolean;seconds:number;status:string;connected:boolean|null};
export type Digest={days:string[];created:string;today:string;zone:string;buckets:Bucket[];signals?:Signal[]};

export function summary(rows:Bucket[]){
  let offered=0,answered=0,abandoned=0,short=0,overflow=0,sla=0,max=0;
  const hours=Array<number>(24).fill(0);
  for(const r of rows){
    offered+=r.offered;answered+=r.answered;abandoned+=r.abandoned;
    short+=r.short;overflow+=r.overflowed;sla+=r.within_target;
    max=Math.max(max,r.longest??0);
    hours[r.hr]+=r.offered;
  }
  const denominator=answered+abandoned-short;
  return {offered,answered,abandoned,short,overflow,max,hours,peak:offered?hours.indexOf(Math.max(...hours)):null,
    service:denominator>0?Math.round(100*sla/denominator):null,
    rate:offered>short?Math.round(100*(abandoned-short)/(offered-short)):null};
}

// Deliberately keep missing days out of the denominator. Show sample size and never infer staffing.
export function baseline(days:string[],rows:Bucket[]){
  const daysWithData=days.map(day=>summary(rows.filter(r=>r.day===day))).filter(x=>x.offered>0);
  const n=daysWithData.length;
  if(n<3)return null;
  const average=daysWithData.reduce((n,d)=>n+d.offered,0)/n;
  const perHour=Array.from({length:24},(_,h)=>daysWithData.reduce((sum,d)=>sum+d.hours[h],0)/n);
  return {n,expected:Math.round(average),peak:perHour.indexOf(Math.max(...perHour))};
}

export function csvCell(value:unknown){
  const text=String(value??"");
  return '"'+(/^[\s\u0000-\u001f]*[=+@-]/.test(text)?"'":"")+text.replaceAll('"','""')+'"';
}

export const guidance:Record<string,[string,string]>={
  complaint:["Acknowledge the concern. Confirm who owns the next update and when.","تفهّم الشكوى، وأكّد من سيتابعها وموعد التواصل."],
  handoff:["Confirm the requested team and check whether a person answered.","أكّد القسم المطلوب وتحقق من استلام الموظف للمكالمة."],
  schedule:["Confirm departure, destination and date. Verify times with an approved source.","أكّد مدينة المغادرة والوجهة والتاريخ، وتحقق من الموعد من مصدر معتمد."],
  refund:["Clarify the booking or refund request. Do not promise an amount or date.","استوضح طلب الحجز أو الاسترداد، وتجنب الوعد بمبلغ أو موعد."],
  uncertain:["Restate the request and check that you understood it correctly.","أعد صياغة الطلب وتأكد من فهمه بشكل صحيح."]
};
