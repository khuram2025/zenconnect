import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ChevronRight,
  Compass,
  Grid2X2,
  GitFork,
  Search,
  AlertTriangle,
  Check,
  Undo2,
  ZoomIn,
  ZoomOut,
  Maximize2,
  ListTree,
  ArrowUpRight,
} from "lucide-react";
import {
  portsOf,
  STEP,
  stepTitle,
  promptText,
  layout,
  BOX,
  type FlowDef,
  type FlowNode,
  type Issue,
} from "@/lib/ivr-flow";
import { FlowDiagram, STEP_ICON } from "@/components/ivr/FlowDiagram";

export function firstDecision(flow: FlowDef) {
  const by = new Map(flow.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  let n = by.get(flow.start);
  while (n && !seen.has(n.id)) {
    seen.add(n.id);
    if (n.type === "collect_dtmf") return n.id;
    if (n.type === "condition") n = by.get(n.else);
    else if (n.type === "answer" || n.type === "play") n = by.get(n.next);
    else break;
  }
  return flow.start;
}
function info(n: FlowNode, f: FlowDef) {
  if (n.type === "play" || n.type === "collect_dtmf")
    return promptText(n.prompt, f.default_language) || STEP[n.type].hint;
  if (n.type === "route")
    return n.target.kind === "queue"
      ? "Queue · " + n.target.queue
      : n.target.kind + " · " + n.target.extension;
  if (n.type === "transfer") return "Forward · " + n.to;
  return STEP[n.type].hint;
}
function Icon({ node }: { node: FlowNode }) {
  const I = STEP_ICON[node.type];
  return (
    <span className={"iv-glyph iv-" + node.type}>
      <I size={18} />
    </span>
  );
}
function routeTo(f: FlowDef, id: string) {
  const by = new Map(f.nodes.map((n) => [n.id, n]));
  const prev = new Map<string, { from: string; label: string }>();
  const queue = [f.start];
  const seen = new Set(queue);
  for (const k of queue) {
    const n = by.get(k);
    if (!n) continue;
    for (const p of portsOf(n))
      if (!seen.has(p.target) && by.has(p.target)) {
        seen.add(p.target);
        prev.set(p.target, { from: k, label: p.short ?? p.label });
        queue.push(p.target);
      }
  }
  const trail: { node: FlowNode; label: string }[] = [];
  let key = id;
  while (prev.has(key)) {
    const x = prev.get(key)!;
    trail.unshift({ node: by.get(x.from)!, label: x.label });
    key = x.from;
  }
  return { trail, seen };
}
type Props = {
  flow: FlowDef;
  selected: string | null;
  issues: Map<string, Issue[]>;
  onSelect: (id: string) => void;
  path?: string[];
  onTest: () => void;
  focusEdit: () => void;
};
export function FlowExplorer({ flow, selected, issues, onSelect, path, onTest, focusEdit }: Props) {
  const [mode, setMode] = useState("Path");
  const [search, filter] = useState("");
  const [zoom, scale] = useState(1);
  const [history, remember] = useState<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const nodes = flow.nodes,
    by = new Map(nodes.map((n) => [n.id, n]));
  const n = by.get(selected ?? "") ?? by.get(flow.start) ?? nodes[0];
  const { trail, seen } = routeTo(flow, n?.id ?? "");
  const exits = n ? portsOf(n) : [];
  const query = search.trim().toLowerCase();
  const filtered = nodes.filter((x) =>
    [stepTitle(x), x.id, STEP[x.type].label, info(x, flow)].join(" ").toLowerCase().includes(query),
  );
  const go = (id: string, show = true) => {
    if (!by.has(id)) return;
    if (n && n.id !== id) remember((v) => [...v.slice(-19), n.id]);
    onSelect(id);
    if (show) setMode("Path");
    filter("");
  };
  const prev = history.filter((x) => by.has(x) && x !== n?.id).at(-1);
  const fit = () => {
    const positions = [...layout(flow).values()];
    const box = scroller.current;
    if (!box) return;
    scale(
      Math.max(
        0.12,
        Math.min(
          1,
          (box.clientWidth - 10) / (Math.max(400, ...positions.map((p) => p.x + BOX.w)) + 40),
          (box.clientHeight - 10) / (Math.max(200, ...positions.map((p) => p.y + BOX.h)) + 40),
        ),
      ),
    );
  };
  useEffect(() => {
    if (mode === "Diagram") requestAnimationFrame(fit);
    else scroller.current?.scrollTo(0, 0);
  }, [mode]);
  useEffect(() => {
    if (mode === "Path") scroller.current?.scrollTo(0, 0);
  }, [selected]);
  const unlinked = nodes.filter((x) => !seen.has(x.id));
  return (
    <section className="iv-explorer">
      <div className="iv-bar">
        <div className="iv-switch">
          {(
            [
              ["Path", Compass],
              ["Steps", ListTree],
              ["Diagram", GitFork],
            ] as const
          ).map(([name, I]) => (
            <button
              key={name}
              aria-pressed={mode === name}
              onClick={() => {
                setMode(name);
                filter("");
              }}
            >
              <I size={14} />
              {name}
              {name === "Steps" ? " · " + nodes.length : ""}
            </button>
          ))}
        </div>
        <label className="iv-find">
          <Search size={15} />
          <input
            type="search"
            value={search}
            onChange={(e) => {
              filter(e.target.value);
              setMode("Steps");
            }}
            placeholder="Find a step or queue"
            aria-label="Find a step or queue"
          />
        </label>
      </div>
      {path?.length ? (
        <div className="iv-trace">
          <b>Test path</b>
          {path.map((id, i) => (
            <button key={i} onClick={() => go(id)}>
              {by.has(id) ? stepTitle(by.get(id)!) : id} <ChevronRight size={13} />
            </button>
          ))}
        </div>
      ) : null}
      <div className="iv-stage scroll-thin" ref={scroller}>
        {mode === "Diagram" ? (
          <>
            <div className="iv-zoom">
              <button aria-label="Zoom out" onClick={() => scale((z) => Math.max(0.12, z - 0.1))}>
                <ZoomOut size={16} />
              </button>
              <button onClick={() => scale(1)}>{Math.round(zoom * 100)}%</button>
              <button aria-label="Zoom in" onClick={() => scale((z) => Math.min(2, z + 0.1))}>
                <ZoomIn size={16} />
              </button>
              <button onClick={fit}>
                <Maximize2 size={14} />
                Fit
              </button>
              <button onClick={() => setMode("Path")}>Inspect step</button>
            </div>
            <div style={{ zoom }}>
              <FlowDiagram
                flow={flow}
                selected={n?.id ?? null}
                onSelect={(id) => go(id, false)}
                issues={issues}
                path={path}
              />
            </div>
          </>
        ) : mode === "Steps" ? (
          <div className="iv-index">
            <div className="iv-legend">
              <b>{filtered.length} steps</b>
              <span>{unlinked.length} unreachable</span>
            </div>
            {filtered.map((x) => (
              <button className="iv-row" key={x.id} onClick={() => go(x.id)} data-picked={x.id === n?.id}>
                <Icon node={x} />
                <div>
                  <b>{stepTitle(x)}</b>
                  <small>{info(x, flow)}</small>
                </div>
                <code>{x.id}</code>
                {x.id === flow.start && <span className="iv-live">Start</span>}
                {!seen.has(x.id) && <span className="iv-alert">Unlinked</span>}
                {issues.get(x.id)?.length ? <AlertTriangle size={15} /> : null}
                <ChevronRight size={16} />
              </button>
            ))}
            {!filtered.length && <p>No steps found. Try a name, ID or destination.</p>}
          </div>
        ) : n ? (
          <div className="iv-path">
            <div className="iv-legend">
              <button onClick={() => go(flow.start)}>
                <Compass size={14} />
                Start of call
              </button>
              {prev && (
                <button
                  onClick={() => {
                    remember((v) => v.slice(0, v.lastIndexOf(prev)));
                    onSelect(prev);
                  }}
                >
                  <Undo2 size={14} />
                  Back
                </button>
              )}
              <button onClick={onTest}>
                Test this flow
                <ArrowUpRight size={15} />
              </button>
            </div>
            {trail.length > 0 && (
              <>
                <div className="iv-trail">
                  {trail.map((x) => (
                    <div key={x.node.id}>
                      <button onClick={() => go(x.node.id)}>
                        <Icon node={x.node} />
                        {stepTitle(x.node)}
                      </button>
                      <span>
                        {x.label}
                        <ArrowRight size={13} />
                      </span>
                    </div>
                  ))}
                </div>
                <div className="iv-line">
                  <ArrowDown size={15} />
                </div>
              </>
            )}
            {!seen.has(n.id) && <div className="iv-alert">No path from the start reaches this step.</div>}
            <article className="iv-current">
              <header>
                <Icon node={n} />
                <div>
                  <small>
                    {STEP[n.type].label} · {n.id}
                  </small>
                  <h2>{stepTitle(n)}</h2>
                </div>
                <button onClick={focusEdit}>
                  Edit step <ChevronRight size={14} />
                </button>
              </header>
              <p dir="auto">{info(n, flow)}</p>
              {n.type === "collect_dtmf" && (
                <div className="iv-facts">
                  <span>{n.timeout_ms / 1000}s to respond</span>
                  <span>
                    {n.max_attempts} {n.max_attempts === 1 ? "attempt" : "attempts"}
                  </span>
                  {n.direct_dial && <span>Direct dial</span>}
                </div>
              )}
              {n.type === "route" && (
                <div className="iv-facts">
                  <span>{n.timeout_s}s timeout</span>
                </div>
              )}
            </article>
            {exits.length ? (
              <>
                <div className="iv-line">
                  <ArrowDown size={15} />
                </div>
                <div className="iv-routing">
                  <div className="iv-leg-head">
                    <strong>{n.type === "collect_dtmf" ? "Caller choices" : "Next steps"}</strong>
                    <small>Follow a route to inspect it</small>
                  </div>
                  {exits.map((p) => {
                    const dest = by.get(p.target);
                    const key = p.key.startsWith("option:");
                    return (
                      <button
                        className="iv-exit"
                        key={p.key}
                        onClick={() => (dest ? go(dest.id) : focusEdit())}
                      >
                        <span
                          className={
                            "iv-event " + (key ? "iv-key" : p.key.includes("failure") ? "iv-fail" : "")
                          }
                        >
                          {key ? (
                            <>
                              <small>Press</small>
                              <strong>{p.key.slice(7)}</strong>
                            </>
                          ) : (
                            p.label
                          )}
                        </span>
                        <span className="iv-connector">
                          <ArrowRight size={15} />
                        </span>
                        {dest ? (
                          <>
                            <Icon node={dest} />
                            <div>
                              <b>{stepTitle(dest)}</b>
                              <small dir="auto">{info(dest, flow)}</small>
                            </div>
                          </>
                        ) : (
                          <div className="iv-alert">Choose next step</div>
                        )}
                        <ChevronRight size={16} />
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="iv-end">
                <Check size={16} />
                End of this path
              </div>
            )}
            {!!unlinked.length && (
              <button className="iv-orphan" onClick={() => setMode("Steps")}>
                <AlertTriangle size={14} />
                {unlinked.length} unreachable {unlinked.length === 1 ? "step" : "steps"} · Review
              </button>
            )}
          </div>
        ) : (
          <div className="iv-index">Choose Add step to start building your IVR.</div>
        )}
      </div>
    </section>
  );
}
