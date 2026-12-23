import { announceDefaults, MoreComfort, QueueAnnouncements, type QueueAnnounce } from "@/components/QueueAnnouncements";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Headset, ListOrdered, MoreHorizontal, Pencil, Plus, Sparkles, Trash2, X } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Extension, Page, WebUser } from "@/lib/types";
import { svc, ServiceGate, useServiceAvailable } from "@/lib/svc";
import { ivr, type PromptMeta } from "@/lib/ivr";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Avatar, EmptyState, PageHeader, Table, Td, Th } from "@/components/ui/misc";
import { StateChip } from "@/components/live";
import { agentState } from "@server/live/projection";
import { cn } from "@/lib/cn";
import { ConfirmDelete, TableCard, Tabs, fe } from "@/components/admin";
import { PredictiveRouting, type PredictiveSettings } from "@/components/PredictiveRouting";
import { ALL_CHANNELS, CHANNEL_LABEL, DEFAULT_CAPACITY, type AnyChannel } from "@/lib/channels";

/** "1 call · 3 chats · 2 SMS" for the agents table. */
function capacityText(c: Partial<Capacity>): string {
  const parts = ALL_CHANNELS.filter((k) => (c[k] ?? 0) > 0).map((k) =>
    k === "voice" ? "1 call" : k === "chat" ? `${c[k]} chats` : k === "email" ? `${c[k]} emails` : `${c[k]} ${CHANNEL_LABEL[k]}`);
  return parts.join(" · ") || "Nothing";
}

// ---- ACD shapes (services/acd/openapi.yaml) ----
type Channel = AnyChannel;
interface SkillLevel { skill_id?: string; name: string; level: number }
interface Skill { id: string; name: string; description: string | null }
interface Target { type: string; value: string }
type Recording = "policy" | "off" | "opt_out";
interface Queue extends Partial<PredictiveSettings>, Partial<QueueAnnounce> {
  id: string; name: string; display_name: string; number: string | null; channels: Channel[]; strategy: string;
  sla_seconds: number; ring_timeout_seconds: number; wrap_up_seconds: number; max_wait_seconds: number; max_waiting: number;
  // Targets (migration 073, P1-10): null = none set.
  service_level_goal_pct?: number | null; abandon_limit_pct?: number | null;
  auto_answer: boolean; no_answer_away: boolean; enabled: boolean; skills: SkillLevel[]; members?: string[];
  overflow?: Target | null; overflow_when_no_agents?: boolean;
  intro_prompt?: string | null; comfort_prompt?: string | null; comfort_interval_seconds?: number; prompt_language?: string;
  recording?: Recording; opt_out_digit?: string; comfort_prompts?: string[];
  // Supervisors, notifications and callbacks (migration 052, ADR 0005 section 13).
  supervisor_extensions?: string[]; notify_emails?: string[]; notify_supervisors?: boolean;
  notify_lost_calls?: boolean; notify_sla_breach?: boolean; notify_callbacks?: NotifyCallbacks; notify_voicemail?: NotifyVoicemail;
  callback_enabled?: boolean; callback_digit?: string; callback_prompt?: string | null;
  callback_max_attempts?: number; callback_retry_seconds?: number; chat_assignment?: ChatAssignment;
}
type NotifyCallbacks = "off" | "failed" | "all";
type NotifyVoicemail = "off" | "notify" | "attach" | "attach_delete";
type ChatAssignment = "acd" | "first_responder";
type Capacity = Record<AnyChannel, number>;
interface Agent {
  id: string; extension: string | null; sip_subscriber_id: number | null; user_id: string | null; user_from_extension?: boolean; display_name: string; enabled: boolean;
  skills: SkillLevel[]; capacity: Capacity; live: { state: string; reason: string | null; answered_today?: number } | null;
}

const CHANNELS: Array<{ id: Channel; label: string }> = ALL_CHANNELS.map((id) => ({ id, label: CHANNEL_LABEL[id] }));
const STRATEGIES = [
  { value: "ring_all", label: "Ring all agents at once" },
  { value: "round_robin", label: "Round robin, in agent order" },
  { value: "hunt", label: "In agent order, always from the top" },
  { value: "longest_idle", label: "Longest idle agent" },
  { value: "fewest_answered", label: "Fewest calls answered today" },
  { value: "most_skilled", label: "Most skilled agent" },
];
/** Strategies where the order of the agents list matters. */
const ORDERED = new Set(["round_robin", "hunt", "ring_all"]);
const NONE = "__none";
const OVERFLOW_TYPES = [
  { value: NONE, label: "Keep waiting" },
  { value: "extension", label: "Extension" },
  { value: "queue", label: "Another queue" },
  { value: "voicemail", label: "Voicemail box" },
  { value: "hangup", label: "Hang up" },
];
const RECORDING = [
  { value: "policy", label: "As the recording policy says" },
  { value: "opt_out", label: "Record, caller may opt out by key" },
  { value: "off", label: "Never record this queue's calls" },
];

const NOTIFY_CALLBACKS = [
  { value: "off", label: "Don't tell anyone" },
  { value: "failed", label: "Only when a callback fails" },
  { value: "all", label: "When a callback is completed or fails" },
];
const NOTIFY_VOICEMAIL = [
  { value: "off", label: "Don't send voicemails" },
  { value: "notify", label: "Send a notice without the recording" },
  { value: "attach", label: "Send the recording, keep it in the box" },
  { value: "attach_delete", label: "Send the recording, then delete it" },
];
const CHAT_ASSIGNMENT = [
  { value: "acd", label: "One agent at a time, by the queue's strategy" },
  { value: "first_responder", label: "Offer to every free agent, first to accept gets it" },
];
/** "1001, 1002" -> ["1001", "1002"]; same for e-mail lists. */
const splitList = (v: string) => v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

type Tab = "queues" | "agents" | "skills";

