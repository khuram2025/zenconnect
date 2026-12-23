import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Archive, BookOpen, Bot, FileClock, PhoneCall, Plus, Radio, RotateCcw, Rocket, Save } from "lucide-react";
import { useAiAgentsLive } from "@/lib/aiAgents";
import {
  statusOf, useAgentVersions, useRegistryActions, useRegistryAgent, useRegistryAgents,
  type AgentDefinition, type RegistryAgent, topicsFromText,
} from "@/lib/aiAgentRegistry";
import { ApiError, errorText, isMissing } from "@/lib/api";
import { relative } from "@/lib/format";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { svc } from "@/lib/svc";
import { PageHeader } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { DataTable, KpiTile, StatusPill, type Column } from "@/components/ds";
import { TestCallDialog } from "@/components/TestCallDialog";
import { AgentBuilder } from "@/components/ai/AgentBuilder";
import { EvalPanel } from "@/components/ai/EvalPanel";

const LANG: Record<string, string> = { ar: "Arabic", en: "English" };
const language = (code: string) => LANG[code.split("-")[0]!.toLowerCase()] ?? code;

/** One row of the table: a registry agent, or an agent from the voice agent's config file (read-only here). */
interface Row {
  id: string;
  name: string;
  languages: string[];
  live: number;
  registry: RegistryAgent | null;
  builtin_enabled?:boolean; profile?:string; outcomes?:string[];
}

interface QueueOption { name: string; display_name: string; number: string | null }

function useQueues(tid: string) {
  return useQuery({
    queryKey: ["acd", tid, "queues"],
    queryFn: () => svc<{ items: QueueOption[] }>("acd", `tenants/${tid}/queues?limit=200`),
    retry: false,
    staleTime: 60_000,
  });
}

function queueOptions(queues: QueueOption[] | undefined, current?: string) {
  const opts = (queues ?? []).map((q) => ({ value: q.name, label: `${q.display_name || q.name}${q.number ? ` (${q.number})` : ""}` }));
  if (current && !opts.some((o) => o.value === current)) opts.unshift({ value: current, label: `${current} (not found)` });
  return opts;
}

/**
 * AI agents (build plan P2-03 on the P2-01 registry): every AI agent with its status, published version,
 * handover queue and live calls. Company admins create agents, edit the draft, publish, roll back to
 * an earlier version and archive; supervisors see the same screen read-only.
 */
