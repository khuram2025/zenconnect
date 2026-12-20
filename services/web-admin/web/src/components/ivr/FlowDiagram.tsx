import { useMemo } from "react";
import {
  Bot, CircleAlert, Clock, Globe, GitBranch, Grid3x3, Phone, PhoneForwarded, PhoneIncoming, PhoneOff, Volume2, type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { BOX, layout, portsOf, promptText, STEP, stepTitle, RUNTIME_NOTE, type FlowDef, type FlowNode, type Issue, type NodeType } from "@/lib/ivr-flow";

export const STEP_ICON: Record<NodeType, LucideIcon> = {
  answer: PhoneIncoming, play: Volume2, collect_dtmf: Grid3x3, condition: GitBranch, route: Phone,
  transfer: PhoneForwarded, http_tool: Globe, ai_agent: Bot, hangup: PhoneOff,
};
const TONE: Record<string, string> = {
  slate: "bg-slate-500/10 text-slate-600 dark:text-slate-300",
  sky: "bg-sky-500/10 text-sky-600",
  violet: "bg-violet-500/10 text-violet-600",
  amber: "bg-amber-500/10 text-amber-600",
  emerald: "bg-emerald-500/10 text-emerald-600",
  indigo: "bg-indigo-500/10 text-indigo-600",
  fuchsia: "bg-fuchsia-500/10 text-fuchsia-600",
  rose: "bg-rose-500/10 text-rose-600",
};

/**
 * The flow as columns, left to right by how far each step is from the first one.
 * Arrows carry the exit's name ("Press 1", "Otherwise"); a highlighted path shows
 * the last test call.
 */
export function FlowDiagram({ flow, selected, onSelect, issues, path }: {
  flow: FlowDef;
  selected: string | null;
  onSelect: (id: string) => void;
  issues: Map<string, Issue[]>;
  path?: string[];
}) {
  const pos = useMemo(() => layout(flow), [flow]);
  const reach = useMemo(() => portsReach(flow), [flow]);
  const lang = flow.default_language;
  const visited = useMemo(() => new Set(path ?? []), [path]);
  const pathEdges = useMemo(() => {
    const s = new Set<string>();
    if (path) for (let i = 1; i < path.length; i++) s.add(`${path[i - 1]}>${path[i]}`);
    return s;
  }, [path]);
  const width = Math.max(...[...pos.values()].map((p) => p.x + BOX.w), 400) + 40;
  const height = Math.max(...[...pos.values()].map((p) => p.y + BOX.h), 200) + 40;

  const edges: Array<{ from: FlowNode; label: string; to: string; key: string }> = [];
  for (const n of flow.nodes) for (const p of portsOf(n)) if (p.target && pos.has(p.target)) {
    const other=edges.find(x=>x.from===n&&x.to===p.target);
    if(other)other.label+=" / "+(p.short??p.label);
    else edges.push({ from:n,label:p.short??p.label,to:p.target,key:n.id+":"+p.key });
  }

  return (
    <div className="relative" style={{ width, height }}>
      <svg width={width} height={height} className="absolute inset-0" aria-hidden>
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className="fill-muted-fg/60" /></marker>
          <marker id="arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className="fill-primary" /></marker>
        </defs>
        {edges.map((e, i) => {
          const a = pos.get(e.from.id)!;
          const b = pos.get(e.to)!;
          const hot = selected===e.from.id || pathEdges.has(`${e.from.id}>${e.to}`);
          const back = b.x <= a.x;
          const x1 = a.x + BOX.w, y1 = a.y + BOX.h / 2;
          const x2 = back ? b.x + BOX.w / 2 : b.x, y2 = back ? b.y + BOX.h : b.y + BOX.h / 2;
          const d = back
            ? `M${x1},${y1} C${x1 + 60},${y1 + 10} ${x2 + 30},${y2 + 50 + (i % 3) * 8} ${x2},${y2 + 2}`
            : `M${x1},${y1} C${x1 + BOX.gx / 2},${y1} ${x2 - BOX.gx / 2},${y2} ${x2 - 2},${y2}`;
          const mx = back ? (x1 + x2) / 2 + 30 : (x1 + x2) / 2;
          const my = back ? Math.max(y1, y2) + 24 : (y1 + y2) / 2;
          return (
            <g key={e.key}>
              <path d={d} fill="none" strokeWidth={hot ? 2.2 : 1.3} strokeDasharray={back ? "4 3" : undefined} className={hot ? "stroke-primary" : "stroke-muted-fg/40"} markerEnd={`url(#${hot ? "arrow-hot" : "arrow"})`} />
              <title>{e.label}</title>{(hot||(!back&&edges.filter(x=>x.to===e.to).length===1)) && e.from.type !== "answer" && e.from.type !== "play" && (
                <text x={back ? mx : x2 - 8} y={back ? my - 3 : y2 - 6} textAnchor={back ? "middle" : "end"} className={cn("text-[10px]", hot ? "fill-primary font-medium" : "fill-muted-fg")}>
                  {e.label.length > 14 ? `${e.label.slice(0, 13)}…` : e.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {flow.nodes.map((n) => {
        const p = pos.get(n.id)!;
        const I = STEP_ICON[n.type];
        const errs = issues.get(n.id) ?? [];
        const hasErr = errs.some((x) => x.severity === "error");
        const sub = n.type === "play" || n.type === "collect_dtmf" ? promptText(n.prompt, lang) : n.label ? stepTitle({ ...n, label: undefined }) : STEP[n.type].label;
        const unreachable = !reach.has(n.id);
        return (
          <button
            key={n.id}
            type="button"
            onClick={() => onSelect(n.id)}
            style={{ left: p.x, top: p.y, width: BOX.w, height: BOX.h }}
            className={cn(
              "absolute flex items-center gap-2.5 rounded-xl border bg-card px-3 text-left shadow-sm transition-shadow hover:shadow-md",
              selected === n.id ? "border-primary ring-4 ring-primary/15" : hasErr ? "border-danger/60" : "border-border",
              visited.has(n.id) && selected !== n.id && "border-primary/60",
              unreachable && "opacity-60",
            )}
            title={unreachable ? "No step leads here" : undefined}
          >
            <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", TONE[STEP[n.type].tone])}><I className="h-4 w-4" /></span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1 truncate text-[12.5px] font-medium">
                {flow.start === n.id && <span className="rounded bg-primary/10 px-1 text-[10px] font-semibold text-primary">START</span>}
                <span className="truncate">{stepTitle(n)}</span>
              </span>
              <span className="block truncate text-[11.5px] text-muted-fg">{sub || "No message yet"}</span>
            </span>
            {hasErr ? <CircleAlert className="h-4 w-4 shrink-0 text-danger" /> : RUNTIME_NOTE[n.type] && n.type === "ai_agent" ? <Clock className="h-3.5 w-3.5 shrink-0 text-warning" /> : null}
          </button>
        );
      })}
    </div>
  );
}

function portsReach(flow: FlowDef): Set<string> {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const stack = [flow.start];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    for (const p of portsOf(byId.get(id)!)) stack.push(p.target);
  }
  return seen;
}
