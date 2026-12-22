import { displayZone } from "@/lib/zone";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowLeft, Bot, CalendarPlus, Check, CircleAlert, Clock, Loader2, MoreHorizontal, Phone, PhoneCall, Play, Plus, Rocket, Save, Send, Sparkles, Trash2, Workflow, X,
} from "lucide-react";
import { errorText, ApiError, patch } from "@/lib/api";
import { rolesIn, useMe, useTenantId, tenantPath } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import {
  browserTimezone, ivr, isReceptionist, RECEPTIONIST_PREFIX, STATE_LOOK, queueTargets, useRoutingContext,
  type AssistantAction, type AssistantReply, type Did, type IvrFlowRecord, type PromptMeta, type ReceptionistSpec, type ScheduleRecord, type SimResult,
} from "@/lib/ivr";
import type { Page } from "@/lib/types";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { ConfirmDelete, Tabs } from "@/components/admin";
import { RecordingsPanel } from "@/components/ivr/RecordingsPanel";

/**
 * Digital receptionist: the admin describes the auto attendant in a chat, and the IVR
 * studio turns it into a flow (zenconnect.ivr/v1), validates it and runs its test calls
 * on every turn. Nothing is saved until the admin presses Save or Publish; the chat
 * itself is not stored (the flow keeps the receptionist's settings, so it can be
 * edited by chat later).
 */
export function ReceptionistPage() {
  const tid = useTenantId();
  const [tab, setTab] = useState<"receptionists" | "recordings">("receptionists");
  const [open, setOpen] = useState<{ flow?: IvrFlowRecord } | null>(null);
  // Deep links from the IVR list: ?flow=<id> opens one, ?new=1 starts a new one.
  const [params, setParams] = useSearchParams();
  const linked = params.get("flow");
  const linkedFlow = useQuery({ queryKey: ["ivr", tid, "flow", linked], enabled: !!linked, queryFn: () => ivr<IvrFlowRecord>(tid, `flows/${linked}`) });
  useEffect(() => {
    if (params.get("new")) {
      setOpen({});
      setParams({}, { replace: true });
    } else if (linked && linkedFlow.data) {
      setOpen({ flow: linkedFlow.data });
      setParams({}, { replace: true });
    }
  }, [params, linked, linkedFlow.data, setParams]);

  if (open) return <ReceptionistChat key={open.flow?.id ?? "new"} tid={tid} flow={open.flow} onBack={() => setOpen(null)} />;
  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <PageHeader
        title="Digital receptionist"
        description="Set up the auto attendant that answers your numbers by describing it in a chat: greeting, menu options, opening hours, holidays and what happens when nobody answers."
        actions={tab === "receptionists" ? <Button onClick={() => setOpen({})}><Plus className="h-4 w-4" />New receptionist</Button> : undefined}
      />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "receptionists", label: "Receptionists" }, { id: "recordings", label: "Recordings" }]} />
      <ServiceGate service="ivr-studio">
        {tab === "receptionists" ? <ReceptionistList tid={tid} onOpen={(flow) => setOpen({ flow })} onNew={() => setOpen({})} /> : <RecordingsPanel tid={tid} />}
      </ServiceGate>
    </div>
  );
}