export function AiAgentsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const navigate = useNavigate();
  const live = useAiAgentsLive(tid);
  const reg = useRegistryAgents(tid);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [testing, setTesting] = useState<{ aid: string; name: string } | null>(null);
  const {availability,builtin}=useRegistryActions(tid);
  const [info,setInfo]=useState<Row|null>(null);
  const noRegistry = reg.isError && isMissing(reg.error);

  const rows = useMemo<Row[]>(() => {
    const liveById = new Map((live.data?.agents ?? []).map((a) => [a.id, a]));
    const out: Row[] = (reg.data?.items ?? []).map((r) => ({
      id: r.agent_id, name: r.name, languages: r.languages ?? [], live: liveById.get(r.agent_id)?.live ?? 0, registry: r,
    }));
    const known = new Set(out.map((r) => r.id));
    for (const a of live.data?.agents ?? []) if (!known.has(a.id)) out.push({ ...a, registry: null });
    return out;
  }, [live.data, reg.data]);

  const items = reg.data?.items ?? [];
  const published = items.filter((a) => a.status === "published").length;
  const drafts = items.filter((a) => a.status === "draft" || (a.status === "published" && a.draft_version !== null)).length;

  const columns: Array<Column<Row>> = [
    {
      key: "name", header: "AI agent", sort: (a) => a.name,
      cell: (a) => (
        <span className="flex items-center gap-2 font-medium">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ai/10 text-ai" aria-hidden><Bot className="h-4 w-4" /></span>
          {a.registry ? (
            <button type="button" className="rounded text-left hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              onClick={(e) => { e.stopPropagation(); setOpen(a.id); }}>
              <span className="sr-only">Open </span>{a.name}
              <span className="block text-[12px] font-normal text-muted-fg">{a.id}</span>
            </button>
          ) : (
            <span>{a.name}<span className="block text-[12px] font-normal text-muted-fg">Built in, from the configuration file</span></span>
          )}
        </span>
      ),
    },
    {
      key: "status", header: "Status", sort: (a) => a.registry?.status ?? "config",
      cell: (a) => {
        if (!a.registry) return <StatusPill tone={a.builtin_enabled===false?"neutral":"info"}>{a.builtin_enabled===false?"Disabled":a.builtin_enabled?"Enabled":"Built in"}</StatusPill>;
        const s = statusOf(a.registry);
        return (
          <span className="flex flex-wrap items-center gap-1.5">
            <StatusPill tone={s.tone} dot>{s.label}</StatusPill>
            {s.changes && <StatusPill tone="warning">Unpublished changes</StatusPill>}
          </span>
        );
      },
    },
    { key: "languages", header: "Languages", cell: (a) => a.languages.map(language).join(", ") || "Not set", priority: 2 },
    { key: "queue", header: "Hands over to", cell: (a) => a.registry?.handoff_queue ?? <span className="text-muted-fg">Not set</span>, priority: 3 },
    { key: "tools", header: "Tools", align: "right", cell: (a) => a.registry?.tools ?? "", priority: 3 },
    { key: "updated", header: "Changed", cell: (a) => (a.registry ? relative(a.registry.updated_at) : ""), sort: (a) => a.registry?.updated_at ?? "", priority: 2 },
    {
      key: "live", header: "Live now", align: "right", sort: (a) => a.live,
      cell: (a) => (a.live > 0 ? <StatusPill tone="ai" pulse>{a.live} live</StatusPill> : <span className="text-muted-fg">Idle</span>),
    },
  ];
  if (canEdit) columns.push({
    key:"availability", header:"New calls", align:"right", cell:a=>{
      const item=a.registry;
      if (!item && typeof a.builtin_enabled==="boolean") {
        const enabled=!a.builtin_enabled;
        return <Button size="sm" variant={enabled?"secondary":"outlineDanger"} disabled={builtin.isPending}
          aria-label={(enabled?"Enable ":"Disable ")+a.name}
          onClick={e=>{e.stopPropagation(); if(window.confirm((enabled?"Enable ":"Disable ")+a.name+" for new calls in this company? Other companies are unaffected."))builtin.mutate({aid:a.id,enabled})}}>
          {enabled?"Enable":"Disable"}</Button>;
      }
      if (!item) return <span className="text-muted-fg">Built in</span>;
      const version=item.paused_version??item.published_version;
      if (!version) return <Button variant="secondary" size="sm" onClick={e=>{e.stopPropagation();setOpen(a.id)}}>Review</Button>;
      const enabled=!!item.paused_version;
      return <Button variant={enabled?"secondary":"outlineDanger"} size="sm" disabled={availability.isPending}
        aria-label={(enabled?"Enable ":"Disable ")+a.name} onClick={e=>{
          e.stopPropagation();
          const message=enabled?"Enable "+a.name+" for new calls using version "+version+"? Unpublished changes stay in draft."
            :"Disable "+a.name+" for new calls? Check any IVR or queue that routes to this agent. You can restore version "+version+" later.";
          if(window.confirm(message)) availability.mutate({aid:a.id,version,enabled});
        }}>{enabled?"Enable":"Disable"}</Button>;
    }
  });

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
      <PageHeader
        title="AI agents"
        description="AI agents answering calls for your contact center: what each one runs now, its changes waiting to go live, and the calls it is on."
        actions={<>
          <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "ai-agents/knowledge"))}><BookOpen className="h-4 w-4" />Knowledge base</Button>
          {canEdit && !noRegistry && <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New AI agent</Button>}
        </>}
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiTile label="Live AI calls" value={live.data?.live ?? null} icon={<Radio />} loading={live.isLoading}
          hint={live.data?.source === "unavailable" ? "The voice agent is not answering" : live.data?.source === "demo" ? "Demo company" : undefined} />
        <KpiTile label="Enabled for calls" value={reg.data ? published+rows.filter(r=>!r.registry&&r.builtin_enabled).length : null} icon={<Bot />} loading={reg.isLoading}
          hint={noRegistry ? "Agent versions are not installed on this system" : undefined} />
        <KpiTile label="Drafts and changes" value={reg.data ? drafts : null} icon={<FileClock />} loading={reg.isLoading} />
        <KpiTile label="Built in" value={live.data ? rows.filter((r) => !r.registry).length : null} icon={<Bot />} loading={live.isLoading}
          hint="From the voice agent's configuration file" />
      </div>
      <div className="mt-5">
        <DataTable
          caption="AI agents, their status and live calls"
          columns={columns}
          rows={rows}
          rowKey={(a) => a.id}
          initialSort={{ key: "live", dir: "desc" }}
          onRowClick={(a) => a.registry ? setOpen(a.id) : setInfo(a)}
          empty={reg.isError && !noRegistry ? "AI agents could not be loaded. Try again in a moment."
            : reg.isLoading || live.isLoading ? "Loading AI agents" : canEdit ? "No AI agents yet. Create one to start." : "No AI agents yet"}
        />
      </div>
      {info && <Dialog title={info.name} open onOpenChange={v=>{if(!v)setInfo(null)}}>
        <div className="space-y-4 text-sm">
          <p>This built-in agent uses a shared configuration. Its availability is managed separately for each company.</p>
          <p>Profile · {info.profile??"Default"}</p>
          <p>Languages · {info.languages.map(language).join(", ")}</p>
          <p>Outcomes · {info.outcomes?.join(", ")||"None configured"}</p>
        </div>
      </Dialog>}
      {open && <AgentDialog tid={tid} aid={open} canEdit={canEdit} onClose={() => setOpen(null)} onTest={(aid, name) => { setOpen(null); setTesting({ aid, name }); }} />}
      {testing && <TestCallDialog tid={tid} aid={testing.aid} name={testing.name} onClose={() => setTesting(null)} />}
      {creating && <AgentBuilder tid={tid} onClose={() => setCreating(false)} onOpen={(aid) => { setCreating(false); setOpen(aid); }}
        onTest={(aid, name) => { setCreating(false); setTesting({ aid, name }); }} />}
    </div>
  );
}

