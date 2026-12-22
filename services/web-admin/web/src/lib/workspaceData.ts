import type { HistoryItem } from "./call-history";
import { startOfDay } from "./zone";

/** The last seven days (midnights) in the console's time zone, today last. */
export function localDays(now:Date) {
  return Array.from({length:7},(_,i)=>startOfDay(now,i-6));
}

export function activity(days:Date[], rows:HistoryItem[]) {
  return days.map(day=>{
    const next=startOfDay(day,1);
    const calls=rows.filter(c=>Date.parse(c.started_at)>=+day && Date.parse(c.started_at)<+next);
    const incoming=calls.filter(c=>c.direction==="incoming").length;
    return {day,calls,incoming,outgoing:calls.length-incoming,missed:calls.filter(c=>c.status==="missed").length};
  });
}

export function sortRows(rows:Record<string,unknown>[],key:string,desc:boolean) {
  const compare = new Intl.Collator(undefined,{numeric:true,sensitivity:"base"});
  return [...rows].sort((a,b)=>{
    const x=a[key], y=b[key];
    if(x==null||y==null) return Number(x==null)-Number(y==null);
    const n=typeof x==="number"&&typeof y==="number"?x-y:compare.compare(String(x),String(y));
    return desc?-n:n;
  });
}

export function outcomes(rows:Record<string,unknown>[]) {
  return rows.flatMap(row=>{
    const {queue,offered,answered,abandoned}=row;
    if(typeof queue!=="string"||typeof offered!=="number"||typeof answered!=="number"||typeof abandoned!=="number")return [];
    return [{id:queue,name:queue.replaceAll("_"," "),offered,answered,abandoned,
      other:Math.max(0,offered-answered-abandoned)}];
  });
}