function ReceptionistList({ tid, onOpen, onNew }: { tid: string; onOpen: (f: IvrFlowRecord) => void; onNew: () => void }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canDelete = roles.has("tenant_admin") || roles.has("platform_admin");
  const flows = useQuery({ queryKey: ["ivr", tid, "flows"], queryFn: () => ivr<Page<IvrFlowRecord>>(tid, "flows?limit=200") });
  const ctx = useRoutingContext(tid);
  const [deleting, setDeleting] = useState<IvrFlowRecord | null>(null);
  const list = (flows.data?.items ?? []).filter(isReceptionist);
  const others = (flows.data?.items ?? []).filter((f) => !isReceptionist(f)).length;
  const numbersOf = (id: string) => ctx.dids.filter((d) => d.target_type === "ivr" && d.target_value === id);

  const remove = useMutation({
    mutationFn: (f: IvrFlowRecord) => ivr(tid, `flows/${f.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Receptionist deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] }); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (flows.isLoading) return <Skeleton className="h-48" />;
  if (!list.length)
    return (
      <Card>
        <EmptyState
          icon={<Bot />}
          title="No receptionist yet"
          description={`Start a chat and say what callers should hear, for example: "We're Acme Trading. Press 1 for sales, 2 for support. We're open Sunday to Thursday 9 to 6."${others ? ` Flows built on the canvas (${others}) are listed on the IVRs page.` : ""}`}
          action={<Button onClick={onNew}><Sparkles className="h-4 w-4" />Set one up by chat</Button>}
        />
      </Card>
    );
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {list.map((f) => {
          const nums = numbersOf(f.id);
          const blocked = nums.length > 0;
          return (
            <Card key={f.id} className="flex flex-col">
              <CardHeader
                title={<button className="text-left hover:underline" onClick={() => onOpen(f)}>{f.name}</button>}
                description={f.description?.slice(RECEPTIONIST_PREFIX.length).replace(/^[\s:,-]*(for\s+)?/i, "") || undefined}
                action={
                  <Menu>
                    <MenuTrigger className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label={`More for ${f.name}`}><MoreHorizontal className="h-4 w-4" /></MenuTrigger>
                    <MenuContent>
                      <MenuItem icon={<Sparkles />} onSelect={() => onOpen(f)}>Change by chat</MenuItem>
                      <MenuItem icon={<Workflow />} onSelect={() => window.open(`/api/v1/svc-ui/ivr-studio/index.html?tenant=${encodeURIComponent(tid)}&flow=${f.id}`, "_blank", "noopener")}>Open on the canvas</MenuItem>
                      {canDelete && (
                        <MenuItem
                          danger
                          icon={<Trash2 />}
                          onSelect={() => (blocked ? toast.error(`${nums.map((d) => d.e164).join(", ")} still ring${nums.length === 1 ? "s" : ""} this receptionist. Point ${nums.length === 1 ? "it" : "them"} elsewhere on Voice & chat first.`) : setDeleting(f))}
                        >
                          Delete
                        </MenuItem>
                      )}
                    </MenuContent>
                  </Menu>
                }
              />
              <CardBody className="flex flex-1 flex-col gap-3">
                <div className="flex flex-wrap gap-1.5">
                  {f.published_version ? <Badge tone="success">Live, version {f.published_version}</Badge> : <Badge>Draft</Badge>}
                  {f.published_version && f.latest_version > f.published_version && <Badge tone="warning">Unpublished changes</Badge>}
                </div>
                <div className="text-[13px] text-muted-fg">
                  {nums.length ? (
                    <span className="inline-flex flex-wrap items-center gap-1.5"><Phone className="h-3.5 w-3.5" />Answers {nums.map((d) => <span key={d.id} className="font-mono text-fg">{d.e164}</span>)}</span>
                  ) : (
                    "No phone number rings it yet."
                  )}
                </div>
                <div className="mt-auto pt-1">
                  <Button size="sm" variant="secondary" onClick={() => onOpen(f)}><Sparkles className="h-4 w-4" />Change by chat</Button>
                </div>
              </CardBody>
            </Card>
          );
        })}
      </div>
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""}?`}
        description="The receptionist and all its versions are removed. This can't be undone."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// The chat
// ---------------------------------------------------------------------------------------------

interface Msg { role: "user" | "assistant"; text: string }
type Pending = AssistantAction & { key: string };

function ReceptionistChat({ tid, flow, onBack }: { tid: string; flow?: IvrFlowRecord; onBack: () => void }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canPublish = roles.has("tenant_admin") || roles.has("platform_admin");
  const canAssign = roles.has("tenant_admin");
  const ctx = useRoutingContext(tid);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [last, setLast] = useState<AssistantReply | null>(null);
  const [flowId, setFlowId] = useState<string | null>(flow?.id ?? null);
  const [record, setRecord] = useState<IvrFlowRecord | null>(flow ?? null);
  const [savedJson, setSavedJson] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [draft, setDraft] = useState("");
  const [startError, setStartError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const context = useMemo(
    () => ({
      queues: ctx.queues.map((q) => ({ name: q.name, number: q.number })),
      extensions: ctx.extensions,
      numbers: ctx.dids.map((d) => ({ id: d.id, e164: d.e164, target_type: d.target_type, target_value: d.target_value, description: d.description })),
      timezone: browserTimezone(),
    }),
    [ctx.queues, ctx.extensions, ctx.dids],
  );
  const validationContext = { queues: queueTargets(ctx.queues), extensions: ctx.extensions.map((x) => x.number) };

  const turn = useMutation({
    mutationFn: (input: { messages: Msg[]; spec?: ReceptionistSpec; initial?: boolean; quiet?: boolean }) =>
      ivr<AssistantReply>(tid, "assistant", {
        method: "POST",
        body: { messages: input.messages, ...(input.spec ? { spec: input.spec } : {}), ...(flowId ? { flow_id: flowId } : {}), context },
      }),
    onSuccess: (r, input) => {
      setLast(r);
      if (input.initial && flow) {
        setSavedJson(JSON.stringify(r.flow));
        setMessages([{ role: "assistant", text: `This is how ${flow.name} works today (see the summary on the right). Tell me what to change, for example "add 3 for billing to the billing queue" or "we're closed on 25 December".` }]);
      } else if (!input.quiet) setMessages([...input.messages, { role: "assistant", text: r.reply }]);
      const fresh = r.actions.filter((a) => a.type !== "assign_number").map((a, i) => ({ ...a, key: `${Date.now()}-${i}` }));
      if (fresh.length) setPending((p) => [...p.filter((x) => !fresh.some((f) => f.type === x.type && JSON.stringify({ ...f, key: 0 }) === JSON.stringify({ ...x, key: 0 }))), ...fresh]);
    },
    onError: (e, input) => {
      if (input.initial) setStartError(errorText(e));
      else toast.error(errorText(e));
    },
  });

  // First turn once the tenant's queues, extensions and numbers are known.
  const started = useRef(false);
  useEffect(() => {
    if (!ctx.ready || started.current) return;
    started.current = true;
    turn.mutate({ messages: [], initial: true });
  }, [ctx.ready]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, turn.isPending]);

  const send = (text: string) => {
    const t = text.trim();
    if (!t || turn.isPending) return;
    const next = [...messages, { role: "user" as const, text: t }];
    setMessages(next);
    setDraft("");
    turn.mutate({ messages: next, spec: last?.spec });
  };

  const dirty = !!last && JSON.stringify(last.flow) !== savedJson;
  const spec = last?.spec;
  const name = (spec?.name || (spec?.company ? `${spec.company} receptionist` : "") || "Receptionist").slice(0, 120);

  const save = useMutation({
    mutationFn: async (): Promise<{ id: string; version: number }> => {
      if (!last) throw new Error("nothing to save");
      const description = `${RECEPTIONIST_PREFIX}${spec?.company ? ` for ${spec.company}` : ""}`;
      if (!flowId) {
        const r = await ivr<IvrFlowRecord & { version: { version: number } | null }>(tid, "flows", { method: "POST", body: { name, description, definition: last.flow } });
        setFlowId(r.id);
        setRecord(r);
        return { id: r.id, version: r.version?.version ?? r.latest_version };
      }
      if (record && (record.name !== name || record.description !== description)) {
        const f = await ivr<IvrFlowRecord>(tid, `flows/${flowId}`, { method: "PATCH", body: { name, description } });
        setRecord(f);
      }
      if (!dirty && record) return { id: flowId, version: record.latest_version };
      const v = await ivr<{ version: number }>(tid, `flows/${flowId}/versions`, { method: "POST", body: { definition: last.flow } });
      setRecord((r) => (r ? { ...r, latest_version: v.version } : r));
      return { id: flowId, version: v.version };
    },
    onSuccess: () => {
      setSavedJson(JSON.stringify(last?.flow));
      qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });
    },
  });

  const publish = useMutation({
    mutationFn: async () => {
      const saved = await save.mutateAsync();
      const out = await ivr<{ published_version: number }>(tid, `flows/${saved.id}/publish`, { method: "POST", body: { version: saved.version, context: validationContext } });
      return { ...saved, published: out.published_version ?? saved.version };
    },
    onSuccess: (r) => {
      toast.success(`Published version ${r.published}. New calls get it right away.`);
      setRecord((x) => (x ? { ...x, published_version: r.published } : x));
      setPending((p) => p.filter((a) => a.type !== "publish"));
      qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });
    },
    onError: (e) => toast.error(publishError(e)),
  });

  const saveOnly = () => save.mutate(undefined, { onSuccess: () => toast.success("Saved as a draft. Callers still hear the published version until you publish."), onError: (e) => toast.error(errorText(e)) });

  const setGreetingAudio = (lang: string, prompt: string | null) => {
    if (!spec) return;
    const cur = { ...((spec.greeting_audio as Record<string, string> | undefined) ?? {}) };
    if (prompt) cur[lang] = prompt;
    else delete cur[lang];
    const next: ReceptionistSpec = { ...spec, greeting_audio: Object.keys(cur).length ? cur : undefined };
    turn.mutate({ messages: [], spec: next, quiet: true });
  };

  if (startError)
    return (
      <div className="mx-auto max-w-3xl px-6 py-6">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4" />All receptionists</Button>
        <Card className="mt-4"><EmptyState icon={<CircleAlert />} title="This one can't be changed by chat" description={startError} action={<Button variant="secondary" onClick={onBack}>Back</Button>} /></Card>
      </div>
    );

  return (
    <div className="flex h-full flex-col px-6 pb-6 pt-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="iconSm" onClick={onBack} aria-label="All receptionists"><ArrowLeft className="h-4 w-4" /></Button>
          <div className="min-w-0">
            <h1 className="truncate text-[19px] font-semibold tracking-tight">{last ? name : flow?.name ?? "New receptionist"}</h1>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-fg">
              {record?.published_version ? <Badge tone="success">Live, version {record.published_version}</Badge> : <Badge>Not live yet</Badge>}
              {dirty && <Badge tone="warning">Unsaved changes</Badge>}
              {last && last.understood_by !== "mock" && <span>Understood by {last.understood_by}</span>}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={saveOnly} loading={save.isPending && !publish.isPending} disabled={!last || (!dirty && !!flowId)}><Save className="h-4 w-4" />Save draft</Button>
          {canPublish && (
            <Button
              onClick={() => publish.mutate()}
              loading={publish.isPending}
              disabled={!last || !last.validation.ok || !!last.test_run?.failed || (!dirty && !!record?.published_version && record.published_version === record.latest_version)}
              className={cn(pending.some((a) => a.type === "publish") && "ring-4 ring-primary/25")}
            >
              <Rocket className="h-4 w-4" />Publish
            </Button>
          )}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        {/* chat */}
        <Card className="flex min-h-[520px] flex-col overflow-hidden">
          <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4 scroll-thin" aria-live="polite">
            {messages.map((m, i) => (
              <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed", m.role === "user" ? "rounded-br-md bg-primary text-primary-fg" : "rounded-bl-md bg-muted text-fg")}>
                  {m.text}
                </div>
              </div>
            ))}
            {turn.isPending && (
              <div className="flex items-center gap-2 text-[13px] text-muted-fg"><Loader2 className="h-4 w-4 animate-spin" />{messages.length ? "Updating the receptionist…" : "Getting ready…"}</div>
            )}
            {!turn.isPending && last && last.suggestions.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {last.suggestions.map((s) => (
                  <button key={s} onClick={() => send(s)} className="rounded-full border border-border bg-card px-3 py-1 text-left text-[12.5px] text-muted-fg transition-colors hover:border-primary/40 hover:text-fg">
                    {s}
                  </button>
                ))}
              </div>
            )}
            {pending.length > 0 && (
              <div className="space-y-2 pt-1">
                {pending.map((a) => (
                  <ActionCard key={a.key} tid={tid} action={a} onPublish={() => publish.mutate()} canPublish={canPublish} onDone={() => setPending((p) => p.filter((x) => x.key !== a.key))} />
                ))}
              </div>
            )}
            <div ref={endRef} />
          </div>
          <form
            className="flex items-end gap-2 border-t border-border bg-subtle px-4 py-3"
            onSubmit={(e) => {
              e.preventDefault();
              send(draft);
            }}
          >
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send(draft);
                }
              }}
              placeholder={'e.g. "Press 1 for sales, 2 for support. We\'re open Sunday to Thursday 9 to 6, closed for Eid."'}
              className="min-h-[44px] flex-1 resize-none"
              rows={2}
              aria-label="Message"
            />
            <Button type="submit" disabled={!draft.trim() || turn.isPending || !last} aria-label="Send"><Send className="h-4 w-4" /></Button>
          </form>
        </Card>

        {/* what it does */}
        <div className="min-h-0 space-y-4 overflow-y-auto scroll-thin">
          {!last ? (
            <Skeleton className="h-64" />
          ) : (
            <>
              <Card>
                <CardHeader title="How it answers" description={last.validation.ok ? "Checked on every change." : "Fix these before it can go live."} />
                <CardBody className="space-y-2">
                  <ul className="space-y-1.5 text-[13px]">
                    {last.summary.map((s, i) => <li key={i} className="flex gap-2"><span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-primary/60" />{s}</li>)}
                  </ul>
                  {last.validation.issues.filter((x) => x.severity === "error" || x.code !== "unreachable_node").slice(0, 8).map((x, i) => (
                    <p key={i} className={cn("rounded-lg px-3 py-2 text-[12.5px]", x.severity === "error" ? "bg-danger/5 text-danger" : "bg-warning/10 text-warning")}>{x.message}</p>
                  ))}
                  {last.notes.map((n, i) => <p key={`n${i}`} className="rounded-lg bg-info/5 px-3 py-2 text-[12.5px] text-info">{n}</p>)}
                </CardBody>
              </Card>
              <NumbersCard tid={tid} spec={last.spec} flowId={flowId} live={!!record?.published_version} canAssign={canAssign} dids={ctx.dids} />
              <GreetingAudioCard tid={tid} spec={last.spec} busy={turn.isPending} onChange={setGreetingAudio} />
              <HoursCard tid={tid} spec={last.spec} />
              <TestCallsCard tid={tid} reply={last} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function publishError(e: unknown) {
  if (e instanceof ApiError && e.code === "flow_tests_failed") return "Some test calls fail, so it wasn't published. See Test calls.";
  if (e instanceof ApiError && e.code === "flow_invalid") return "It has problems to fix first; see How it answers.";
  return errorText(e);
}

// ---- action cards from the assistant ----

function ActionCard({ tid, action, onDone, onPublish, canPublish }: { tid: string; action: Pending; onDone: () => void; onPublish: () => void; canPublish: boolean }) {
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: async () => {
      if (action.type === "add_holidays") {
        const s = await ivr<ScheduleRecord>(tid, `schedules/${action.schedule_id}`);
        const have = new Set(s.holidays.map((h) => `${h.date}|${h.name.toLowerCase()}`));
        const add = action.holidays.filter((h) => !have.has(`${h.date}|${h.name.toLowerCase()}`)).map(({ estimated: _e, ...h }) => h);
        await ivr(tid, `schedules/${s.id}`, { method: "PUT", body: { name: s.name, description: s.description, timezone: s.timezone, weekly: s.weekly, holidays: [...s.holidays, ...add] } });
        return `${add.length} holiday${add.length === 1 ? "" : "s"} added to ${s.name}`;
      }
      if (action.type === "set_override") {
        await ivr(tid, `schedules/${action.schedule_id}/override`, { method: "PUT", body: { mode: action.mode, until: action.until ?? null, reason: action.reason } });
        return `Switched to ${STATE_LOOK[action.mode].label.toLowerCase()}`;
      }
      if (action.type === "clear_override") {
        await ivr(tid, `schedules/${action.schedule_id}/override`, { method: "DELETE" });
        return "Back to normal hours";
      }
      return "";
    },
    onSuccess: (msg) => {
      toast.success(msg);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "schedules"] });
      onDone();
    },
    onError: (e) => toast.error(errorText(e)),
  });

  let icon = <Rocket className="h-4 w-4" />;
  let title = "";
  let body: ReactNode = null;
  let button = "";
  if (action.type === "publish") {
    if (!canPublish) return null;
    title = "Ready to go live?";
    body = "Publishing checks it once more and runs every test call. Calls already in progress finish on the old version.";
    button = "Publish";
  } else if (action.type === "add_holidays") {
    icon = <CalendarPlus className="h-4 w-4" />;
    title = `Add ${action.holidays.length} holiday${action.holidays.length === 1 ? "" : "s"} to ${action.schedule_name ?? "the shared hours"}`;
    body = (
      <>
        <ul className="mt-1 space-y-0.5">
          {action.holidays.slice(0, 12).map((h) => (
            <li key={`${h.date}${h.name}`} className="flex justify-between gap-3"><span>{h.name}{h.estimated ? " (estimated date)" : ""}</span><span className="font-mono text-muted-fg">{h.date}{h.end_date && h.end_date !== h.date ? ` to ${h.end_date}` : ""}</span></li>
          ))}
        </ul>
        <p className="mt-1.5 text-muted-fg">Every flow that uses these hours gets them.</p>
      </>
    );
    button = "Add holidays";
  } else if (action.type === "set_override") {
    icon = <Clock className="h-4 w-4" />;
    title = `Switch to "${STATE_LOOK[action.mode].label}" now`;
    body = `${action.until ? `Until ${new Date(action.until).toLocaleString(undefined, { timeZone: displayZone() })}` : "Until someone switches it back"}${action.reason ? `, reason: ${action.reason}` : ""}. This affects every flow that uses these hours.`;
    button = "Switch now";
  } else if (action.type === "clear_override") {
    icon = <Clock className="h-4 w-4" />;
    title = "Go back to normal hours";
    body = "The hand switch is turned off and the weekly hours and holidays apply again.";
    button = "Switch back";
  }
  return (
    <div className="rounded-xl border border-primary/25 bg-primary/5 p-3.5 text-[12.5px]">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 text-primary">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium">{title}</div>
          <div className="mt-0.5">{body}</div>
          <div className="mt-2.5 flex gap-2">
            <Button size="sm" loading={run.isPending} onClick={() => (action.type === "publish" ? onPublish() : run.mutate())}>{button}</Button>
            <Button size="sm" variant="ghost" onClick={onDone}>Not now</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---- numbers ----

function NumbersCard({ tid, spec, flowId, live, canAssign, dids }: { tid: string; spec: ReceptionistSpec; flowId: string | null; live: boolean; canAssign: boolean; dids: Did[] }) {
  const qc = useQueryClient();
  const assign = useMutation({
    mutationFn: (d: Did) => patch<Did>(`/tenants/${tid}/dids/${d.id}`, { target_type: "ivr", target_value: flowId }),
    onSuccess: (d) => { toast.success(`${d.e164} now rings this receptionist`); qc.invalidateQueries({ queryKey: ["dids", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const ours = flowId ? dids.filter((d) => d.target_type === "ivr" && d.target_value === flowId) : [];
  const wanted = [...new Set([...spec.numbers, ...ours.map((d) => d.e164)])];
  return (
    <Card>
      <CardHeader title="Phone numbers" description='Say "use +971 4 123 4567 for this" in the chat to add one.' />
      <CardBody className="space-y-2">
        {!wanted.length && <p className="text-[13px] text-muted-fg">No number is set to ring this receptionist yet.</p>}
        {wanted.map((n) => {
          const d = dids.find((x) => x.e164 === n);
          const here = !!d && !!flowId && d.target_type === "ivr" && d.target_value === flowId;
          return (
            <div key={n} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
              <div className="min-w-0">
                <div className="font-mono text-[13px]">{n}</div>
                <div className="text-[12px] text-muted-fg">
                  {!d ? <>Not on <Link className="underline" to={tenantPath(tid, "lines")}>Voice &amp; chat</Link> yet; add it there first.</> : here ? (live ? "Rings this receptionist" : "Will ring it once published") : `Rings ${d.target_type === "ivr" ? "another IVR" : `${d.target_type} ${d.target_value}`} now`}
                </div>
              </div>
              {here ? (
                <Check className="h-4 w-4 shrink-0 text-success" />
              ) : d && canAssign ? (
                <Button size="sm" variant="secondary" disabled={!live || assign.isPending} title={!live ? "Publish first, so callers never reach an empty receptionist" : undefined} onClick={() => assign.mutate(d)}>
                  Ring this
                </Button>
              ) : null}
            </div>
          );
        })}
        {!live && wanted.some((n) => dids.find((x) => x.e164 === n)) && <p className="text-[12px] text-muted-fg">Publish first; then point the numbers here.</p>}
      </CardBody>
    </Card>
  );
}

// ---- recorded greeting ----

function GreetingAudioCard({ tid, spec, busy, onChange }: { tid: string; spec: ReceptionistSpec; busy: boolean; onChange: (lang: string, prompt: string | null) => void }) {
  const prompts = useQuery({ queryKey: ["ivr", tid, "prompts"], queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts") });
  const items = prompts.data?.items ?? [];
  if (!items.length) return null;
  const chosen = (spec.greeting_audio as Record<string, string> | undefined) ?? {};
  const LANG: Record<string, string> = { en: "English", ar: "Arabic" };
  return (
    <Card>
      <CardHeader title="Recorded greeting" description="Play your own recording instead of the spoken welcome. Needs one for every language the receptionist speaks." />
      <CardBody className="space-y-3">
        {spec.languages.map((l) => {
          const opts = items.filter((p) => p.language === l || p.language.startsWith(`${l}-`));
          return (
            <div key={l} className="flex items-center gap-3">
              <span className="w-16 shrink-0 text-[12.5px] text-muted-fg">{LANG[l] ?? l}</span>
              <Select
                value={chosen[l] ?? "none"}
                onValueChange={(v) => onChange(l, v === "none" ? null : v)}
                options={[{ value: "none", label: "Spoken welcome (no recording)" }, ...opts.map((p) => ({ value: p.name, label: p.name }))]}
              />
            </div>
          );
        })}
        {busy && <p className="flex items-center gap-1.5 text-[12px] text-muted-fg"><Loader2 className="h-3.5 w-3.5 animate-spin" />Updating…</p>}
      </CardBody>
    </Card>
  );
}

// ---- hours in use ----

function HoursCard({ tid, spec }: { tid: string; spec: ReceptionistSpec }) {
  const shared = spec.hours.mode === "shared" ? spec.hours.schedule_id : null;
  const s = useQuery({ queryKey: ["ivr", tid, "schedules", shared], enabled: !!shared, queryFn: () => ivr<ScheduleRecord>(tid, `schedules/${shared}`), refetchInterval: 60_000 });
  if (spec.hours.mode === "always") return null;
  const cur = s.data?.current;
  return (
    <Card>
      <CardHeader
        title="Opening hours"
        description={spec.hours.mode === "shared" ? `Uses the shared hours "${spec.hours.schedule_name ?? s.data?.name ?? ""}"; changes there apply here too.` : "Kept in this receptionist only."}
        action={<Link to={tenantPath(tid, "hours")} className="text-[12.5px] font-medium text-primary hover:underline">Business hours</Link>}
      />
      {cur && (
        <CardBody className="flex items-center gap-2 text-[13px]">
          <span className={cn("h-2 w-2 rounded-full", STATE_LOOK[cur.state].dot)} />
          {STATE_LOOK[cur.state].label} now{s.data?.override ? " (switched by hand)" : ""}
        </CardBody>
      )}
    </Card>
  );
}

// ---- test calls ----

function TestCallsCard({ tid, reply }: { tid: string; reply: AssistantReply }) {
  const [keys, setKeys] = useState("");
  const [when, setWhen] = useState<"open" | "closed" | "holiday">("open");
  const hasHours = !!reply.flow.schedules && Object.keys(reply.flow.schedules).length > 0;
  const sim = useMutation({
    mutationFn: () => {
      const events: Array<Record<string, unknown>> = keys.trim() ? keys.trim().split(/\s+/).map((k) => ({ dtmf: k })) : [{ no_input: true }, { no_input: true }, { no_input: true }];
      events.push({ route_result: "answered" });
      const schedules = hasHours ? Object.fromEntries(Object.keys(reply.flow.schedules!).map((k) => [k, when])) : undefined;
      return ivr<SimResult>(tid, "simulate", { method: "POST", body: { flow: reply.flow, scenario: { events, ...(schedules ? { schedules } : {}) } } });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  useEffect(() => {
    sim.reset();
  }, [reply]); // eslint-disable-line react-hooks/exhaustive-deps
  const t = reply.test_run;
  return (
    <Card>
      <CardHeader
        title="Test calls"
        description={t ? `${t.passed} of ${t.results.length} pass, run on every change.` : "Run once the problems above are fixed."}
        action={t ? <Badge tone={t.failed ? "danger" : "success"}>{t.failed ? `${t.failed} failing` : "All pass"}</Badge> : undefined}
      />
      <CardBody className="space-y-3">
        {t && (
          <ul className="space-y-1 text-[12.5px]">
            {t.results.map((r) => (
              <li key={r.name} className="flex items-start gap-2">
                {r.ok ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /> : <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />}
                <span className="min-w-0">
                  {r.name}
                  {r.target && <span className="text-muted-fg"> → {r.target}</span>}
                  {!r.ok && r.failures.map((f, i) => <span key={i} className="block text-danger">{f}</span>)}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="rounded-lg border border-border p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><PhoneCall className="h-3.5 w-3.5" />Try a call</div>
          <div className="flex gap-2">
            <Input value={keys} onChange={(e) => setKeys(e.target.value.replace(/[^0-9*#\s]/g, ""))} placeholder="Keys, e.g. 1 or 2 1" className="font-mono" aria-label="Keys the caller presses" />
            {hasHours && (
              <Select value={when} onValueChange={(v) => setWhen(v as typeof when)} className="w-32" options={[{ value: "open", label: "Open" }, { value: "closed", label: "Closed" }, { value: "holiday", label: "Holiday" }]} />
            )}
            <Button size="md" variant="secondary" onClick={() => sim.mutate()} loading={sim.isPending} disabled={!reply.validation.ok} aria-label="Run test call"><Play className="h-4 w-4" /></Button>
          </div>
          <p className="mt-1.5 text-[11.5px] text-muted-fg">Leave empty for a caller who presses nothing. Separate menu steps with spaces.</p>
          {sim.data && (
            <div className="mt-3 space-y-1.5 text-[12.5px]">
              {sim.data.steps.filter((s) => s.say || s.input || s.note).map((s, i) => (
                <div key={i}>
                  {s.say && <p><span className="text-muted-fg">Caller hears:</span> “{s.say}”</p>}
                  {s.input && /^[0-9*#]+$/.test(s.input) && <p><span className="text-muted-fg">Caller presses:</span> <span className="font-mono">{s.input}</span></p>}
                  {s.note && <p className="text-muted-fg">{s.note}</p>}
                </div>
              ))}
              <p className="pt-1 font-medium">{simOutcome(sim.data)}</p>
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

function simOutcome(r: SimResult) {
  if (r.error) return `Stopped: ${r.error}`;
  if (r.outcome === "routed" || r.outcome === "transferred") return `Call goes to ${r.target ?? "the destination"}.`;
  if (r.outcome === "hangup") return "The call ends.";
  if (r.outcome === "emergency") return `Emergency call goes to ${r.target ?? "emergency services"}.`;
  return `Ended: ${r.outcome}`;
}