export function QueuesPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const [tab, setTab] = useState<Tab>("queues");

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Queues and routing"
        description="Who answers which calls and chats: queues, the agents in them, and the skills that route the right caller to the right person."
      />
      <ServiceGate service="acd">
        <Tabs value={tab} onChange={setTab} tabs={[{ id: "queues", label: "Queues" }, { id: "agents", label: "Agents" }, { id: "skills", label: "Skills" }]} />
        {tab === "queues" && <QueuesTab tid={tid} canEdit={canEdit} />}
        {tab === "agents" && <AgentsTab tid={tid} canEdit={canEdit} />}
        {tab === "skills" && <SkillsTab tid={tid} canEdit={canEdit} />}
      </ServiceGate>
    </div>
  );
}

function useAcd<T>(tid: string, what: string) {
  return useQuery({ queryKey: ["acd", tid, what], queryFn: () => svc<Page<T>>("acd", `tenants/${tid}/${what}?limit=200`) });
}

function RowMenu({ label, onEdit, onDelete }: { label: string; onEdit: () => void; onDelete: () => void }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="iconSm" aria-label={`Actions for ${label}`}><MoreHorizontal className="h-4 w-4" /></Button>
      </MenuTrigger>
      <MenuContent>
        <MenuItem icon={<Pencil />} onSelect={onEdit}>Edit</MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 />} danger onSelect={onDelete}>Delete</MenuItem>
      </MenuContent>
    </Menu>
  );
}

// ---------------------------------------------------------------- Queues

function QueuesTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const queues = useAcd<Queue>(tid, "queues");
  const agents = useAcd<Agent>(tid, "agents");
  const [editing, setEditing] = useState<Queue | "new" | null>(null);
  const [deleting, setDeleting] = useState<Queue | null>(null);
  const remove = useMutation({
    mutationFn: (q: Queue) => svc("acd", `tenants/${tid}/queues/${q.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Queue deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["acd", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = queues.data?.items ?? [];

  return (
    <>
      <TableCard
        loading={queues.isLoading}
        toolbar={<><span className="text-[13px] text-muted-fg">{items.length} queues</span>{canEdit && <Button className="ml-auto" size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New queue</Button>}</>}
        empty={items.length === 0 ? (
          <EmptyState icon={<ListOrdered />} title="No queues yet" description="A queue holds callers until an agent is free. Give it a number from 8000 to 8099 so callers and IVR menus can reach it." action={canEdit && <Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New queue</Button>} />
        ) : null}
      >
        <Table>
          <thead><tr><Th>Queue</Th><Th>Number</Th><Th>Channels</Th><Th>Routing</Th><Th className="text-right">SLA</Th><Th className="text-right">Agents</Th><Th>Status</Th>{canEdit && <Th className="w-12" />}</tr></thead>
          <tbody>
            {items.map((q) => (
              <tr key={q.id} className="hover:bg-subtle/60">
                <Td><div className="font-medium">{q.display_name || q.name}</div><div className="font-mono text-[11.5px] text-muted-fg">{q.name}</div></Td>
                <Td className="font-mono">{q.number ?? <span className="text-muted-fg">–</span>}</Td>
                <Td><div className="flex flex-wrap gap-1">{q.channels.map((c) => <Badge key={c}>{CHANNELS.find((x) => x.id === c)?.label ?? c}</Badge>)}</div></Td>
                <Td className="text-muted-fg">{STRATEGIES.find((s) => s.value === q.strategy)?.label ?? q.strategy}{q.skills.length > 0 && <div className="mt-0.5 text-[11.5px]">Skills: {q.skills.map((s) => `${s.name} ≥${s.level}`).join(", ")}</div>}</Td>
                <Td className="text-right tabular">{q.sla_seconds > 0 ? `${q.sla_seconds}s` : <span className="text-muted-fg">Off</span>}</Td>
                <Td className="text-right tabular">{q.members?.length ?? "–"}</Td>
                <Td>{q.enabled ? <Badge tone="success">Active</Badge> : <Badge>Paused</Badge>}</Td>
                {canEdit && <Td><RowMenu label={q.name} onEdit={() => setEditing(q)} onDelete={() => setDeleting(q)} /></Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {editing && <QueueDialog tid={tid} queue={editing === "new" ? null : editing} queues={items} agents={agents.data?.items ?? []} onClose={() => setEditing(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete queue ${deleting?.display_name || deleting?.name}?`}
        description="Callers can no longer reach it, and IVR menus that send callers here will need a new target. Reports keep its history."
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        busy={remove.isPending}
      />
    </>
  );
}

function SkillRows({ value, onChange, skills, hint }: { value: SkillLevel[]; onChange: (v: SkillLevel[]) => void; skills: Skill[]; hint: string }) {
  const unused = skills.filter((s) => !value.some((v) => v.name === s.name));
  return (
    <div className="space-y-2">
      {value.map((s, i) => (
        <div key={s.name} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate rounded-md bg-muted px-2.5 py-1.5 font-mono text-[12.5px]">{s.name}</span>
          <div className="w-28"><Select value={String(s.level)} onValueChange={(v) => onChange(value.map((x, j) => (j === i ? { ...x, level: Number(v) } : x)))} options={[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `Level ${n}` }))} /></div>
          <Button type="button" variant="ghost" size="iconSm" aria-label={`Remove ${s.name}`} onClick={() => onChange(value.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
        </div>
      ))}
      {unused.length > 0 ? (
        <div className="w-56"><Select value="" placeholder="Add a skill…" onValueChange={(v) => onChange([...value, { name: v, level: 1 }])} options={unused.map((s) => ({ value: s.name, label: s.name }))} /></div>
      ) : skills.length === 0 ? <p className="text-[12.5px] text-muted-fg">Create skills in the Skills tab first.</p> : null}
      <p className="text-[12px] text-muted-fg">{hint}</p>
    </div>
  );
}

