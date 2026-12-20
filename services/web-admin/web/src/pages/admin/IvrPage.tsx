import {MediaLibrary} from "@/components/ivr/RecordingsPanel";
import "./ivr-studio.css";
import { ArrowRight, ArrowUpRight, CheckCircle2, FilePenLine, Hash, Headphones, PhoneIncoming, SlidersHorizontal, ChevronDown } from "lucide-react";
import { portsOf, stepTitle } from "@/lib/ivr-flow";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bot, Copy, ExternalLink, FileText, LayoutTemplate, MoreHorizontal, Pencil, Phone, Plus, Search, Sparkles, Trash2, Workflow } from "lucide-react";
import { errorText, patch } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { OFF_BY, useAiFeature } from "@/lib/ai-features";
import { ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { relative } from "@/lib/format";
import { ivr, isReceptionist, useRoutingContext, type Did, type IvrFlowRecord } from "@/lib/ivr";
import { blankFlow, TEMPLATES, type FlowDef } from "@/lib/ivr-flow";
import type { Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";

/**
 * All IVRs of the tenant: digital receptionists (built by chat) and step-by-step flows.
 * Each row shows whether it is live, which numbers ring it and when it last changed;
 * a flow opens in the step editor, a receptionist in its chat.
 */
type InternalNumber = { number: string; flow_id: string; enabled: boolean; override_active: boolean };
function useIvrNumbers(tid: string) {
  return useQuery({
    queryKey: ["ivr", tid, "numbers"],
    queryFn: () => ivr<{ items: InternalNumber[] }>(tid, "numbers"),
    retry: false,
  });
}

export function IvrPage() {
  const tid = useTenantId();
  const internal = useIvrNumbers(tid);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin") || roles.has("developer");
  const canPublish = roles.has("tenant_admin") || roles.has("platform_admin");
  const flows = useQuery({ queryKey: ["ivr", tid, "flows"], queryFn: () => ivr<Page<IvrFlowRecord>>(tid, "flows?limit=200") });
  const ctx = useRoutingContext(tid);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<IvrFlowRecord | null>(null);
  const [deleting, setDeleting] = useState<IvrFlowRecord | null>(null);
  const [assigning, setAssigning] = useState<IvrFlowRecord | null>(null);

  const numbersOf = (id: string) => [
    ...(internal.data?.items ?? []).filter((n) => n.flow_id === id).map((n) => ({
      id: "ext-" + n.number, number: n.number, enabled: n.enabled, label: n.override_active ? "Internal · override" : "Internal",
    })),
    ...ctx.dids.filter((d) => d.target_type === "ivr" && d.target_value === id).map((d) => ({
      id: d.id, number: d.e164, enabled: d.enabled, label: "External",
    })),
  ];
  const [filter,setFilter]=useState("All flows");
  const items = useMemo(() => {
    const all=(flows.data?.items??[]).filter(f=>filter==="All flows"||(filter==="Live"&&f.published_version)||(filter==="Drafts"&&(!f.published_version||f.latest_version>f.published_version))||(filter==="No active number"&&!numbersOf(f.id).some(n=>n.enabled)));
    const t = q.trim().toLowerCase();
    return t ? all.filter((f) => (f.name+" "+(f.description??"")).toLowerCase().includes(t) || numbersOf(f.id).some((d) => d.number.includes(t))) : all;
  }, [flows.data,filter, q, ctx.dids, internal.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (f: IvrFlowRecord) => (isReceptionist(f) ? navigate(tenantPath(tid, `receptionist?flow=${f.id}`)) : navigate(tenantPath(tid, `ivr/${f.id}`)));
  const refresh = () => qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });

  const duplicate = useMutation({
    mutationFn: async (f: IvrFlowRecord) => {
      if (!f.latest_version) throw new Error("This IVR has nothing saved yet.");
      const v = await ivr<{ definition: FlowDef }>(tid, `flows/${f.id}/versions/${f.latest_version}`);
      const name = `Copy of ${f.name}`.slice(0, 120);
      return ivr<IvrFlowRecord>(tid, "flows", { method: "POST", body: { name, description: f.description, definition: { ...v.definition, name } } });
    },
    onSuccess: (r) => { toast.success(`Created ${r.name}. It is a draft until you publish it.`); refresh(); },
    onError: (e) => toast.error(e instanceof Error && !("status" in e) ? e.message : errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (f: IvrFlowRecord) => ivr(tid, `flows/${f.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("IVR deleted"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  const live = (flows.data?.items ?? []).filter((f) => f.published_version).length;
  const withNumbers = (flows.data?.items ?? []).filter((f) => f.published_version && numbersOf(f.id).some((n) => n.enabled)).length;

  const all=flows.data?.items??[];
  const numbers=all.flatMap(f=>numbersOf(f.id));
  const stats=[
    [Workflow,"Total flows",all.length,"All flows"],
    [CheckCircle2,"Published",live,"Live"],
    [FilePenLine,"Pending drafts",all.filter(f=>!f.published_version||f.latest_version>f.published_version).length,"Drafts"],
    [PhoneIncoming,"Active numbers",internal.isError?"—":numbers.filter(d=>d.enabled).length,""]
  ] as const;
  return (
    <div className="iv-library">
      <header className="iv-title">
       <div><div className="iv-kicker"><Workflow size={15}/> Call routing</div><h1>IVR call flows</h1><p>Manage the menus callers hear and where each choice takes them.</p></div>
       {canEdit&&<div className="iv-buttons"><MediaLibrary tid={tid}/><Button variant="secondary" onClick={()=>navigate(tenantPath(tid,"receptionist"))}><Sparkles size={16}/>Digital receptionist</Button><Button onClick={()=>setCreating(true)}><Plus size={16}/>New IVR</Button></div>}
      </header>
      <ServiceGate service="ivr-studio">
       {flows.isLoading?<Skeleton className="h-64"/>:flows.isError?<Card><EmptyState icon={<Workflow/>} title="Flows unavailable" description={errorText(flows.error)} action={<Button onClick={()=>flows.refetch()}>Retry</Button>}/></Card>:<>
       <section className="iv-metrics">{stats.map(([Icon,name,count,mode],i)=><button key={name} disabled={!mode} onClick={()=>setFilter(mode)}><span className={"iv-glyph iv-c"+i}><Icon size={19}/></span><span>{name}<strong>{count}</strong></span></button>)}</section>
       {internal.isError&&<p role="alert">Internal numbers are unavailable. Check their assignments before editing.</p>}
       {flows.data?.next_cursor&&<p>Showing the first 200 flows.</p>}
       <div className="iv-tools">
       <div className="iv-switch">{["All flows","Live","Drafts","No active number"].map(k=><button key={k} aria-pressed={filter===k} onClick={()=>setFilter(k)}>{k}</button>)}</div>
       <div className="relative"><Search size={15} className="absolute left-3 top-3 text-muted-fg"/><Input value={q} onChange={e=>setQ(e.target.value)} placeholder="Find a flow or number" aria-label="Search IVRs" className="pl-9"/></div>
       </div>
       {!items.length&&<Card><EmptyState icon={<Workflow/>} title={all.length?"No matching flows":"Create your first IVR"} description={all.length?"Try a different name or number.":"Start with a template or build your own menu."} action={all.length?<Button variant="secondary" onClick={()=>{setQ("");setFilter("All flows")}}>Clear filters</Button>:canEdit?<Button onClick={()=>setCreating(true)}>New IVR</Button>:undefined}/></Card>}
       {items.map(f=>{
         const nums=numbersOf(f.id), rec=isReceptionist(f);
         const local=nums.filter(n=>n.label.startsWith("Internal")),external=nums.filter(n=>n.label==="External");
         return <article className="iv-flow" key={f.id}>
           <header><span className={"iv-glyph "+(rec?"iv-c2":"iv-c0")}>{rec?<Bot/>:<Workflow/>}</span>
            <div className="min-w-0 flex-1"><div className="iv-buttons"><button className="iv-name" onClick={()=>open(f)}>{f.name}</button>
            {f.published_version?<span className="iv-live">Live · v{f.published_version}</span>:<Badge>Draft</Badge>}
            {!!f.published_version&&f.latest_version>f.published_version&&<Badge tone="warning">Draft v{f.latest_version}</Badge>}</div>
            <p>{rec?"Digital receptionist":f.description||"Custom call flow"}</p></div>
            <div className="iv-buttons">{canPublish&&<Button size="sm" variant="secondary" onClick={()=>setAssigning(f)}><Phone size={14}/>Numbers</Button>}<Button size="sm" onClick={()=>open(f)}>{rec?"Edit menu":"Open flow"}<ArrowRight size={14}/></Button>
            <Menu>
                          <MenuTrigger className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label={`More for ${f.name}`}><MoreHorizontal className="h-4 w-4" /></MenuTrigger>
                          <MenuContent>
                            <MenuItem icon={rec ? <Sparkles /> : <Pencil />} onSelect={() => open(f)}>{rec ? "Change by chat" : "Edit steps"}</MenuItem>
                            {rec && <MenuItem icon={<Pencil />} onSelect={() => navigate(tenantPath(tid, `ivr/${f.id}`))}>Edit steps directly</MenuItem>}
                            {canPublish && <MenuItem icon={<Phone />} onSelect={() => setAssigning(f)}>Numbers…</MenuItem>}
                            {canEdit && <MenuItem icon={<FileText />} onSelect={() => setRenaming(f)}>Rename</MenuItem>}
                            {canEdit && <MenuItem icon={<Copy />} onSelect={() => duplicate.mutate(f)}>Duplicate</MenuItem>}
                            <MenuItem icon={<ExternalLink />} onSelect={() => window.open(`/api/v1/svc-ui/ivr-studio/index.html?tenant=${encodeURIComponent(tid)}&flow=${f.id}`, "_blank", "noopener")}>Open in classic canvas</MenuItem>
                            {canPublish && (
                              <>
                                <MenuSeparator />
                                <MenuItem danger icon={<Trash2 />} onSelect={() => (nums.length ? toast.error(`${nums.map((d) => d.number).join(", ")} still assigned to this IVR. Point ${nums.length === 1 ? "it" : "them"} elsewhere first.`) : setDeleting(f))}>Delete</MenuItem>
                              </>
                            )}
                          </MenuContent>
                        </Menu>
            </div>
           </header>
           <FlowPreview tid={tid} flow={f} open={()=>open(f)}/>
           <footer>
           {([["Internal",local],["External",external]] as const).map(([title,arr])=><div key={title} className="iv-num">
             <span>{title}</span>{!arr.length?<small>None</small>:<NumberChips values={arr} query={q}/>}
           </div>)}
           <small className="iv-time" title={f.updated_at}>Updated {relative(f.updated_at)}</small>
           </footer>
         </article>
       })}
       </>}
      </ServiceGate>
      {creating && <NewIvrDialog tid={tid} onClose={() => setCreating(false)} />}
      {renaming && <RenameDialog tid={tid} flow={renaming} onClose={() => setRenaming(null)} />}
      {assigning && <NumbersDialog tid={tid} flow={assigning} dids={ctx.dids} onClose={() => setAssigning(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""}?`}
        description="The IVR and all its versions are removed. This can't be undone."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}

// ---- new IVR ----

function NewIvrDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const ctx = useRoutingContext(tid);
  const [mode, setMode] = useState<"pick" | "describe">("pick");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  // ADR 0024: when the AI builder is switched off (or the AI gateway is down) only the blank start is offered.
  const builder = useAiFeature(tid, "ivr_author");
  const aiOff = builder.state === "off" || builder.state === "unavailable";
  const generate = useMutation({
    mutationFn: (prompt: string) =>
      ivr<{ flow: FlowDef; notes: string[] }>(tid, "generate", {
        method: "POST",
        body: { prompt, context: { queues: ctx.queues.map((q) => q.name), extensions: ctx.extensions.map((x) => x.number), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } },
      }),
    onSuccess: (r) => {
      const taken = new Set((qc.getQueryData<Page<IvrFlowRecord>>(["ivr", tid, "flows"])?.items ?? []).map((f) => f.name));
      const base = name.trim() || r.flow.name;
      let unique = base;
      for (let i = 2; taken.has(unique); i++) unique = `${base} ${i}`;
      const flow = { ...r.flow, name: unique };
      navigate(tenantPath(tid, `ivr/new`), { state: { flow, notes: r.notes } });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const card = "flex w-full items-start gap-3 rounded-xl border border-border p-3.5 text-left transition-colors hover:border-primary/40 hover:bg-primary/5 disabled:opacity-60";
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title="New IVR" description="Pick how to start. Everything can be changed afterwards, and nothing reaches callers until you publish.">
      {mode === "pick" ? (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3">
            <button className={card} disabled={aiOff} onClick={() => navigate(tenantPath(tid, `receptionist?new=1`))}>
              <Bot className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Receptionist by chat</span><span className="text-[12.5px] text-muted-fg">Answer a few questions; easiest for a main number.</span></span>
            </button>
            <button className={card} disabled={aiOff} onClick={() => setMode("describe")}>
              <Sparkles className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Describe it</span><span className="text-[12.5px] text-muted-fg">Write what callers should get; we draft the steps.</span></span>
            </button>
            <button className={card} onClick={() => navigate(tenantPath(tid, `ivr/new`), { state: { flow: blankFlow(name.trim() || "New IVR") } })}>
              <Workflow className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Blank</span><span className="text-[12.5px] text-muted-fg">Start from a greeting and build step by step.</span></span>
            </button>
          </div>
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><LayoutTemplate className="h-4 w-4" />Templates</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {TEMPLATES.map((t) => (
                <button key={t.id} className={card} disabled={aiOff || generate.isPending} onClick={() => { setName(t.title); generate.mutate(t.prompt); }}>
                  <span>
                    <span className="block text-[13.5px] font-medium">{t.title}</span>
                    <span className="text-[12.5px] text-muted-fg">{t.text}</span>
                  </span>
                </button>
              ))}
            </div>
            {generate.isPending && <p className="mt-2 text-[12.5px] text-muted-fg">Drafting the steps…</p>}
            {aiOff && (
              <p className="mt-2 text-[12.5px] text-muted-fg">
                {builder.state === "off"
                  ? `The AI builder is turned off${builder.feature?.off_by ? ` (${OFF_BY[builder.feature.off_by].toLowerCase()})` : ""}. Start from Blank and build the steps yourself.`
                  : "The AI builder is not available right now. Start from Blank and build the steps yourself."}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <Field label="Name" htmlFor="n-name"><Input id="n-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Support line" autoFocus /></Field>
          <Field label="What should callers get?" htmlFor="n-text" hint="Mention the menu options, opening hours, languages and where calls go. You can change every step afterwards.">
            <Textarea id="n-text" value={text} onChange={(e) => setText(e.target.value)} rows={5} placeholder="Greet callers in English and Arabic. Press 1 for sales, press 2 for support. Open Sunday to Thursday 9 to 6; after hours take a voicemail for 1000." />
          </Field>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setMode("pick")}>Back</Button>
            <Button onClick={() => generate.mutate(text)} loading={generate.isPending} disabled={text.trim().length < 10}><Sparkles className="h-4 w-4" />Draft it</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function RenameDialog({ tid, flow, onClose }: { tid: string; flow: IvrFlowRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(flow.name);
  const save = useMutation({
    mutationFn: () => ivr<IvrFlowRecord>(tid, `flows/${flow.id}`, { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => { toast.success("Renamed"); qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Rename IVR" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim() || name.trim() === flow.name}>Save</Button></>}>
      <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus aria-label="Name" onKeyDown={(e) => e.key === "Enter" && name.trim() && save.mutate()} />
    </Dialog>
  );
}

/** Point phone numbers at an IVR (only once it is live, so callers never reach an empty flow). */
export function NumbersDialog({ tid, flow, dids, onClose }: { tid: string; flow: Pick<IvrFlowRecord, "id" | "name" | "published_version">; dids: Did[]; onClose: () => void }) {
  const qc = useQueryClient();
  const internal = useIvrNumbers(tid);
  const extensions = internal.data?.items.filter((n) => n.flow_id === flow.id) ?? [];
  const ours = dids.filter((d) => d.target_type === "ivr" && d.target_value === flow.id);
  const others = dids.filter((d) => !(d.target_type === "ivr" && d.target_value === flow.id));
  const [pick, setPick] = useState("");
  const assign = useMutation({
    mutationFn: (d: Did) => patch<Did>(`/tenants/${tid}/dids/${d.id}`, { target_type: "ivr", target_value: flow.id }),
    onSuccess: (d) => { toast.success(`${d.e164} now rings ${flow.name}`); setPick(""); qc.invalidateQueries({ queryKey: ["dids", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const ringsNow = (d: Did) => (d.target_type === "ivr" ? "another IVR" : `${d.target_type} ${d.target_value}`);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Numbers for ${flow.name}`} description="Internal extensions and external phone numbers assigned to this IVR." footer={<Button variant="secondary" onClick={onClose}>Done</Button>}>
      <div className="space-y-4">
        <section>
          <h3 className="mb-2 text-[13px] font-medium">Internal extensions</h3>
          {internal.isError ? <p>Internal numbers unavailable.</p> : internal.isLoading ? <Skeleton className="h-8" /> :
            extensions.length ? extensions.map((n) => <div key={n.number} className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <span className="font-mono">{n.number}</span>
              <span className="text-[12px] text-muted-fg">{!n.enabled ? "Disabled" : n.override_active ? "Schedule override" : "Enabled"}</span>
            </div>) : <p className="text-[13px] text-muted-fg">No internal extension assigned.</p>}
        </section>
        <h3 className="text-[13px] font-medium">External numbers</h3>
        {ours.length ? (
          <ul className="space-y-1.5">{ours.map((d) => <li key={d.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2"><span className="font-mono text-[13px]">{d.e164}</span><span className="text-[12px] text-muted-fg">{d.enabled ? d.description ?? "" : "Disabled"}</span></li>)}</ul>
        ) : (
          <p className="text-[13px] text-muted-fg">No external number assigned.</p>
        )}
        {!flow.published_version ? (
          <p className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">Publish it first, so callers never reach an empty IVR.</p>
        ) : others.length ? (
          <div className="flex gap-2">
            <Select value={pick} onValueChange={setPick} placeholder="Add a number" options={others.map((d) => ({ value: d.id, label: `${d.e164} · now rings ${ringsNow(d)}` }))} />
            <Button onClick={() => { const d = others.find((x) => x.id === pick); if (d) assign.mutate(d); }} disabled={!pick} loading={assign.isPending}>Ring this IVR</Button>
          </div>
        ) : (
          <p className="text-[12.5px] text-muted-fg">Manage external numbers in Voice & chat.</p>
        )}
      </div>
    </Dialog>
  );
}

function NumberChips({values,query}:{values:{id:string;number:string;label:string;enabled:boolean}[];query:string}){
 const [all,expand]=useState(false);
 const v=query.trim()?values.slice().sort((a,b)=>Number(b.number.includes(query.trim()))-Number(a.number.includes(query.trim()))):values;
 return <div>{(all?v:v.slice(0,3)).map(n=><span className="iv-chip" key={n.id} title={n.label} data-off={!n.enabled}>{n.number}{!n.enabled?" · off":n.label.includes("override")?" · override":""}</span>)}{v.length>3&&<button aria-expanded={all} onClick={()=>expand(!all)}>{all?"Show less":"+"+(v.length-3)+" more"}</button>}</div>
}
function FlowPreview({tid,flow,open}:{tid:string;flow:IvrFlowRecord;open:()=>void}){
 const v=flow.published_version??flow.latest_version;
 const {data,isError}=useQuery({queryKey:["ivr",tid,"flow",flow.id,"v",v],enabled:!!v,queryFn:()=>ivr<{definition:FlowDef}>(tid,"flows/"+flow.id+"/versions/"+v),staleTime:Infinity,retry:false});
 const nodes=data?.definition.nodes??[];
 const first=nodes.find(n=>n.id===data?.definition.start);
 const menus=nodes.filter(n=>n.type==="collect_dtmf").length;
 const routes=nodes.filter(n=>n.type==="route"||n.type==="transfer").length;
 const hours=nodes.some(n=>n.type==="condition"&&n.branches.some(b=>"schedule" in b.when));
 if(!first)return <div className="iv-strip">{isError?"Preview unavailable":v?"Loading flow…":"Empty draft"}</div>;
 return <button className="iv-strip" onClick={open} aria-label={"Inspect "+flow.name}><span><PhoneIncoming size={15}/>{stepTitle(first)}</span>
 {hours&&<><ArrowRight size={14}/><span><SlidersHorizontal size={15}/>Hours check</span></>}
 <ArrowRight size={14}/><span><Hash size={15}/>{menus} keypad {menus===1?"step":"steps"}</span>
 <ArrowRight size={14}/><span><Headphones size={15}/>{routes} transfer {routes===1?"step":"steps"}</span>
 <small>{nodes.length} steps · {data?.definition.languages.map(l=>l.toUpperCase()).join(" / ")}</small></button>
}
