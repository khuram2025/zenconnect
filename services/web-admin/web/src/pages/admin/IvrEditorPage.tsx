import {MediaLibrary} from "@/components/ivr/RecordingsPanel";
import { FlowExplorer, firstDecision } from "./FlowExplorer";
import "./ivr-studio.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowLeft, Check, CircleAlert, ExternalLink, History, Loader2, MoreHorizontal, Phone, PhoneCall, Play, Plus, Rocket, Save, Settings2, SlidersHorizontal, Undo2, X,
} from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { relative } from "@/lib/format";
import { ivr, STATE_LOOK, queueTargets, useRoutingContext, type IvrFlowRecord, type PromptMeta, type ScheduleRecord, type SimResult } from "@/lib/ivr";
import {
  blankFlow, EN_VOICES, issuesByNode, LANGS, langLabel, newNode, retarget, STEP, withPort,
  type FlowDef, type FlowNode, type FlowVersionMeta, type Issue, type NodeType, type TestRunResult, type ValidationResult,
} from "@/lib/ivr-flow";
import { FlowDiagram, STEP_ICON } from "@/components/ivr/FlowDiagram";
import { StepInspector } from "@/components/ivr/StepInspector";
import { NumbersDialog } from "@/pages/admin/IvrPage";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, Skeleton } from "@/components/ui/misc";

const NODE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
type Panel = "step" | "settings" | "test" | "versions";

export function IvrEditorPage() {
  const tid = useTenantId();
  const { flowId = "new" } = useParams();
  const loc = useLocation();
  const state = loc.state as { flow?: FlowDef; notes?: string[] } | null;
  const isNew = flowId === "new";
  const record = useQuery({ queryKey: ["ivr", tid, "flow", flowId], enabled: !isNew, queryFn: () => ivr<IvrFlowRecord>(tid, `flows/${flowId}`) });
  const version = useQuery({
    queryKey: ["ivr", tid, "flow", flowId, "v", record.data?.latest_version],
    enabled: !isNew && !!record.data?.latest_version,
    queryFn: () => ivr<{ definition: FlowDef }>(tid, `flows/${flowId}/versions/${record.data!.latest_version}`),
    staleTime: Infinity,
  });
  return (
    <ServiceGate service="ivr-studio">
      {isNew ? (
        <Editor key="new" tid={tid} initial={state?.flow ?? blankFlow("New IVR")} record={null} notes={state?.notes} />
      ) : record.isError||version.isError ? (
        <div className="p-6"><Card><EmptyState icon={<CircleAlert />} title="This IVR can't be opened" description={errorText(record.error??version.error)} action={<Link to={tenantPath(tid, `ivr`)}><Button variant="secondary">All IVRs</Button></Link>} /></Card></div>
      ) : !record.data || (record.data.latest_version && !version.data) ? (
        <div className="p-6"><Skeleton className="h-[70vh]" /></div>
      ) : (
        <Editor key={flowId} tid={tid} initial={version.data?.definition ?? blankFlow(record.data.name)} record={record.data} />
      )}
    </ServiceGate>
  );
}