function NumberField({ label, value, onChange, min, max, suffix, hint, error }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; suffix?: string; hint?: string; error?: string }) {
  return (
    <Field label={label} hint={hint} error={error}>
      <div className="relative">
        <Input type="number" min={min} max={max} value={Number.isFinite(value) ? value : ""} onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))} className={suffix ? "pr-14" : undefined} />
        {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-muted-fg">{suffix}</span>}
      </div>
    </Field>
  );
}

/** Agents of a queue in member order: the order round robin, in-order and ring-all use. */
function MemberList({ value, onChange, agents, ordered }: { value: string[]; onChange: (v: string[]) => void; agents: Agent[]; ordered: boolean }) {
  if (agents.length === 0) return <p className="text-[12.5px] text-muted-fg">Add agents in the Agents tab first.</p>;
  const byId = new Map(agents.map((a) => [a.id, a]));
  const rest = agents.filter((a) => !value.includes(a.id));
  const move = (i: number, d: number) => {
    const v = [...value];
    [v[i], v[i + d]] = [v[i + d], v[i]];
    onChange(v);
  };
  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <ol className="divide-y divide-border rounded-lg border border-border">
          {value.map((id, i) => {
            const a = byId.get(id);
            return (
              <li key={id} className="flex items-center gap-2 px-2.5 py-1.5 text-[13px]">
                {ordered && <span className="w-5 text-right font-mono text-[11.5px] text-muted-fg">{i + 1}</span>}
                <span className="min-w-0 flex-1 truncate">{a?.display_name ?? "Removed agent"}</span>
                {a?.extension && <span className="font-mono text-[11.5px] text-muted-fg">{a.extension}</span>}
                {ordered && (
                  <>
                    <Button type="button" variant="ghost" size="iconSm" aria-label={`Move ${a?.display_name} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp className="h-4 w-4" /></Button>
                    <Button type="button" variant="ghost" size="iconSm" aria-label={`Move ${a?.display_name} down`} disabled={i === value.length - 1} onClick={() => move(i, 1)}><ArrowDown className="h-4 w-4" /></Button>
                  </>
                )}
                <Button type="button" variant="ghost" size="iconSm" aria-label={`Remove ${a?.display_name}`} onClick={() => onChange(value.filter((x) => x !== id))}><X className="h-4 w-4" /></Button>
              </li>
            );
          })}
        </ol>
      )}
      {rest.length > 0 && (
        <div className="w-72"><Select value="" placeholder="Add an agent…" onValueChange={(v) => onChange([...value, v])} options={rest.map((a) => ({ value: a.id, label: `${a.display_name}${a.extension ? ` · ${a.extension}` : ""}` }))} /></div>
      )}
      {ordered && value.length > 1 && <p className="text-[12px] text-muted-fg">Calls go to agents in this order. Use the arrows to change it.</p>}
    </div>
  );
}

function QueueDialog({ tid, queue, queues, agents, onClose }: { tid: string; queue: Queue | null; queues: Queue[]; agents: Agent[]; onClose: () => void }) {
  const qc = useQueryClient();
  const skills = useAcd<Skill>(tid, "skills");
  const ivrOn = useServiceAvailable("ivr-studio");
  const prompts = useQuery({ queryKey: ["ivr", tid, "prompts"], enabled: ivrOn, queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts") });
  const promptNames = [...new Set([...(prompts.data?.items ?? []).map((p) => p.name),
    ...[queue?.intro_prompt, queue?.comfort_prompt, queue?.callback_prompt, ...(queue?.comfort_prompts ?? [])].filter((x): x is string => !!x)])].sort();
  const [f, setF] = useState(() => ({
    display_name: queue?.display_name ?? "",
    name: queue?.name ?? "",
    number: queue?.number ?? "",
    channels: queue?.channels ?? (["voice"] as Channel[]),
    strategy: queue?.strategy ?? "longest_idle",
    sla_seconds: queue?.sla_seconds ?? 20,
    sl_goal: queue?.service_level_goal_pct != null ? String(queue.service_level_goal_pct) : "",
    abandon_limit: queue?.abandon_limit_pct != null ? String(queue.abandon_limit_pct) : "",
    ring_timeout_seconds: queue?.ring_timeout_seconds ?? 20,
    wrap_up_seconds: queue?.wrap_up_seconds ?? 10,
    max_wait_seconds: queue?.max_wait_seconds ?? 0,
    auto_answer: queue?.auto_answer ?? false,
    no_answer_away: queue?.no_answer_away ?? true,
    enabled: queue?.enabled ?? true,
    skills: (queue?.skills ?? []).map((s) => ({ name: s.name, level: s.level })),
    members: queue?.members ?? [],
    overflow_type: queue?.overflow?.type ?? NONE,
    overflow_value: queue?.overflow?.value ?? "",
    intro_prompt: queue?.intro_prompt ?? NONE,
    comfort_prompt: queue?.comfort_prompt ?? NONE,
    comfort_interval_seconds: queue?.comfort_interval_seconds ?? 30,
    comfort_prompts: queue?.comfort_prompts ?? [],
    ...announceDefaults(queue),
    prompt_language: queue?.prompt_language ?? "en",
    recording: (queue?.recording ?? "policy") as Recording,
    opt_out_digit: queue?.opt_out_digit ?? "3",
    supervisors: (queue?.supervisor_extensions ?? []).join(", "),
    emails: (queue?.notify_emails ?? []).join(", "),
    notify_supervisors: queue?.notify_supervisors ?? true,
    notify_lost_calls: queue?.notify_lost_calls ?? false,
    notify_sla_breach: queue?.notify_sla_breach ?? false,
    notify_callbacks: (queue?.notify_callbacks ?? "off") as NotifyCallbacks,
    notify_voicemail: (queue?.notify_voicemail ?? "off") as NotifyVoicemail,
    callback_enabled: queue?.callback_enabled ?? false,
    callback_digit: queue?.callback_digit ?? "2",
    callback_prompt: queue?.callback_prompt ?? NONE,
    callback_max_attempts: queue?.callback_max_attempts ?? 3,
    callback_retry_seconds: queue?.callback_retry_seconds ?? 120,
    chat_assignment: (queue?.chat_assignment ?? "acd") as ChatAssignment,
    predictive_mode: queue?.predictive_mode ?? "off",
    predictive_goal: queue?.predictive_goal ?? "resolution",
    predictive_control_pct: queue?.predictive_control_pct ?? 20,
  }));
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));
  // Predictive routing chooses between free agents: calls only, and not when all of them ring.
  const canPredict = f.channels.includes("voice") && f.strategy !== "ring_all";
  // Suggest the internal name from the display name for new queues.
  useEffect(() => {
    if (!queue) set("name", f.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+/, "").replace(/_+$/, "").slice(0, 40));
  }, [f.display_name]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => {
      const { overflow_type, overflow_value, supervisors, emails, sl_goal, abandon_limit, ...rest0 } = f;
      const pct = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));
      const body = {
        ...rest0,
        service_level_goal_pct: pct(sl_goal),
        abandon_limit_pct: pct(abandon_limit),
        supervisor_extensions: splitList(supervisors),
        notify_emails: splitList(emails),
        callback_prompt: f.callback_prompt === NONE ? "" : f.callback_prompt,
        notify_sla_breach: f.sla_seconds > 0 && f.notify_sla_breach,
        predictive_mode: canPredict ? f.predictive_mode : "off",
        number: f.channels.includes("voice") ? f.number : "",
        overflow: overflow_type === NONE ? null : { type: overflow_type, value: overflow_type === "hangup" ? "" : overflow_value },
        intro_prompt: f.intro_prompt === NONE ? "" : f.intro_prompt,
        comfort_prompt: f.comfort_prompt === NONE ? "" : f.comfort_prompt,
        comfort_prompts: f.comfort_prompt === NONE ? [] : f.comfort_prompts,
      };
      if (queue) {
        const { name: _n, ...rest } = body;
        return svc<Queue>("acd", `tenants/${tid}/queues/${queue.id}`, { method: "PATCH", body: rest });
      }
      return svc<Queue>("acd", `tenants/${tid}/queues`, { method: "POST", body });
    },
    onSuccess: () => { toast.success(queue ? "Queue saved" : "Queue created"); qc.invalidateQueries({ queryKey: ["acd", tid] }); onClose(); },
  });
  const err = save.error;

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={queue ? `Edit ${queue.display_name || queue.name}` : "New queue"}
      description="Changes apply to the next caller; people already waiting keep their place."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="queue-form" type="submit" loading={save.isPending}>{queue ? "Save" : "Create queue"}</Button></>}
    >
      <form id="queue-form" className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={fe(err, "display_name")}><Input value={f.display_name} onChange={(e) => set("display_name", e.target.value)} placeholder="Billing support" autoFocus required /></Field>
          <Field label="Internal name" hint="Used by IVR flows. Lower case, no spaces." error={fe(err, "name")}><Input value={f.name} onChange={(e) => set("name", e.target.value)} disabled={!!queue} className="font-mono" required /></Field>
        </div>
        <Field label="Channels" error={fe(err, "channels")}>
          <div className="flex flex-wrap gap-2">
            {CHANNELS.map((c) => {
              const on = f.channels.includes(c.id);
              return (
                <button key={c.id} type="button" aria-pressed={on} onClick={() => set("channels", on ? f.channels.filter((x) => x !== c.id) : [...f.channels, c.id])} className={cn("rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
                  {c.label}
                </button>
              );
            })}
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-3">
          {f.channels.includes("voice") && <Field label="Queue number" hint="8000 to 8099" error={fe(err, "number")}><Input value={f.number} onChange={(e) => set("number", e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="8001" className="font-mono" /></Field>}
          <Field label="Who gets the next call"><Select value={f.strategy} onValueChange={(v) => set("strategy", v)} options={STRATEGIES} /></Field>
          <NumberField label="Service level time" value={f.sla_seconds} onChange={(n) => set("sla_seconds", n)} min={0} max={3600} suffix="sec" hint="Answer within this time. 0 = no service level" error={fe(err, "sla_seconds")} />
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Service level goal" hint={f.sla_seconds > 0 ? `Share to answer within ${f.sla_seconds} sec. Empty = no goal (80% shows as a reference)` : "Set a service level time first"} error={fe(err, "service_level_goal_pct")}>
            <div className="relative">
              <Input inputMode="decimal" value={f.sl_goal} onChange={(e) => set("sl_goal", e.target.value.replace(/[^0-9.,]/g, "").slice(0, 6))} placeholder="80" disabled={!(f.sla_seconds > 0)} className="pr-10" aria-label="Service level goal in percent" />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-muted-fg">%</span>
            </div>
          </Field>
          <Field label="Abandon limit" hint="Most callers who may hang up waiting. Empty = no limit" error={fe(err, "abandon_limit_pct")}>
            <div className="relative">
              <Input inputMode="decimal" value={f.abandon_limit} onChange={(e) => set("abandon_limit", e.target.value.replace(/[^0-9.,]/g, "").slice(0, 6))} placeholder="5" className="pr-10" aria-label="Abandon limit in percent" />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-muted-fg">%</span>
            </div>
          </Field>
          <p className="self-end pb-1 text-[12.5px] text-muted-fg sm:pb-6">Supervisors see the queue flagged on the wallboard and in Analytics when it misses either target (from 10 contacts a day).</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberField label={f.strategy === "ring_all" ? "Ring the agents for" : "Ring each agent for"} value={f.ring_timeout_seconds} onChange={(n) => set("ring_timeout_seconds", n)} min={5} max={120} suffix="sec" error={fe(err, "ring_timeout_seconds")} />
          <NumberField label="Wrap-up time" value={f.wrap_up_seconds} onChange={(n) => set("wrap_up_seconds", n)} min={0} max={3600} suffix="sec" error={fe(err, "wrap_up_seconds")} />
          <NumberField label="Longest wait" value={f.max_wait_seconds} onChange={(n) => set("max_wait_seconds", n)} min={0} max={86400} suffix="sec" hint="0 = no limit" error={fe(err, "max_wait_seconds")} />
        </div>
        {f.channels.includes("voice") && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="After the longest wait, send callers to" error={fe(err, "overflow.type")}>
              <Select value={f.overflow_type} onValueChange={(v) => setF((p) => ({ ...p, overflow_type: v, overflow_value: "" }))} options={OVERFLOW_TYPES} />
            </Field>
            {(f.overflow_type === "extension" || f.overflow_type === "voicemail") && (
              <Field label={f.overflow_type === "extension" ? "Extension" : "Voicemail of extension"} error={fe(err, "overflow.value")}>
                <Input value={f.overflow_value} onChange={(e) => set("overflow_value", e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="1005" className="font-mono" />
              </Field>
            )}
            {f.overflow_type === "queue" && (
              <Field label="Queue" error={fe(err, "overflow.value")}>
                <Select value={f.overflow_value} placeholder="Pick a queue" onValueChange={(v) => set("overflow_value", v)} options={queues.filter((x) => x.id !== queue?.id).map((x) => ({ value: x.id, label: `${x.display_name || x.name}${x.number ? ` · ${x.number}` : ""}` }))} />
              </Field>
            )}
          </div>
        )}
        <Field label="Agents in this queue" error={fe(err, "members")}>
          <MemberList value={f.members} onChange={(v) => set("members", v)} agents={agents} ordered={ORDERED.has(f.strategy)} />
        </Field>
        {canPredict && <PredictiveRouting tid={tid} queueId={queue?.id} value={f} onChange={(v) => setF((p) => ({ ...p, ...v }))} error={err} />}
        {f.channels.includes("voice") && (
          <div className="space-y-4 rounded-lg border border-border p-4">
            <div className="text-[13px] font-medium">What callers hear while they wait</div>
            <QueueAnnouncements value={f} onChange={(v) => setF((p) => ({ ...p, ...announceDefaults(v) }))} error={fe(err, "announce_interval_seconds")} />
            {ivrOn && promptNames.length === 0 && !prompts.isLoading && <p className="text-[12.5px] text-muted-fg">Upload recordings on the IVR page (Recordings) to use them here. Callers hear hold music meanwhile.</p>}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Intro, played once" error={fe(err, "intro_prompt")}>
                <Select value={f.intro_prompt} onValueChange={(v) => set("intro_prompt", v)} options={[{ value: NONE, label: "None" }, ...promptNames.map((n) => ({ value: n, label: n }))]} />
              </Field>
              <Field label="Comfort message, repeated" error={fe(err, "comfort_prompt")}>
                <Select value={f.comfort_prompt} onValueChange={(v) => set("comfort_prompt", v)} options={[{ value: NONE, label: "None" }, ...promptNames.map((n) => ({ value: n, label: n }))]} />
              </Field>
            </div>
            {f.comfort_prompt !== NONE && <MoreComfort value={f.comfort_prompts} onChange={(v) => set("comfort_prompts", v)} names={promptNames.filter((n) => n !== f.comfort_prompt)} error={fe(err, "comfort_prompts")} />}
            <div className="grid gap-4 sm:grid-cols-2">
              <NumberField label="Repeat the comfort message every" value={f.comfort_interval_seconds} onChange={(n) => set("comfort_interval_seconds", n)} min={0} max={3600} suffix="sec" hint="0 = play it once" error={fe(err, "comfort_interval_seconds")} />
              <Field label="Recording language when the caller's has none" hint="For example en or ar." error={fe(err, "prompt_language")}>
                <Input value={f.prompt_language} onChange={(e) => set("prompt_language", e.target.value.trim().slice(0, 12))} className="font-mono" />
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Call recording" error={fe(err, "recording")}>
                <Select value={f.recording} onValueChange={(v) => set("recording", v as Recording)} options={RECORDING} />
              </Field>
              {f.recording === "opt_out" && (
                <Field label="Opt-out key" hint="Say it in the intro, e.g. 'press 3 if you do not want this call recorded'." error={fe(err, "opt_out_digit")}>
                  <Input value={f.opt_out_digit} onChange={(e) => set("opt_out_digit", e.target.value.replace(/\D/g, "").slice(-1))} className="font-mono" />
                </Field>
              )}
            </div>
          </div>
        )}
        {f.channels.includes("voice") && (
          <div className="space-y-4 rounded-lg border border-border p-4">
            <label className="flex items-start justify-between gap-4">
              <span><span className="block text-[13px] font-medium">Let callers ask for a callback</span><span className="block text-[12px] text-muted-fg">The caller presses a key, hangs up and keeps their place. When it is their turn the agent's phone rings first, then the caller is dialled.</span></span>
              <Switch checked={f.callback_enabled} onCheckedChange={(v) => set("callback_enabled", v)} />
            </label>
            {f.callback_enabled && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Callback key" hint={f.recording === "opt_out" ? `Must differ from the opt-out key (${f.opt_out_digit}).` : "Say it in the intro or comfort message."} error={fe(err, "callback_digit")}>
                  <Input value={f.callback_digit} onChange={(e) => set("callback_digit", e.target.value.replace(/\D/g, "").slice(-1))} className="font-mono" />
                </Field>
                <Field label="Confirmation played after the key" error={fe(err, "callback_prompt")}>
                  <Select value={f.callback_prompt} onValueChange={(v) => set("callback_prompt", v)} options={[{ value: NONE, label: "None (a short tone)" }, ...promptNames.map((n) => ({ value: n, label: n }))]} />
                </Field>
                <NumberField label="Tries to reach the caller" value={f.callback_max_attempts} onChange={(n) => set("callback_max_attempts", n)} min={1} max={10} error={fe(err, "callback_max_attempts")} />
                <NumberField label="Wait between tries" value={f.callback_retry_seconds} onChange={(n) => set("callback_retry_seconds", n)} min={30} max={3600} suffix="sec" error={fe(err, "callback_retry_seconds")} />
              </div>
            )}
          </div>
        )}
        {f.channels.some((c) => c !== "voice") && (
          <Field label="Who gets new chats and messages" hint="First to accept suits small teams that watch the inbox together. Agents' chat capacity still applies." error={fe(err, "chat_assignment")}>
            <Select value={f.chat_assignment} onValueChange={(v) => set("chat_assignment", v as ChatAssignment)} options={CHAT_ASSIGNMENT} />
          </Field>
        )}
        <div className="space-y-4 rounded-lg border border-border p-4">
          <div>
            <div className="text-[13px] font-medium">Supervisors and notifications</div>
            <p className="text-[12px] text-muted-fg">E-mail goes out only when the administrator has turned on queue e-mail on the appliance. Notices never include call audio unless you choose to attach voicemails.</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Supervisor extensions" hint="Up to 20, separated by commas. Each gets notices at the e-mail on their user." error={fe(err, "supervisor_extensions")}>
              <Input value={f.supervisors} onChange={(e) => set("supervisors", e.target.value.replace(/[^0-9,\s]/g, ""))} placeholder="1001, 1002" className="font-mono" />
            </Field>
            <Field label="Also notify these e-mail addresses" hint="Up to 20, separated by commas." error={fe(err, "notify_emails")}>
              <Input value={f.emails} onChange={(e) => set("emails", e.target.value)} placeholder="team@example.com" />
            </Field>
          </div>
          <div className="space-y-3">
            {([
              ["notify_supervisors", "Send notices to the supervisors", "Off: only the addresses above get them.", false],
              ["notify_lost_calls", "Lost calls", "A caller hung up before an agent answered (short abandons are ignored).", !f.channels.includes("voice")],
              ["notify_sla_breach", "Service level missed", f.sla_seconds > 0 ? `Someone waited longer than ${f.sla_seconds} seconds.` : "Set a service level target above to use this.", !(f.sla_seconds > 0)],
            ] as const).map(([k, label, hint, disabled]) => (
              <label key={k} className={cn("flex items-start justify-between gap-4", disabled && "opacity-60")}>
                <span><span className="block text-[13px] font-medium">{label}</span><span className="block text-[12px] text-muted-fg">{hint}</span></span>
                <Switch checked={f[k] && !disabled} disabled={disabled} onCheckedChange={(v) => set(k, v)} />
              </label>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {f.callback_enabled && f.channels.includes("voice") && (
              <Field label="Callbacks" error={fe(err, "notify_callbacks")}>
                <Select value={f.notify_callbacks} onValueChange={(v) => set("notify_callbacks", v as NotifyCallbacks)} options={NOTIFY_CALLBACKS} />
              </Field>
            )}
            {f.channels.includes("voice") && (
              <Field label="Voicemails left in this queue" hint={f.overflow_type === "voicemail" ? "A recording is deleted only after every recipient's mail server accepted it." : "Applies when callers are sent to a voicemail box after the longest wait."} error={fe(err, "notify_voicemail")}>
                <Select value={f.notify_voicemail} onValueChange={(v) => set("notify_voicemail", v as NotifyVoicemail)} options={NOTIFY_VOICEMAIL} />
              </Field>
            )}
          </div>
        </div>
        <Field label="Required skills">
          <SkillRows value={f.skills} onChange={(v) => set("skills", v)} skills={skills.data?.items ?? []} hint="Only agents with each skill at this level or higher get these callers." />
        </Field>
        <div className="space-y-3 rounded-lg border border-border p-4">
          {([
            ["enabled", "Taking calls", "Paused queues send new callers to their overflow or a 'not available' message."],
            ["no_answer_away", "Set agents to Away when they miss a call", "So the next caller isn't offered to someone who isn't there."],
            ["auto_answer", "Answer automatically on the agent's phone", "For outbound campaign queues."],
          ] as const).map(([k, label, hint]) => (
            <label key={k} className="flex items-start justify-between gap-4">
              <span><span className="block text-[13px] font-medium">{label}</span><span className="block text-[12px] text-muted-fg">{hint}</span></span>
              <Switch checked={f[k]} onCheckedChange={(v) => set(k, v)} />
            </label>
          ))}
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Agents

function AgentsTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const agents = useAcd<Agent>(tid, "agents");
  const [editing, setEditing] = useState<Agent | "new" | null>(null);
  const [deleting, setDeleting] = useState<Agent | null>(null);
  const remove = useMutation({
    mutationFn: (a: Agent) => svc("acd", `tenants/${tid}/agents/${a.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Agent removed"); setDeleting(null); qc.invalidateQueries({ queryKey: ["acd", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = agents.data?.items ?? [];
  return (
    <>
      <TableCard
        loading={agents.isLoading}
        toolbar={<><span className="text-[13px] text-muted-fg">{items.length} agents</span>{canEdit && <Button className="ml-auto" size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />Add agent</Button>}</>}
        empty={items.length === 0 ? (
          <EmptyState icon={<Headset />} title="No agents yet" description="An agent is a person who answers queue calls or chats. Pick their extension and they are ready." action={canEdit && <Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />Add agent</Button>} />
        ) : null}
      >
        <Table>
          <thead><tr><Th>Agent</Th><Th>Extension</Th><Th>Skills</Th><Th>Takes at once</Th><Th>Now</Th>{canEdit && <Th className="w-12" />}</tr></thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id} className={cn("hover:bg-subtle/60", !a.enabled && "opacity-60")}>
                <Td><span className="inline-flex items-center gap-2"><Avatar name={a.display_name} size={26} /><span className="font-medium">{a.display_name}</span>{!a.enabled && <Badge>Disabled</Badge>}</span></Td>
                <Td className="font-mono">{a.extension ?? <span className="font-sans text-muted-fg">No phone</span>}</Td>
                <Td className="text-[12.5px]">{a.skills.length ? a.skills.map((s) => `${s.name} ${s.level}`).join(", ") : <span className="text-muted-fg">None</span>}</Td>
                <Td className="text-[12.5px] text-muted-fg">{capacityText(a.capacity)}</Td>
                <Td>{a.live ? <StateChip state={agentState(a.live.state)} reason={a.live.reason} /> : <span className="text-muted-fg">–</span>}</Td>
                {canEdit && <Td><RowMenu label={a.display_name} onEdit={() => setEditing(a)} onDelete={() => setDeleting(a)} /></Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {editing && <AgentDialog tid={tid} agent={editing === "new" ? null : editing} taken={items.map((a) => a.extension).filter(Boolean) as string[]} onClose={() => setEditing(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Remove ${deleting?.display_name} as an agent?`}
        description="They stop getting queue calls and chats. Their extension and login stay as they are."
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        busy={remove.isPending}
      />
    </>
  );
}

const NOBODY = "__nobody";

function AgentDialog({ tid, agent, taken, onClose }: { tid: string; agent: Agent | null; taken: string[]; onClose: () => void }) {
  const qc = useQueryClient();
  const skills = useAcd<Skill>(tid, "skills");
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const users = useQuery({ queryKey: ["users", tid], queryFn: () => api<Page<WebUser>>(`/tenants/${tid}/users`) });
  // An agent with a phone is set up by its extension alone: whoever is linked
  // to that extension signs in as the agent. Only agents without a phone
  // (chat, WhatsApp and email) are given a user directly.
  const [noPhone, setNoPhone] = useState(() => !!agent && !agent.extension);
  const [f, setF] = useState(() => ({
    extension: agent?.extension ?? "",
    user_id: agent?.user_id ?? "",
    link_user: NOBODY, // user to link to a free extension, on save
    display_name: agent?.display_name ?? "",
    enabled: agent?.enabled ?? true,
    skills: (agent?.skills ?? []).map((s) => ({ name: s.name, level: s.level })),
    capacity: { ...DEFAULT_CAPACITY, ...agent?.capacity },
  }));
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));
  const allUsers = (users.data?.items ?? []).filter((u) => !u.disabled);
  const ext = exts.data?.items.find((x) => x.extension === f.extension);
  const extOptions = useMemo(
    () => (exts.data?.items ?? []).filter((e) => !taken.includes(e.extension)).map((e) => ({
      value: e.extension,
      label: `${e.extension} · ${e.display_name || e.user_name || "No name"}${e.user_name ? "" : " (no user)"}`,
    })),
    [exts.data, taken],
  );
  const userName = (id: string | null | undefined) => {
    const u = allUsers.find((x) => x.id === id);
    return u ? `${u.display_name} (${u.email})` : null;
  };

  function pickExtension(v: string) {
    const e = exts.data?.items.find((x) => x.extension === v);
    setF((p) => ({ ...p, extension: v, link_user: NOBODY, display_name: e?.display_name || e?.user_name || "" }));
  }
  function pickUser(v: string) {
    const u = allUsers.find((x) => x.id === v);
    setF((p) => ({ ...p, user_id: v, display_name: p.display_name || u?.display_name || "" }));
  }

  const save = useMutation({
    mutationFn: async () => {
      if (!agent && !noPhone && !f.extension) throw new ApiError(422, "invalid", "Pick an extension", undefined, [{ field: "extension", message: "Pick the agent's extension" }]);
      if (noPhone && !f.user_id) throw new ApiError(422, "invalid", "Pick a user", undefined, [{ field: "user_id", message: "Pick who signs in as this agent" }]);
      // Link the chosen user to a free extension first, so the agent picks it up.
      if (!agent && !noPhone && ext && !ext.user_id && f.link_user !== NOBODY) {
        await api(`/tenants/${tid}/users/${f.link_user}`, { method: "PATCH", body: { sip_subscriber_id: ext.id } });
        qc.invalidateQueries({ queryKey: ["users", tid] });
        qc.invalidateQueries({ queryKey: ["extensions", tid] });
      }
      const body: Record<string, unknown> = { display_name: f.display_name || undefined, enabled: f.enabled, skills: f.skills, capacity: f.capacity };
      if (noPhone) body.user_id = f.user_id;
      if (!agent && !noPhone) body.extension = f.extension;
      return agent
        ? svc("acd", `tenants/${tid}/agents/${agent.id}`, { method: "PATCH", body })
        : svc("acd", `tenants/${tid}/agents`, { method: "POST", body });
    },
    onSuccess: () => { toast.success(agent ? "Agent saved" : "Agent added"); qc.invalidateQueries({ queryKey: ["acd", tid] }); onClose(); },
  });
  const err = save.error;
  const cap = (k: keyof Capacity, label: string, max: number) => (
    <NumberField label={label} value={f.capacity[k]} onChange={(n) => set("capacity", { ...f.capacity, [k]: n })} min={0} max={max} error={fe(err, `capacity.${k}`)} />
  );
  // Who signs in as this agent, for a phone agent.
  const signsInAs = agent ? userName(agent.user_id) : ext?.user_id ? `${ext.user_name ?? "A user"}${ext.user_email ? ` (${ext.user_email})` : ""}` : null;
  const freeUsers = allUsers.filter((u) => !u.extension);

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={agent ? `Edit ${agent.display_name}` : "Add an agent"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="agent-form" type="submit" loading={save.isPending}>{agent ? "Save" : "Add agent"}</Button></>}
    >
      <form id="agent-form" className="space-y-5" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        {noPhone ? (
          <Field label="User" hint="The person who signs in and takes chats, WhatsApp and email as this agent." error={fe(err, "user_id")}>
            <Select value={f.user_id} onValueChange={pickUser} placeholder="Pick a user" options={allUsers.map((u) => ({ value: u.id, label: `${u.display_name} · ${u.email}` }))} />
          </Field>
        ) : (
          <div className="space-y-2">
            <Field label="Extension" hint={agent ? "To change the phone, remove the agent and add them again." : undefined} error={fe(err, "extension")}>
              {agent ? <Input value={agent.extension ?? ""} disabled className="font-mono" /> : <Select value={f.extension} onValueChange={pickExtension} placeholder="Pick an extension" options={extOptions} />}
            </Field>
            {signsInAs && <p className="text-[12.5px] text-muted-fg">Signs in to the agent desktop as <span className="font-medium text-fg">{signsInAs}</span>, the user of this extension.</p>}
            {!signsInAs && (agent || ext) && (
              <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-[12.5px]">
                <p>Nobody uses extension {agent?.extension ?? ext?.extension} yet. The agent can answer queue calls on its phone, but needs a user to sign in to the agent desktop and take chats.</p>
                {!agent && (
                  <Field label="Link a user to this extension">
                    <Select value={f.link_user} onValueChange={(v) => set("link_user", v)} options={[{ value: NOBODY, label: "Not now" }, ...freeUsers.map((u) => ({ value: u.id, label: `${u.display_name} · ${u.email}` }))]} />
                  </Field>
                )}
                {agent && <p className="text-muted-fg">Link a user to the extension on the Users page.</p>}
              </div>
            )}
          </div>
        )}
        <Field label="Name" hint={noPhone ? "Shown to supervisors and in reports." : "Filled from the extension. Change it if you like."} error={fe(err, "display_name")}>
          <Input value={f.display_name} onChange={(e) => set("display_name", e.target.value)} />
        </Field>
        <Field label="Skills"><SkillRows value={f.skills} onChange={(v) => set("skills", v)} skills={skills.data?.items ?? []} hint="Levels from 1 (basic) to 5 (expert). Queues can require a minimum level." /></Field>
        <div>
          <div className="mb-2 text-[13px] font-medium">Contacts at the same time</div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">{!noPhone && cap("voice", "Calls", 1)}{ALL_CHANNELS.filter((k) => k !== "voice").map((k) => <div key={k}>{cap(k, k === "chat" ? "Web chats" : k === "email" ? "Emails" : CHANNEL_LABEL[k], 50)}</div>)}</div>
          <p className="mt-1.5 text-[12px] text-muted-fg">0 means this agent never gets that channel.</p>
        </div>
        <label className="flex items-center justify-between rounded-lg border border-border p-4">
          <span><span className="block text-[13px] font-medium">Active</span><span className="block text-[12px] text-muted-fg">Disabled agents get no queue calls or chats.</span></span>
          <Switch checked={f.enabled} onCheckedChange={(v) => set("enabled", v)} />
        </label>
        {!agent && (
          <button type="button" className="text-[12.5px] font-medium text-primary hover:underline" onClick={() => { setNoPhone(!noPhone); setF((p) => ({ ...p, extension: "", user_id: "", link_user: NOBODY, display_name: "" })); }}>
            {noPhone ? "Back to an agent with a phone" : "Agent without a phone (messaging and email only)"}
          </button>
        )}
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Skills

function SkillsTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const skills = useAcd<Skill>(tid, "skills");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [deleting, setDeleting] = useState<Skill | null>(null);
  const create = useMutation({
    mutationFn: () => svc("acd", `tenants/${tid}/skills`, { method: "POST", body: { name, ...(description ? { description } : {}) } }),
    onSuccess: () => { toast.success(`Skill ${name} added`); setName(""); setDescription(""); qc.invalidateQueries({ queryKey: ["acd", tid] }); },
  });
  const remove = useMutation({
    mutationFn: (s: Skill) => svc("acd", `tenants/${tid}/skills/${s.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Skill deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["acd", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = skills.data?.items ?? [];
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
      <TableCard
        loading={skills.isLoading}
        empty={items.length === 0 ? <EmptyState icon={<Sparkles />} title="No skills yet" description="Skills such as lang_ar or billing route callers to agents who can help them." /> : null}
      >
        <Table>
          <thead><tr><Th>Skill</Th><Th>Description</Th>{canEdit && <Th className="w-12" />}</tr></thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id} className="hover:bg-subtle/60">
                <Td className="font-mono font-medium">{s.name}</Td>
                <Td className="text-muted-fg">{s.description ?? "–"}</Td>
                {canEdit && <Td><Button variant="ghost" size="iconSm" aria-label={`Delete ${s.name}`} onClick={() => setDeleting(s)}><Trash2 className="h-4 w-4" /></Button></Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {canEdit && (
        <Card className="h-fit p-5">
          <h3 className="text-[14px] font-semibold">New skill</h3>
          <form className="mt-3 space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
            <Field label="Name" hint="Lower case, e.g. lang_ar, billing, vip" error={fe(create.error, "name") ?? (create.error && !(create.error instanceof ApiError && create.error.errors.length) ? errorText(create.error) : undefined)}>
              <Input value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_"))} className="font-mono" required />
            </Field>
            <Field label="Description"><Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Speaks Arabic" /></Field>
            <Button type="submit" className="w-full" loading={create.isPending} disabled={!name}><Plus className="h-4 w-4" />Add skill</Button>
          </form>
        </Card>
      )}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete skill ${deleting?.name}?`}
        description="It is removed from every agent and queue that uses it."
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        busy={remove.isPending}
      />
    </div>
  );
}
