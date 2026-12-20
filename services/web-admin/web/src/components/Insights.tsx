import { useId, useState } from "react";
import type { LucideIcon } from "lucide-react";

export function Metric({icon:Icon,label,value,note,tone="blue"}:{icon:LucideIcon;label:string;value:string|number;note?:string;tone?:"blue"|"teal"|"amber"|"rose"|"violet"}) {
  return <div className="zc-metric" data-tone={tone}>
    <span className="zc-metric-icon"><Icon size={18} strokeWidth={1.9}/></span>
    <div className="min-w-0"><div className="text-[12.5px] font-medium text-muted-fg">{label}</div>
    <div className="mt-1 text-[23px] font-semibold leading-tight tracking-tight tabular">{value}</div>
    {note && <div className="mt-1 text-xs text-muted-fg">{note}</div>}</div>
  </div>
}

export function CallVolume({hours}:{hours:Array<{hour:number;calls:number}>}) {
  const id = useId();
  const data = hours.map(h=>Number(h.calls));
  const peak = Math.max(...data);
  const [focus,setFocus]=useState<number|null>(null);
  const selected = focus!==null && focus<data.length ? focus : data.indexOf(peak);
  const label = (i:number)=> String(hours[i]?.hour ?? i).padStart(2,"0")+":00";
  if (!data.length || !peak) return <p className="py-12 text-center text-muted-fg">No calls in this period</p>;
  return <div>
    <div className="mb-4 flex items-center justify-between gap-3 text-xs text-muted-fg">
      <span>{focus === null ? "Peak hour" : "Selected hour"} <strong className="ml-1 text-fg">{label(selected)}</strong></span>
      <span className="font-semibold tabular text-primary" aria-live="polite">{data[selected]} {data[selected]===1?"call":"calls"}</span>
    </div>
    <div className="zc-bars" role="group" aria-label="Calls by hour" aria-describedby={id} onMouseLeave={()=>setFocus(null)}>
      {data.map((v,i)=><button type="button" key={i} aria-label={label(i)+", "+v+" calls"} aria-pressed={selected===i}
        onFocus={()=>setFocus(i)} onMouseEnter={()=>setFocus(i)} onClick={()=>setFocus(i)}
        onKeyDown={e=>{if(e.key==="ArrowRight"||e.key==="ArrowLeft"){e.preventDefault();const siblings=e.currentTarget.parentElement!.children;(siblings[(i+(e.key==="ArrowLeft"?data.length-1:1))%data.length] as HTMLElement).focus()}}}>
        <span style={{height:(v/peak*100)+"%"}}/>
      </button>)}
    </div>
    <div id={id} className="mt-2 flex justify-between text-[11px] text-muted-fg tabular">{[0,4,8,12,16,20,23].filter(i=>i<data.length).map(h=><span key={h}>{label(h)}</span>)}</div>
  </div>
}

export function RatioRing({rate,label}:{rate:number|null;label:string}) {
  return <div className="zc-ring" role="img" aria-label={label+" "+(rate==null?"unavailable":rate+"%")}>
    <svg viewBox="0 0 120 120" aria-hidden="true">
      <circle cx="60" cy="60" r="50" stroke="hsl(var(--muted))"/>
      <circle cx="60" cy="60" r="50" stroke="hsl(var(--primary))" pathLength="100" strokeDasharray={String(rate??0)+" 100"} strokeLinecap="round" transform="rotate(-90 60 60)"/>
    </svg><div><b>{rate==null?"—":rate+"%"}</b><span>{label}</span></div>
  </div>
}