function Editor({ tid, initial, record: initialRecord, notes }: { tid: string; initial: FlowDef; record: IvrFlowRecord | null; notes?: string[] }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin") || roles.has("developer");
  const canPublish = roles.has("tenant_admin") || roles.has("platform_admin");
  const ctx = useRoutingContext(tid);
  const prompts = useQuery({ queryKey: ["ivr", tid, "prompts"], queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts") });
  const schedules = useQuery({ queryKey: ["ivr", tid, "schedules"], queryFn: () => ivr<{ items: ScheduleRecord[] }>(tid, "schedules") });

  const [flow, setFlowRaw] = useState<FlowDef>(initial);
  const [record, setRecord] = useState<IvrFlowRecord | null>(initialRecord);
  const [savedJson, setSavedJson] = useState<string | null>(initialRecord ? JSON.stringify(initial) : null);
  const [past, setPast] = useState<FlowDef[]>([]);
  const [selected, setSelected] = useState<string | null>(firstDecision(initial));
  const [panel, setPanel] = useState<Panel>("step");
  const [path, setPath] = useState<string[] | undefined>();
  const [numbersOpen, setNumbersOpen] = useState(false);
  const [confirmPublish,askPublish]=useState<number|null>(null);
  const [removeStep,askRemove]=useState(false);
  const side=useRef<HTMLDivElement>(null);
  const internal=useQuery({queryKey:["ivr",tid,"numbers"],queryFn:()=>ivr<{items:{flow_id:string;number:string;enabled:boolean}[]}>(tid,"numbers")});
  const [leaving, setLeaving] = useState(false);
  const [showNotes, setShowNotes] = useState(!!notes?.length);

  const setFlow = useCallback((next: FlowDef | ((f: FlowDef) => FlowDef)) => {
    setFlowRaw((cur) => {
      const n = typeof next === "function" ? next(cur) : next;
      if (n !== cur) setPast((p) => [...p.slice(-49), cur]);
      return n;
    });
    setPath(undefined);setTestRun(null);
  }, []);
  const undo = useCallback(() => {setPath(undefined);setTestRun(null);
    setPast((p) => {
      if (!p.length) return p;
      setFlowRaw(p[p.length - 1]!);
      return p.slice(0, -1);
    });
  }, []);
  const dirty = savedJson === null || JSON.stringify(flow) !== savedJson;
  const node = flow.nodes.find((n) => n.id === selected) ?? null;

  // Live checks, a moment after each change.
  const vctx = useMemo(() => ({ queues: queueTargets(ctx.queues), extensions: ctx.extensions.map((x) => x.number) }), [ctx.queues, ctx.extensions]);
  const [debounced, setDebounced] = useState(flow);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(flow), 450);
    return () => clearTimeout(t);
  }, [flow]);
  const validation = useQuery({
    queryKey: ["ivr", tid, "validate", JSON.stringify(debounced), ctx.ready, vctx],
    enabled: ctx.ready,
    queryFn: () => ivr<ValidationResult>(tid, "validate", { method: "POST", body: { flow: debounced, context: { ...(vctx.queues.length ? { queues: vctx.queues } : {}), ...(vctx.extensions.length ? { extensions: vctx.extensions } : {}) } } }),
    placeholderData: (p) => p,
    retry: false,
  });
  const checking=flow!==debounced||validation.isFetching||!ctx.ready||validation.isPlaceholderData;
  const issues = validation.data?.issues ?? [];
  const byNode = useMemo(() => issuesByNode(flow, issues), [flow, issues]);
  const errors = issues.filter((i) => i.severity === "error");

  // ---- step operations ----
  const updateNode = (n: FlowNode) => setFlow((f) => ({ ...f, nodes: f.nodes.map((x) => (x.id === n.id ? n : x)) }));
  const addStep = (type: NodeType) => {
    const n = newNode(type, flow.nodes, flow.default_language);
    setFlow((f) => ({ ...f, nodes: [...f.nodes, n] }));
    setSelected(n.id);
    setPanel("step");
  };
  const createFrom = (type: NodeType, port: string) => {
    if (!node) return;
    const n = newNode(type, flow.nodes, flow.default_language);
    setFlow((f) => ({ ...f, nodes: [...f.nodes.map((x) => (x.id === node.id ? withPort(x, port, n.id) : x)), n] }));
    setSelected(n.id);
  };
  const deleteStep = () => {
    if (!node) return;
    setFlow((f) => {
      const nodes = retarget(f.nodes.filter((x) => x.id !== node.id), node.id, "");
      return { ...f, nodes, start: f.start === node.id ? nodes[0]?.id ?? "" : f.start };
    });
    setSelected(null);
  };
  const renameStep = (to: string): string | null => {
    if (!node) return null;
    if (!NODE_ID_RE.test(to)) return "Start with a letter; letters, digits, _ and - only.";
    if (flow.nodes.some((n) => n.id === to)) return "Another step has that id.";
    const from = node.id;
    setFlow((f) => ({ ...f, start: f.start === from ? to : f.start, nodes: retarget(f.nodes.map((n) => (n.id === from ? { ...n, id: to } : n)), from, to) }));
    setSelected(to);
    return null;
  };

  // ---- save / publish ----
  const save = useMutation({
    mutationFn: async (): Promise<{ id: string; version: number }> => {
      if (!record) {
        const r = await ivr<IvrFlowRecord & { version: { version: number } | null }>(tid, "flows", { method: "POST", body: { name: flow.name.trim() || "New IVR", description: flow.description ?? null, definition: flow } });
        setRecord(r);
        return { id: r.id, version: r.version?.version ?? 1 };
      }
      const remote=await ivr<IvrFlowRecord>(tid,"flows/"+record.id);
      if(remote.latest_version!==record.latest_version||remote.published_version!==record.published_version)throw new Error("A newer version exists. Reload the flow before saving.");
      if (record.name !== flow.name.trim() && flow.name.trim()) setRecord(await ivr<IvrFlowRecord>(tid, `flows/${record.id}`, { method: "PATCH", body: { name: flow.name.trim() } }));
      if (!dirty) return { id: record.id, version: record.latest_version };
      const v = await ivr<{ version: number }>(tid, `flows/${record.id}/versions`, { method: "POST", body: { definition: flow } });
      setRecord((r) => (r ? { ...r, latest_version: v.version } : r));
      return { id: record.id, version: v.version };
    },
    onSuccess: (r) => {
      setSavedJson(JSON.stringify(flow));
      qc.invalidateQueries({queryKey:["ivr",tid,"flow",r.id],exact:true});
      qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });
      qc.invalidateQueries({ queryKey: ["ivr", tid, "versions", r.id] });
      if (!record) navigate(tenantPath(tid, `ivr/${r.id}`), { replace: true, state: null });
    },
  });
  const [testRun, setTestRun] = useState<TestRunResult | null>(null);
  const publish = useMutation({
    mutationFn: async (v?: number) => {
      if(record){
        const latest=await ivr<IvrFlowRecord>(tid,"flows/"+record.id);
        if(latest.latest_version!==record.latest_version||latest.published_version!==record.published_version)throw new Error("Versions changed. Reopen the latest flow before publishing.");
      }
      const s = v ? { id: record!.id, version: v } : await save.mutateAsync();
      return ivr<{ published_version: number }>(tid, `flows/${s.id}/publish`, { method: "POST", body: { version: s.version, context: vctx } });
    },
    onSuccess: (r) => {
      askPublish(null);qc.invalidateQueries({queryKey:["ivr",tid,"flow",record?.id],exact:true});
      toast.success(`Version ${r.published_version} is live. New calls get it now; calls in progress finish on the old one.`);
      setRecord((x) => (x ? { ...x, published_version: r.published_version } : x));
      qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });
      qc.invalidateQueries({ queryKey: ["ivr", tid, "versions"] });
    },
    onError: (e) => {
      askPublish(null);
      if (e instanceof ApiError && e.code === "flow_tests_failed") {
        setTestRun((e.problem?.test_run as TestRunResult) ?? null);
        setPanel("test");
        toast.error("Some test calls fail, so it wasn't published. See Test.");
      } else toast.error(errorText(e));
    },
  });
  const saveNow = () => !save.isPending&&!publish.isPending&&save.mutate(undefined, { onSuccess: () => toast.success(record?.published_version ? "Saved. Callers hear the live version until you publish." : "Saved as a draft."), onError: (e) => toast.error(errorText(e)) });

  // ⌘S saves, ⌘Z undoes (outside text fields).
  const keys = useRef({ saveNow, undo, canEdit });
  keys.current = { saveNow, undo, canEdit };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
      if (e.key.toLowerCase() === "s" && keys.current.canEdit) { e.preventDefault(); keys.current.saveNow(); }
      else if (e.key.toLowerCase() === "z" && !e.shiftKey && !typing) { e.preventDefault(); keys.current.undo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const back = () => (dirty && flow.nodes.length ? setLeaving(true) : navigate(tenantPath(tid, `ivr`)));
  const local=internal.data?.items.filter(n=>n.flow_id===record?.id)??[];
  const numbers = record ? ctx.dids.filter((d) => d.target_type === "ivr" && d.target_value === record.id) : [];
  const isLive = !!record?.published_version && !dirty && record.published_version === record.latest_version;

  return (
    <div className="iv-editor flex h-full min-h-0 flex-col">
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-card px-4 py-2.5">
        <Button variant="ghost" size="iconSm" onClick={back} aria-label="All IVRs"><ArrowLeft className="h-4 w-4" /></Button>
        <Input value={flow.name} onChange={(e) => setFlow((f) => ({ ...f, name: e.target.value }))} className="h-8 w-64 border-transparent bg-transparent text-[15px] font-semibold shadow-none hover:border-input" aria-label="IVR name" maxLength={120} />
        {record?.published_version ? <Badge tone="success">Live · v{record.published_version}</Badge> : <Badge>Draft</Badge>}
        {dirty ? <Badge tone="warning">Unsaved changes</Badge> : record && record.published_version !== record.latest_version ? <Badge tone="warning">v{record.latest_version} not published</Badge> : null}
        <button onClick={() => setPanel("test")} className="ml-1 inline-flex items-center gap-1 text-[12.5px]">
          {checking ? <><Loader2 className="h-3.5 w-3.5 animate-spin text-muted-fg" />Checking</> : validation.isError||!validation.data ? "Check unavailable" : errors.length ? <><CircleAlert className="h-3.5 w-3.5 text-danger" /><span className="text-danger">{errors.length} to fix</span></> : <><Check className="h-3.5 w-3.5 text-success" /><span className="text-muted-fg">{issues.length?issues.length+" warnings":"Validated"}</span></>}
        </button>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={undo} disabled={!past.length} title="Undo (Ctrl+Z)"><Undo2 className="h-4 w-4" />Undo</Button>
        {canEdit && (
          <Menu>
            <MenuTrigger asChild><Button variant="secondary" size="sm"><Plus className="h-4 w-4" />Add step</Button></MenuTrigger>
            <MenuContent>
              <MenuLabel>New step</MenuLabel>
              {(["play", "collect_dtmf", "condition", "route", "transfer", "http_tool", "ai_agent", "hangup"] as NodeType[]).map((t) => {
                const I = STEP_ICON[t];
                return <MenuItem key={t} icon={<I />} onSelect={() => addStep(t)}>{STEP[t].label}<span className="ml-2 text-[11.5px] text-muted-fg">{STEP[t].hint}</span></MenuItem>;
              })}
            </MenuContent>
          </Menu>
        )}
        <MediaLibrary tid={tid} flow={flow}/>
        {record && <Button variant="secondary" size="sm" onClick={() => setNumbersOpen(true)}><Phone className="h-4 w-4" />Numbers · {numbers.length+local.length}</Button>}
        {canEdit && <Button variant="secondary" size="sm" onClick={saveNow} loading={save.isPending && !publish.isPending} disabled={(!dirty && !!record)||publish.isPending||save.isPending}><Save className="h-4 w-4" />Save draft</Button>}
        {canPublish && <Button size="sm" onClick={() => askPublish(0)} loading={publish.isPending} disabled={checking||!validation.data?.ok||validation.isError||errors.length>0||isLive||save.isPending}><Rocket className="h-4 w-4" />Publish</Button>}
        <Menu>
          <MenuTrigger className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label="More"><MoreHorizontal className="h-4 w-4" /></MenuTrigger>
          <MenuContent>
            <MenuItem icon={<ExternalLink />} onSelect={() => download(flow)}>Download as JSON</MenuItem>
            {record && <MenuItem icon={<ExternalLink />} onSelect={() => window.open(`/api/v1/svc-ui/ivr-studio/index.html?tenant=${encodeURIComponent(tid)}&flow=${record.id}`, "_blank", "noopener")}>Open in classic canvas</MenuItem>}
          </MenuContent>
        </Menu>
      </div>

      {flow.meta?.receptionist !== undefined && (
        <div className="flex items-center gap-2 border-b border-border bg-info/5 px-4 py-2 text-[12.5px] text-info">
          This is a digital receptionist. Changes made here are replaced if you change it by chat later.
          {record && <Link to={tenantPath(tid, `receptionist?flow=${record.id}`)} className="font-medium underline">Change it by chat</Link>}
        </div>
      )}
      {showNotes && notes?.length ? (
        <div className="flex items-start gap-2 border-b border-border bg-primary/5 px-4 py-2 text-[12.5px]">
          <ul className="flex-1 list-disc space-y-0.5 pl-4">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
          <button onClick={() => setShowNotes(false)} aria-label="Hide notes" className="rounded p-0.5 hover:bg-muted"><X className="h-3.5 w-3.5" /></button>
        </div>
      ) : null}

      {initialRecord&&record&&initialRecord.latest_version>record.latest_version&&<div className="iv-alert">A newer draft is available. <button className="underline" onClick={()=>window.location.reload()}>Reload the flow</button></div>}
      <div className="iv-work">
       <FlowExplorer flow={flow} selected={selected} onSelect={id=>{setSelected(id);setPanel("step");side.current?.scrollTo(0,0)}} issues={byNode} path={path} onTest={()=>{setPanel("test");side.current?.scrollIntoView({block:"nearest"})}} focusEdit={()=>{setPanel("step");side.current?.scrollIntoView({block:"nearest"});side.current?.querySelector("input")?.focus()}}/>
        <aside className="iv-inspect flex min-h-0 flex-col border-l border-border bg-card">
          <div className="flex gap-1 border-b border-border px-3 pt-2" role="tablist">
            {([["step", "Step", SlidersHorizontal], ["settings", "Flow settings", Settings2], ["test", "Test", PhoneCall], ["versions", "Versions", History]] as const).map(([id, label, I]) => (
              <button key={id} role="tab" aria-selected={panel === id} disabled={id === "versions" && !record} onClick={() => setPanel(id)}
                className={cn("-mb-px inline-flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-[12.5px] font-medium disabled:opacity-40", panel === id ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg")}>
                <I className="h-3.5 w-3.5" />{label}
              </button>
            ))}
          </div>
          <div ref={side} className="min-h-0 flex-1 overflow-y-auto p-4 scroll-thin">
            {panel === "step" && (node ? (
              <fieldset disabled={!canEdit} className="contents">
                <StepInspector
                  flow={flow}
                  node={node}
                  ctx={{ queues: ctx.queues, extensions: ctx.extensions, prompts: prompts.data?.items ?? [] }}
                  issues={byNode.get(node.id) ?? []}
                  onChange={updateNode}
                  onRename={renameStep}
                  onDelete={()=>askRemove(true)}
                  onSetStart={() => setFlow((f) => ({ ...f, start: node.id }))}
                  onCreate={createFrom}
                />
              </fieldset>
            ) : (
              <div className="space-y-4 text-[13px] text-muted-fg">
                <p>Click a step on the diagram to change it, or add one with <b>Add step</b>. Every exit of a step picks where the caller goes next, and can create the next step for you.</p>
                <ProblemList issues={issues} flow={flow} onPick={(id) => { setSelected(id); setPanel("step"); }} />
              </div>
            ))}
            {panel === "settings" && <FlowSettings tid={tid} flow={flow} setFlow={setFlow} schedules={schedules.data?.items ?? []} issues={byNode.get("__flow") ?? []} />}
            {panel === "test" && <TestPanel tid={tid} flow={flow} issues={issues} testRun={testRun} setTestRun={setTestRun} onPath={setPath} onPick={(id) => { setSelected(id); setPanel("step"); }} />}
            {panel === "versions" && record && <VersionsPanel tid={tid} record={record} canPublish={canPublish} dirty={dirty} onLoad={(f) => { setFlow(f); toast.message("Loaded into the editor. Save to make it the newest version, or publish it from this list."); }} onPublish={(v) => askPublish(v)} />}
          </div>
        </aside>
      </div>

      <Dialog open={removeStep} onOpenChange={askRemove} title="Remove this step?" description="Incoming routes will need a new destination. You can undo before leaving the editor." footer={<><Button variant="secondary" onClick={()=>askRemove(false)}>Cancel</Button><Button variant="danger" onClick={()=>{askRemove(false);deleteStep()}}>Remove step</Button></>}/>
      <Dialog open={confirmPublish!==null} onOpenChange={v=>{if(!v&&!publish.isPending)askPublish(null)}} title={"Publish "+flow.name+"?"} description={"New calls will use version "+(confirmPublish||((record?.latest_version??0)+(dirty?1:0)))+". Calls already in progress keep their current version."}
        footer={<><Button variant="secondary" disabled={publish.isPending} onClick={()=>askPublish(null)}>Cancel</Button><Button loading={publish.isPending} onClick={()=>publish.mutate(confirmPublish||undefined)}>Confirm publish</Button></>}>
        <p className="text-sm">Assigned internal numbers · {local.map(n=>n.number+(n.enabled?"":" (off)")).join(", ")||"None"}</p>
        <p className="mt-2 text-sm">External numbers · {numbers.map(n=>n.e164+(n.enabled?"":" (off)")).join(", ")||"None"}</p>
        <p className="mt-3 text-sm text-muted-fg">Review the destinations first. Publishing runs the saved test cases for the selected version.</p>
      </Dialog>
      {numbersOpen && record && <NumbersDialog tid={tid} flow={record} dids={ctx.dids} onClose={() => setNumbersOpen(false)} />}
      <Dialog
        open={leaving}
        onOpenChange={setLeaving}
        title="Leave without saving?"
        description="Your changes since the last save will be lost."
        footer={<><Button variant="secondary" onClick={() => setLeaving(false)}>Stay</Button><Button variant="danger" onClick={() => navigate(tenantPath(tid, `ivr`))}>Discard changes</Button></>}
      />
    </div>
  );
}

function download(flow: FlowDef) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(flow, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${flow.name.replace(/[^\w-]+/g, "_") || "ivr"}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ProblemList({ issues, flow, onPick }: { issues: Issue[]; flow: FlowDef; onPick: (id: string) => void }) {
  if (!issues.length) return <p className="flex items-center gap-1.5 text-success"><Check className="h-4 w-4" />No problems found.</p>;
  return (
    <div className="space-y-1.5">
      <div className="text-[12.5px] font-medium text-fg">To check</div>
      {issues.map((i, k) => {
        const m = i.path.match(/^nodes\[(\d+)\]/);
        const id = m ? flow.nodes[Number(m[1])]?.id : undefined;
        return (
          <button key={k} disabled={!id} onClick={() => id && onPick(id)} className={cn("block w-full rounded-lg px-3 py-2 text-left text-[12.5px]", i.severity === "error" ? "bg-danger/5 text-danger" : "bg-warning/10 text-warning", id && "hover:ring-1 hover:ring-current")}>
            {id && <span className="font-mono">{id}: </span>}{i.message}
          </button>
        );
      })}
    </div>
  );
}

// ---- flow settings ----

function FlowSettings({ tid, flow, setFlow, schedules, issues }: { tid: string; flow: FlowDef; setFlow: (f: (x: FlowDef) => FlowDef) => void; schedules: ScheduleRecord[]; issues: Issue[] }) {
  const set = (patch: Partial<FlowDef>) => setFlow((f) => ({ ...f, ...patch }));
  const entries = Object.entries(flow.schedules ?? {});
  const [newName, setNewName] = useState("");
  const toggleLang = (l: string) => {
    const has = flow.languages.includes(l);
    if (has && flow.languages.length === 1) return;
    const languages = has ? flow.languages.filter((x) => x !== l) : [...flow.languages, l];
    set({ languages, default_language: languages.includes(flow.default_language) ? flow.default_language : languages[0]! });
  };
  return (
    <div className="space-y-5">
      {issues.map((i, k) => <p key={k} className={cn("rounded-lg px-3 py-2 text-[12.5px]", i.severity === "error" ? "bg-danger/5 text-danger" : "bg-warning/10 text-warning")}>{i.message}</p>)}
      <Field label="Description" htmlFor="f-desc"><Textarea id="f-desc" value={flow.description ?? ""} rows={2} onChange={(e) => set({ description: e.target.value || undefined })} /></Field>

      <Field label="Languages" hint="Every message gets a text or a recording per language. Spoken text is English only for now; other languages need recordings.">
        <div className="flex flex-wrap gap-1.5">
          {LANGS.map((l) => (
            <button key={l.value} type="button" aria-pressed={flow.languages.includes(l.value)} onClick={() => toggleLang(l.value)}
              className={cn("rounded-full border px-3 py-1 text-[12.5px]", flow.languages.includes(l.value) ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
              {l.label}
            </button>
          ))}
        </div>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Main language"><Select value={flow.default_language} onValueChange={(v) => set({ default_language: v })} options={flow.languages.map((l) => ({ value: l, label: langLabel(l) }))} /></Field>
        <Field label="English voice"><Select value={flow.voice?.en ?? "default"} onValueChange={(v) => set({ voice: v !== "default" ? { ...(flow.voice ?? {}), en: v } : Object.fromEntries(Object.entries(flow.voice ?? {}).filter(([k]) => k !== "en")) })} options={EN_VOICES.map((v) => ({ value: v.value || "default", label: v.label }))} /></Field>
      </div>

      <div className="space-y-2">
        <div className="text-[13px] font-medium">Business hours used by this IVR</div>
        <p className="text-[12px] text-muted-fg">Check steps refer to these by name. Shared hours are kept on the Business hours page, with holidays and the close-now switch.</p>
        {entries.map(([name, s]) => {
          const shared = s.ref ? schedules.find((x) => x.id === s.ref) : undefined;
          return (
            <div key={name} className="space-y-2 rounded-lg border border-border p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[12.5px]">{name}</span>
                {shared && <Badge tone={STATE_LOOK[shared.current.state].tone}>{STATE_LOOK[shared.current.state].label} now</Badge>}
                <Button size="iconSm" variant="ghost" aria-label={`Remove ${name}`} onClick={() => setFlow((f) => { const c = { ...(f.schedules ?? {}) }; delete c[name]; return { ...f, schedules: Object.keys(c).length ? c : undefined }; })}><X className="h-4 w-4" /></Button>
              </div>
              <Select
                value={s.ref ?? "own"}
                onValueChange={(v) => {
                  const r = schedules.find((x) => x.id === v);
                  setFlow((f) => ({ ...f, schedules: { ...f.schedules, [name]: r ? { ref: r.id, ref_name: r.name, timezone: r.timezone, weekly: r.weekly, holidays: r.holidays } : { timezone: s.timezone ?? "UTC", weekly: s.weekly ?? [], holidays: s.holidays } } }));
                }}
                options={[...schedules.map((r) => ({ value: r.id, label: `Shared: ${r.name} (${r.timezone})` })), { value: "own", label: `Kept in this IVR${!s.ref ? ` (${s.timezone ?? "UTC"}, ${(s.weekly ?? []).length} windows)` : ""}` }]}
              />
              {!s.ref && <p className="text-[12px] text-muted-fg">Tip: pick a shared schedule so holidays and the close-now switch apply here too.</p>}
            </div>
          );
        })}
        <div className="flex gap-2">
          <Input value={newName} onChange={(e) => setNewName(e.target.value.replace(/[^a-zA-Z0-9_]/g, "_"))} placeholder={entries.length ? "e.g. support_hours" : "business_hours"} className="font-mono" aria-label="New schedule name" />
          <Button variant="subtle" disabled={!schedules.length} onClick={() => {
            const name = newName || (entries.length ? "" : "business_hours");
            const r = schedules[0];
            if (!name || !r || flow.schedules?.[name]) return;
            setFlow((f) => ({ ...f, schedules: { ...(f.schedules ?? {}), [name]: { ref: r.id, ref_name: r.name, timezone: r.timezone, weekly: r.weekly, holidays: r.holidays } } }));
            setNewName("");
          }}>Add</Button>
        </div>
        {!schedules.length && <p className="text-[12px] text-muted-fg">Create shared hours on the <Link className="underline" to={tenantPath(tid, `hours`)}>Business hours</Link> page first.</p>}
      </div>

      <div className="space-y-2">
        <div className="text-[13px] font-medium">Emergency numbers</div>
        <p className="text-[12px] text-muted-fg">Callers who dial one of these at any point skip the IVR and go straight to the destination.</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Numbers" htmlFor="e-n" hint="Comma separated"><Input id="e-n" value={flow.emergency.numbers.join(", ")} onChange={(e) => set({ emergency: { ...flow.emergency, numbers: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) } })} className="font-mono" /></Field>
          <Field label="Goes to" htmlFor="e-d"><Input id="e-d" value={flow.emergency.destination} onChange={(e) => set({ emergency: { ...flow.emergency, destination: e.target.value } })} className="font-mono" /></Field>
        </div>
      </div>
    </div>
  );
}

// ---- test ----

function TestPanel({ tid, flow, issues, testRun, setTestRun, onPath, onPick }: {
  tid: string; flow: FlowDef; issues: Issue[]; testRun: TestRunResult | null; setTestRun: (t: TestRunResult | null) => void; onPath: (p?: string[]) => void; onPick: (id: string) => void;
}) {
  const [keys, setKeys] = useState("");
  const [caller, setCaller] = useState("+971501234567");
  const names = Object.keys(flow.schedules ?? {});
  const [states, setStates] = useState<Record<string, string>>({});
  const errors = issues.filter((i) => i.severity === "error");
  const tests = useMutation({
    mutationFn: () => ivr<TestRunResult>(tid, "test", { method: "POST", body: { flow } }),
    onSuccess: setTestRun,
    onError: (e) => toast.error(errorText(e)),
  });
  const sim = useMutation({
    mutationFn: () => {
      const events: Array<Record<string, unknown>> = keys.trim() ? keys.trim().split(/\s+/).map((k) => k==="-"?{no_input:true}:{dtmf:k}) : [];
      events.push({ no_input: true }, { no_input: true }, { no_input: true }, { route_result: "answered" });
      const forced = Object.fromEntries(Object.entries(states).filter(([, v]) => v !== "now"));
      return ivr<SimResult & { visited_nodes?: string[] }>(tid, "simulate", { method: "POST", body: { flow, scenario: { caller_number: caller || undefined, events, ...(Object.keys(forced).length ? { schedules: forced } : {}) } } });
    },
    onSuccess: (r) => onPath(r.visited_nodes),
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <div className="space-y-5">
      <ProblemList issues={issues} flow={flow} onPick={onPick} />

      <div className="space-y-2.5 rounded-lg border border-border p-3">
        <div className="flex items-center gap-1.5 text-[13px] font-medium"><PhoneCall className="h-4 w-4" />Try a call</div>
        <Field label="Keys the caller presses" htmlFor="t-keys" hint="Separate menus with spaces. Use a dash for silence. For example, - 1 waits, then presses 1.">
          <Input id="t-keys" value={keys} onChange={(e) => setKeys(e.target.value.replace(/[^0-9*#\s-]/g, ""))} className="font-mono" />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Caller number" htmlFor="t-caller"><Input id="t-caller" value={caller} onChange={(e) => setCaller(e.target.value)} className="font-mono" /></Field>
          {names.map((n) => (
            <Field key={n} label={n}>
              <Select value={states[n] ?? "now"} onValueChange={(v) => setStates((s) => ({ ...s, [n]: v }))} options={[{ value: "now", label: "As right now" }, { value: "open", label: "Open" }, { value: "closed", label: "Closed" }, { value: "holiday", label: "Holiday" }]} />
            </Field>
          ))}
        </div>
        <Button size="sm" onClick={() => sim.mutate()} loading={sim.isPending} disabled={errors.length > 0}><Play className="h-4 w-4" />Call</Button>
        {sim.data && (
          <div className="space-y-1.5 border-t border-border pt-2.5 text-[12.5px]">
            {sim.data.steps.filter((s) => s.say || (s.input && /^[0-9*#]+$/.test(s.input)) || s.note).map((s, i) => (
              <div key={i}>
                {s.say && <p><span className="text-muted-fg">Caller hears:</span> “{s.say}”</p>}
                {s.input && /^[0-9*#]+$/.test(s.input) && <p><span className="text-muted-fg">Presses:</span> <span className="font-mono">{s.input}</span></p>}
                {s.note && <p className="text-muted-fg">{s.note}</p>}
              </div>
            ))}
            <p className="font-medium">{sim.data.error ? `Stopped: ${sim.data.error}` : sim.data.target ? `Ends at ${sim.data.target} (${sim.data.outcome}).` : `Ends: ${sim.data.outcome}.`} <span className="font-normal text-muted-fg">The path is highlighted on the diagram.</span></p>
          </div>
        )}
      </div>

      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-medium">Saved test calls</span>
          <Button size="sm" variant="secondary" onClick={() => tests.mutate()} loading={tests.isPending} disabled={errors.length > 0}>Run all</Button>
        </div>
        <p className="text-[12px] text-muted-fg">Publishing runs these too, and stops if one fails.</p>
        {testRun && (
          <>
            <p className="text-[12.5px]">{testRun.passed} of {testRun.results.length} pass · {Math.round(testRun.coverage.percent)}% of paths covered</p>
            <ul className="space-y-1 text-[12.5px]">
              {testRun.results.map((r) => (
                <li key={r.name}>
                  <button className="flex w-full items-start gap-2 rounded px-1 py-0.5 text-left hover:bg-subtle" onClick={() => onPath(r.result.visited_nodes)}>
                    {r.ok ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /> : <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />}
                    <span>{r.name}{r.result.target && <span className="text-muted-fg"> → {r.result.target}</span>}{!r.ok && r.failures.map((f, i) => <span key={i} className="block text-danger">{f}</span>)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {testRun === null && !(flow.tests ?? []).length && <p className="text-[12px] text-muted-fg">This IVR has no saved test calls. Drafts made from a description or template come with some.</p>}
      </div>
    </div>
  );
}

// ---- versions ----

function VersionsPanel({ tid, record, canPublish, dirty, onLoad, onPublish }: { tid: string; record: IvrFlowRecord; canPublish: boolean; dirty: boolean; onLoad: (f: FlowDef) => void; onPublish: (v: number) => void }) {
  const list = useQuery({ queryKey: ["ivr", tid, "versions", record.id], queryFn: () => ivr<{ items: FlowVersionMeta[] }>(tid, `flows/${record.id}/versions`) });
  const load = useMutation({
    mutationFn: (v: number) => ivr<{ definition: FlowDef }>(tid, `flows/${record.id}/versions/${v}`),
    onSuccess: (r) => onLoad(r.definition),
    onError: (e) => toast.error(errorText(e)),
  });
  if (list.isLoading) return <Skeleton className="h-40" />;
  return (
    <div className="space-y-2">
      <p className="text-[12.5px] text-muted-fg">Every save is kept. Publishing an older version rolls back; calls in progress finish on the version they started with.</p>
      {(list.data?.items ?? []).slice().sort((a, b) => b.version - a.version).map((v) => {
        const live = record.published_version === v.version;
        return (
          <div key={v.version} className={cn("rounded-lg border p-2.5", live ? "border-success/40 bg-success/5" : "border-border")}>
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium">Version {v.version}</span>
              {live && <Badge tone="success">Live</Badge>}
              {!v.validation_ok && <Badge tone="danger">{v.errors} problem{v.errors === 1 ? "" : "s"}</Badge>}
              <span className="ml-auto text-[11.5px] text-muted-fg">{relative(v.created_at)}</span>
            </div>
            <p className="mt-0.5 text-[12px] text-muted-fg">{v.change_summary || "First version"}</p>
            <div className="mt-2 flex gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => load.mutate(v.version)} disabled={load.isPending}>Open in editor</Button>
              {canPublish && !live && v.validation_ok && <Button size="sm" variant="secondary" onClick={() => onPublish(v.version)} title={dirty ? "Publishes the saved version, not your unsaved changes" : undefined}>{record.published_version && v.version < record.published_version ? "Roll back to this" : "Publish this"}</Button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