function AgentDialog({ tid, aid, canEdit, onClose, onTest }: { tid: string; aid: string; canEdit: boolean; onClose: () => void; onTest: (aid: string, name: string) => void }) {
  const detail = useRegistryAgent(tid, aid);
  const versions = useAgentVersions(tid, aid);
  const queues = useQueues(tid);
  const { saveDraft, publish, archive } = useRegistryActions(tid);
  const a = detail.data;
  const source = a?.draft ?? a?.published ?? a?.paused ?? null;
  const [def, setDef] = useState<AgentDefinition | null>(null);
  const [json, setJson] = useState<string | null>(null);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  // The "always a person" topics box keeps its own text while typing; blank lines go when it is read.
  const [topicsText, setTopicsText] = useState<string | null>(null);
  const withTopics = (d: AgentDefinition): AgentDefinition => {
    if (topicsText === null) return d;
    const { topics: _old, ...handoff } = d.handoff ?? {};
    const topics = topicsFromText(topicsText);
    return { ...d, handoff: topics.length ? { ...handoff, topics } : handoff };
  };

  // Start editing from the draft, or from the published version when there is no draft.
  useEffect(() => { if (source) { setDef(source.definition); setTopicsText(null); } }, [source?.version, a?.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  const s = a ? statusOf(a) : null;
  const dirty = !!def && !!source && JSON.stringify(withTopics(def)) !== JSON.stringify(source.definition);
  const actionError = [saveDraft.error, publish.error].find((e) => e instanceof ApiError) as ApiError | undefined;
  const queueError = actionError?.fieldError("handoff.queue");

  const set = (patch: Partial<AgentDefinition>) => setDef((d) => (d ? { ...d, ...patch } : d));
  const current = (): AgentDefinition | null => {
    if (json === null) return def && withTopics(def);
    try { const v = JSON.parse(json) as AgentDefinition; setJsonError(null); return v; } catch (e) { setJsonError(`Not valid JSON: ${(e as Error).message}`); return null; }
  };
  const save = () => { const d = current(); if (d) saveDraft.mutate({ aid, definition: d }, { onSuccess: () => { setJson(null); setTopicsText(null); setDef(d); } }); };
  const canPublishDraft = !!a && a.draft_version !== null && !dirty && json === null;

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide
      title={a?.name ?? "AI agent"}
      description={a ? <span className="flex flex-wrap items-center gap-1.5"><span>{aid}</span>{s && <StatusPill tone={s.tone} dot>{s.label}</StatusPill>}{s?.changes && <StatusPill tone="warning">Unpublished changes</StatusPill>}</span> : aid}
      footer={canEdit && a ? <>
        {a.status !== "archived" && (confirmArchive
          ? <Button variant="outlineDanger" loading={archive.isPending} onClick={() => archive.mutate({ aid }, { onSuccess: onClose })}>Archive: stop taking calls</Button>
          : <Button variant="ghost" onClick={() => setConfirmArchive(true)}><Archive className="h-4 w-4" />Archive</Button>)}
        <span className="flex-1" />
        <Button variant="secondary" onClick={save} loading={saveDraft.isPending} disabled={!dirty && json === null}><Save className="h-4 w-4" />Save draft</Button>
        <Button onClick={() => publish.mutate({ aid })} loading={publish.isPending} disabled={!canPublishDraft}
          title={dirty ? "Save the draft first" : a.draft_version === null ? "No draft to publish" : undefined}>
          <Rocket className="h-4 w-4" />Publish draft
        </Button>
      </> : undefined}>
      {detail.isLoading && <p className="text-[13px] text-muted-fg">Loading</p>}
      {detail.isError && <p role="alert" className="text-[13px] text-danger">{errorText(detail.error)}</p>}
      {a && def && (
        <div className="space-y-5">
          {actionError && <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300">{actionError.title}{actionError.detail ? `: ${actionError.detail}` : ""}</p>}
          <section aria-labelledby="ag-def" className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 id="ag-def" className="text-[14px] font-semibold">
                {a.draft ? `Draft, version ${a.draft.version}` : a.paused ? `Version ${a.paused.version} (disabled)` : `Version ${a.published?.version} (live)`}
              </h3>
              <span className="flex-1" />
              {a.status !== "archived" && (
                <Button size="sm" variant="secondary" disabled={dirty || json !== null} title={dirty || json !== null ? "Save the draft first" : undefined}
                  onClick={() => onTest(aid, a.name)}>
                  <PhoneCall className="h-3.5 w-3.5" />Test call
                </Button>
              )}
              {canEdit && (
                <Button size="sm" variant="ghost" onClick={() => { if (json === null) { setJson(JSON.stringify(withTopics(def), null, 2)); setTopicsText(null); } else { const d = current(); if (d) { setDef(d); setJson(null); } } }}>
                  {json === null ? "Edit as JSON" : "Back to the form"}
                </Button>
              )}
            </div>
            {json !== null ? (
              <Field label="Definition (JSON)" htmlFor="ag-json" error={jsonError ?? undefined} hint="Every setting the voice agent reads: tools, outcomes, voices, timeouts. Checked when you save.">
                <Textarea id="ag-json" value={json} onChange={(e) => setJson(e.target.value)} rows={16} spellCheck={false} className="font-mono text-[12.5px]" aria-invalid={!!jsonError} />
              </Field>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name" htmlFor="ag-name" error={actionError?.fieldError("definition.name")}>
                  <Input id="ag-name" value={def.name} onChange={(e) => set({ name: e.target.value })} disabled={!canEdit} maxLength={80} />
                </Field>
                <Field label="Hands over to" htmlFor="ag-queue" error={queueError} hint="Required to publish.">
                  {queues.isError
                    ? <Input id="ag-queue" value={def.handoff?.queue ?? ""} disabled={!canEdit} aria-invalid={!!queueError}
                        onChange={(e) => set({ handoff: { ...def.handoff, queue: e.target.value || undefined } })} />
                    : <Select id="ag-queue" value={def.handoff?.queue ?? ""} disabled={!canEdit} placeholder="Choose a queue"
                        onValueChange={(v) => set({ handoff: { ...def.handoff, queue: v } })} options={queueOptions(queues.data?.items, def.handoff?.queue)} />}
                </Field>
                <div className="sm:col-span-2">
                  <Field label="Instructions" htmlFor="ag-ins" hint="What the AI agent is for, what it may do and when to hand over. Callers never hear this text.">
                    <Textarea id="ag-ins" value={def.instructions ?? ""} onChange={(e) => set({ instructions: e.target.value })} rows={6} disabled={!canEdit} maxLength={8000} />
                  </Field>
                </div>
                <div className="sm:col-span-2">
                  <Field label="Topics that always go to a person" htmlFor="ag-topics"
                    error={actionError?.fieldError("definition.handoff.topics") ?? actionError?.fieldError("handoff.topics")}
                    hint="One per line, in any of the agent's languages, for example legal advice or استشارة قانونية. When a caller raises one, the AI agent does not answer and hands over at once. The company's own list applies as well.">
                    <Textarea id="ag-topics" rows={3} disabled={!canEdit}
                      value={topicsText ?? (def.handoff?.topics ?? []).join("\n")}
                      onChange={(e) => setTopicsText(e.target.value)} />
                  </Field>
                </div>
                <div className="flex items-start gap-3 sm:col-span-2">
                  <Switch id="ag-survey" checked={!!def.survey?.enabled} disabled={!canEdit}
                    onCheckedChange={(on) => set({ survey: { ...def.survey, enabled: on } })} />
                  <label htmlFor="ag-survey" className="text-[13px]">
                    <span className="font-medium">Ask for a satisfaction score</span>
                    <span className="block text-muted-fg">After a call it resolved, the AI agent asks for a score from 1 to 5. Callers who said stop, here or in a chat, are never asked.</span>
                  </label>
                </div>
                <p className="text-[13px] text-muted-fg sm:col-span-2">
                  Languages: {def.languages.map(language).join(", ")}. Actions it may use: {def.tools?.length ? def.tools.map((t) => t.name).join(", ") : "none"}.
                </p>
              </div>
            )}
          </section>
          {a.status !== "archived" && (
            <EvalPanel tid={tid} aid={aid} version={a.draft_version ?? a.published_version} canEdit={canEdit} dirty={dirty || json !== null} />
          )}
          <section aria-labelledby="ag-versions">
            <h3 id="ag-versions" className="mb-2 text-[14px] font-semibold">Versions</h3>
            {versions.isError && <p className="text-[13px] text-danger">{errorText(versions.error)}</p>}
            <ul className="divide-y divide-border rounded-xl border border-border">
              {(versions.data?.items ?? []).map((v) => (
                <li key={v.version} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[13px]">
                  <span className="font-medium">Version {v.version}</span>
                  {v.is_published && <StatusPill tone="info" dot>Live</StatusPill>}
                  {v.is_draft && <StatusPill tone="warning">Draft</StatusPill>}
                  {v.note && <span className="text-muted-fg">{v.note}</span>}
                  <span className="text-muted-fg">{v.published_at ? `published ${relative(v.published_at)}` : `saved ${relative(v.updated_at)}`}</span>
                  <span className="flex-1" />
                  {canEdit && !v.is_published && !v.is_draft && v.published_at && (
                    <Button size="sm" variant="secondary" loading={publish.isPending && publish.variables?.version === v.version}
                      onClick={() => publish.mutate({ aid, version: v.version, rollback: true })}>
                      <RotateCcw className="h-3.5 w-3.5" />Roll back to this
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </Dialog>
  );
}
