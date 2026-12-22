import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, Circle, CircleAlert, Flag, GraduationCap, Headphones, MessageSquareText, Plus, Scissors, Share2, Sparkles, Trash2, X } from "lucide-react";
import { api, del, errorText, patch, post, ApiError } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/cn";
import { FeedbackDialog, FeedbackList } from "@/components/CoachingFeedback";
import { RecordingPlayer } from "@/components/RecordingPlayer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { Switch } from "@/components/ui/switch";

/**
 * Coaching (build plan P2-17) on the Quality page. Supervisors see moments flagged from scored calls, cut a clip
 * around one, share it with a team lead or the agent, send written feedback, and assign a plan of steps. When an
 * administrator switches it on, the AI adds moments of its own, always with the words they are about (ADR 0060).
 * Agents see the clips of their
 * own calls and clips shared with them, and work through their plans. A clip plays only its own part of the call.
 */

interface Moment {
  id: string; call_id: string; agent_extension: string | null; agent_user_id: string | null; agent_name: string | null; kind: "auto_fail" | "missed" | "manual" | "improve" | "praise";
  source: "evaluation" | "manual" | "ai"; title: string; detail: string | null; quote: string | null; suggestion: string | null; at_ms: number | null; score_pct: number | null; status: string; occurred_at: string; clip_id: string | null; recorded: boolean;
}
interface Clip {
  id: string; call_id: string; moment_id: string | null; agent_extension: string | null; agent_user_id: string | null; agent_name: string | null; title: string;
  note: string | null; start_ms: number; end_ms: number; created_by_name: string | null; created_at: string; about_me: boolean;
  shared_with: Array<{ user_id: string; name: string | null; shared_at: string }>;
}
interface PlanItem { id: string; position: number; kind: "clip" | "task"; clip_id: string | null; text: string; done_at: string | null }
interface Plan {
  id: string; agent_user_id: string; agent_name: string | null; title: string; goal: string | null; status: "active" | "completed" | "cancelled";
  due_on: string | null; created_by_name: string | null; created_at: string; items: PlanItem[];
}
interface Person { id: string; name: string; roles: string[]; extension: string | null }

const base = (tid: string) => `/tenants/${tid}/coaching`;
const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const span = (c: { start_ms: number; end_ms: number }) => `${clock(c.start_ms)}–${clock(c.end_ms)}`;

export function Coaching({ tid, coach }: { tid: string; coach: boolean }) {
  return (
    <div className="space-y-5" data-testid="coaching">
      {coach && <Moments tid={tid} />}
      <FeedbackList tid={tid} coach={coach} />
      <Clips tid={tid} coach={coach} />
      <Plans tid={tid} coach={coach} />
    </div>
  );
}

// ---------- moments ----------

function Moments({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["coaching", tid, "moments"], queryFn: () => api<{ items: Moment[] }>(`${base(tid)}/moments`) });
  const [clipFrom, setClipFrom] = useState<Moment | null>(null);
  const [writeFrom, setWriteFrom] = useState<Moment | null>(null);
  const dismiss = useMutation({
    mutationFn: (id: string) => post(`${base(tid)}/moments/${id}/dismiss`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["coaching", tid] }),
    onError: (e) => toast.error(errorText(e)),
  });
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><Flag className="h-4 w-4 text-warning" aria-hidden />Coaching moments</span>}
        description="From calls of the last 30 days: auto-fails and criteria the agent missed, and what the AI found when that is on. You decide what to do with each one." />
      <AiSwitch tid={tid} />
      <div className="px-5 pb-4 pt-3">
        {q.isLoading ? <Skeleton className="h-16" /> : items.length === 0 ? (
          <EmptyState title="No open moments" description="Calls that fail the scorecard, miss a criterion, or that the AI found something in show up here." />
        ) : (
          <ul className="divide-y divide-border/70" data-testid="moments">
            {items.map((m) => (
              <li key={m.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3 text-[13px]" data-testid="moment">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2">
                    <b className="font-medium">{m.title}</b>
                    {m.kind === "auto_fail" ? <Badge><CircleAlert className="h-3 w-3 text-danger" aria-hidden />Auto-fail</Badge>
                      : m.kind === "praise" ? <Badge tone="success">Done well</Badge>
                      : m.kind === "improve" ? <Badge tone="warning">To improve</Badge>
                      : m.kind === "manual" ? null : <Badge tone="warning">Missed</Badge>}
                    {m.source === "ai" && <Badge><Sparkles className="h-3 w-3" aria-hidden />Found by AI</Badge>}
                    {m.score_pct != null && <span className="tabular text-muted-fg">{Math.round(m.score_pct)}%</span>}
                  </p>
                  <p className="text-[12.5px] text-muted-fg">
                    {m.agent_name ?? (m.agent_extension ? `Extension ${m.agent_extension}` : "Unknown agent")} · {dateTime(m.occurred_at)}
                    {m.at_ms != null && <> · at {clock(m.at_ms)}</>}
                  </p>
                  {m.detail && <p className="mt-0.5 text-[12.5px] text-fg/80" dir="auto">{m.detail}</p>}
                  {m.source === "ai" && m.quote && <q className="mt-0.5 block w-fit text-[12.5px] text-muted-fg" dir="auto">{m.quote}</q>}
                </div>
                <div className="flex flex-wrap gap-2">
                  {m.agent_user_id && <Button size="sm" onClick={() => setWriteFrom(m)} aria-label={`Write feedback: ${m.title}, ${m.agent_name ?? "agent"}`}>
                    <MessageSquareText className="h-3.5 w-3.5" />Write feedback</Button>}
                  <Button size="sm" variant="secondary" onClick={() => setClipFrom(m)} disabled={!m.recorded} title={m.recorded ? undefined : "This call has no recording"}
                    aria-label={`Make a clip: ${m.title}, ${m.agent_name ?? "agent"}`}><Scissors className="h-3.5 w-3.5" />Make a clip</Button>
                  <Button size="sm" variant="ghost" onClick={() => dismiss.mutate(m.id)} aria-label={`Dismiss: ${m.title}, ${m.agent_name ?? "agent"}`}>
                    <X className="h-3.5 w-3.5" />Dismiss</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {clipFrom && <ClipDialog tid={tid} moment={clipFrom} onClose={() => setClipFrom(null)} />}
      {writeFrom && <FeedbackDialog tid={tid} moment={writeFrom} open={items} onClose={() => setWriteFrom(null)} />}
    </Card>
  );
}

/** Whether the AI reads finished calls for moments: everyone sees it, administrators change it. */
function AiSwitch({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const key = ["coaching", tid, "settings"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ ai_moments: boolean; can_change: boolean }>(`${base(tid)}/settings`) });
  const save = useMutation({
    mutationFn: (ai_moments: boolean) => api<{ ai_moments: boolean; can_change: boolean }>(`${base(tid)}/settings`, { method: "PUT", body: { ai_moments } }),
    onSuccess: (r) => { qc.setQueryData(key, r); toast.success(r.ai_moments ? "The AI looks for moments in new calls from now on" : "The AI no longer looks for moments"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (!q.data) return null;
  return (
    <div className="mx-5 mt-3 flex items-start justify-between gap-4 rounded-xl bg-subtle px-4 py-3">
      <label htmlFor="coach-ai" className="text-[13px]">
        <span className="font-medium">Let the AI look for moments in finished calls</span>
        <span className="block text-[12.5px] text-muted-fg">
          {q.data.can_change ? "It reads the transcript, picks at most four moments and shows the exact words. It judges words only, never feelings or voice. It uses one more AI request for each call."
            : q.data.ai_moments ? "Your administrator switched this on. It judges words only, never feelings or voice." : "This is off. An administrator can switch it on."}
        </span>
      </label>
      <Switch id="coach-ai" checked={q.data.ai_moments} disabled={!q.data.can_change || save.isPending} onCheckedChange={(v) => save.mutate(v)} />
    </div>
  );
}

function ClipDialog({ tid, moment, onClose }: { tid: string; moment: Moment; onClose: () => void }) {
  const qc = useQueryClient();
  const at = moment.at_ms ?? 0;
  const [title, setTitle] = useState(moment.title);
  const [note, setNote] = useState("");
  const [start, setStart] = useState(String(Math.max(0, Math.floor(at / 1000) - 10)));
  const [end, setEnd] = useState(String(Math.floor(at / 1000) + 20));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const make = useMutation({
    mutationFn: () => post<Clip>(`${base(tid)}/clips`, {
      call_id: moment.call_id, moment_id: moment.id, title: title.trim(), note: note.trim() || undefined,
      start_ms: Math.round(Number(start) * 1000), end_ms: Math.round(Number(end) * 1000),
    }),
    onSuccess: () => { toast.success("Clip saved"); qc.invalidateQueries({ queryKey: ["coaching", tid] }); onClose(); },
    onError: (e) => {
      if (e instanceof ApiError && e.errors.length) {
        const map: Record<string, string> = {};
        for (const x of e.errors) map[x.field === "start_ms" ? "start" : x.field === "end_ms" ? "end" : x.field] = x.message;
        setErrors(map);
      } else toast.error(errorText(e));
    },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Make a clip"
      description={`${moment.agent_name ?? "The agent"}'s call. Only this part of the recording can be played from the clip.`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={() => make.mutate()} loading={make.isPending} data-testid="clip-save"><Scissors className="h-4 w-4" />Save clip</Button></>}>
      <div className="space-y-4">
        <Field label="Title" htmlFor="clip-title" error={errors.title}><Input id="clip-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From (seconds into the call)" htmlFor="clip-start" error={errors.start}>
            <Input id="clip-start" inputMode="numeric" value={start} onChange={(e) => setStart(e.target.value)} /></Field>
          <Field label="To (seconds)" htmlFor="clip-end" error={errors.end} hint="At most five minutes">
            <Input id="clip-end" inputMode="numeric" value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
        </div>
        <Field label="Note for the agent (optional)" htmlFor="clip-note"><Textarea id="clip-note" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

// ---------- clips ----------

function Clips({ tid, coach }: { tid: string; coach: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["coaching", tid, "clips"], queryFn: () => api<{ items: Clip[] }>(`${base(tid)}/clips`) });
  const [playing, setPlaying] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Clip | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => del(`${base(tid)}/clips/${id}`),
    onSuccess: () => { toast.success("Clip deleted"); qc.invalidateQueries({ queryKey: ["coaching", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><Headphones className="h-4 w-4 text-primary" aria-hidden />{coach ? "Clips" : "Clips for you"}</span>}
        description={coach ? "Parts of calls to learn from. Each plays only for coaches, the agent of the call and the people you share it with."
          : "Parts of your calls your supervisor picked, and clips shared with you."} />
      <div className="px-5 pb-4 pt-3">
        {q.isLoading ? <Skeleton className="h-16" /> : items.length === 0 ? (
          <EmptyState title="No clips yet" description={coach ? "Make a clip from a coaching moment." : "Clips your supervisor shares with you show up here."} />
        ) : (
          <ul className="divide-y divide-border/70" data-testid="clips">
            {items.map((c) => (
              <li key={c.id} className="py-3 text-[13px]" data-testid="clip">
                <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-2"><b className="font-medium">{c.title}</b>
                      {!coach && <Badge>{c.about_me ? "Your call" : "Shared with you"}</Badge>}</p>
                    <p className="text-[12.5px] text-muted-fg">
                      {c.agent_name ?? (c.agent_extension ? `Extension ${c.agent_extension}` : "Agent")} · {span(c)} · {dateTime(c.created_at)}
                      {coach && c.shared_with.length > 0 && <> · shared with {c.shared_with.map((s) => s.name ?? "someone").join(", ")}</>}
                    </p>
                    {c.note && <p className="mt-0.5 text-[12.5px] text-fg/80" dir="auto">{c.note}</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {playing !== c.id && <Button size="sm" variant="secondary" onClick={() => setPlaying(c.id)} aria-label={`Play clip: ${c.title}`}>
                      <Headphones className="h-3.5 w-3.5" />Play</Button>}
                    {coach && <Button size="sm" variant="secondary" onClick={() => setSharing(c)} aria-label={`Share clip: ${c.title}`}><Share2 className="h-3.5 w-3.5" />Share</Button>}
                    {coach && <Button size="sm" variant="ghost" onClick={() => remove.mutate(c.id)} aria-label={`Delete clip: ${c.title}`}><Trash2 className="h-3.5 w-3.5" />Delete</Button>}
                  </div>
                </div>
                {playing === c.id && <div className="mt-2" data-testid="clip-player"><RecordingPlayer src={`/api/v1${base(tid)}/clips/${c.id}/audio`} autoPlay
                  fallbackSeconds={(c.end_ms - c.start_ms) / 1000} /></div>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {sharing && <ShareDialog tid={tid} clip={sharing} onClose={() => setSharing(null)} />}
    </Card>
  );
}

function usePeople(tid: string) {
  return useQuery({ queryKey: ["coaching", tid, "people"], queryFn: () => api<{ items: Person[] }>(`${base(tid)}/people`) });
}
const personLabel = (p: Person) => `${p.name}${p.roles.includes("supervisor") ? " (team lead)" : p.extension ? ` (${p.extension})` : ""}`;

function ShareDialog({ tid, clip, onClose }: { tid: string; clip: Clip; onClose: () => void }) {
  const qc = useQueryClient();
  const people = usePeople(tid);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  const already = new Set(clip.shared_with.map((s) => s.user_id));
  const share = useMutation({
    mutationFn: () => post(`${base(tid)}/clips/${clip.id}/shares`, { user_ids: [...picked], note: note.trim() || undefined }),
    onSuccess: () => { toast.success("Clip shared"); qc.invalidateQueries({ queryKey: ["coaching", tid] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const list = (people.data?.items ?? []).filter((p) => !already.has(p.id));
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Share the clip" description={`“${clip.title}”: the people you pick can play it.`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={() => share.mutate()} disabled={picked.size === 0} loading={share.isPending} data-testid="share-save"><Share2 className="h-4 w-4" />Share</Button></>}>
      <div className="space-y-4">
        <fieldset>
          <legend className="mb-2 text-[13px] font-medium">People</legend>
          <div className="max-h-60 space-y-1 overflow-y-auto rounded-lg border border-border p-2" tabIndex={0} aria-label="People to share with">
            {list.length === 0 && <p className="p-2 text-[12.5px] text-muted-fg">Everyone already has this clip.</p>}
            {list.map((p) => (
              <label key={p.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-subtle">
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.has(p.id)}
                  onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(p.id); else n.delete(p.id); return n; })} />
                {personLabel(p)}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Note (optional)" htmlFor="share-note"><Input id="share-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

// ---------- plans ----------

function Plans({ tid, coach }: { tid: string; coach: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["coaching", tid, "plans"], queryFn: () => api<{ items: Plan[] }>(`${base(tid)}/plans`) });
  const [creating, setCreating] = useState(false);
  const tick = useMutation({
    mutationFn: ({ plan, item, done }: { plan: string; item: string; done: boolean }) => post<Plan>(`${base(tid)}/plans/${plan}/items/${item}`, { done }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["coaching", tid, "plans"] }),
    onError: (e) => toast.error(errorText(e)),
  });
  const close = useMutation({
    mutationFn: ({ plan, status }: { plan: string; status: Plan["status"] }) => patch<Plan>(`${base(tid)}/plans/${plan}`, { status }),
    onSuccess: (p) => { toast.success(p.status === "completed" ? "Plan completed" : "Plan updated"); qc.invalidateQueries({ queryKey: ["coaching", tid, "plans"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><GraduationCap className="h-4 w-4 text-primary" aria-hidden />{coach ? "Coaching plans" : "My coaching plans"}</span>}
        description={coach ? "Steps you assign to an agent, with clips to listen to. The agent ticks them off; you complete the plan." : "Work through the steps; tick each one when you have done it."}
        action={coach ? <Button size="sm" onClick={() => setCreating(true)} data-testid="plan-new"><Plus className="h-3.5 w-3.5" />New plan</Button> : undefined} />
      <div className="px-5 pb-4 pt-3">
        {q.isLoading ? <Skeleton className="h-16" /> : items.length === 0 ? (
          <EmptyState title="No coaching plans" description={coach ? "Assign a plan to an agent, with clips and practice steps." : "Plans your supervisor assigns show up here."} />
        ) : (
          <ul className="space-y-3" data-testid="plans">
            {items.map((p) => {
              const done = p.items.filter((i) => i.done_at).length;
              const active = p.status === "active";
              return (
                <li key={p.id} className="rounded-xl border border-border p-3 text-[13px]" data-testid="plan">
                  <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2"><b className="font-medium">{p.title}</b>
                        <Badge tone={p.status === "completed" ? "success" : "neutral"}>{p.status === "active" ? "Active" : p.status === "completed" ? "Completed" : "Cancelled"}</Badge>
                        <span className="tabular text-muted-fg">{done} of {p.items.length} done</span></p>
                      <p className="text-[12.5px] text-muted-fg">{coach && <>{p.agent_name ?? "Agent"} · </>}{p.due_on ? `Due ${p.due_on}` : "No due date"}{p.created_by_name && <> · by {p.created_by_name}</>}</p>
                      {p.goal && <p className="mt-0.5 text-[12.5px] text-fg/80" dir="auto">{p.goal}</p>}
                    </div>
                    {coach && active && (
                      <div className="flex gap-2">
                        <Button size="sm" variant="secondary" onClick={() => close.mutate({ plan: p.id, status: "completed" })} aria-label={`Complete plan: ${p.title}`}>
                          <CheckCircle2 className="h-3.5 w-3.5" />Complete</Button>
                        <Button size="sm" variant="ghost" onClick={() => close.mutate({ plan: p.id, status: "cancelled" })} aria-label={`Cancel plan: ${p.title}`}>Cancel plan</Button>
                      </div>
                    )}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {p.items.map((i) => (
                      <li key={i.id}>
                        <label className={cn("flex items-start gap-2 rounded-md px-1 py-1", active && "hover:bg-subtle")}>
                          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={!!i.done_at} disabled={!active || tick.isPending}
                            onChange={(e) => tick.mutate({ plan: p.id, item: i.id, done: e.target.checked })} data-testid="plan-step" />
                          <span className={cn(i.done_at && "text-muted-fg line-through")}>
                            {i.kind === "clip" ? <Headphones className="mr-1 inline h-3.5 w-3.5 text-primary" aria-label="Clip:" /> : <Circle className="mr-1 inline h-3 w-3 text-muted-fg" aria-hidden />}
                            {i.text}{i.kind === "clip" && !i.clip_id && <span className="text-muted-fg"> (clip deleted)</span>}
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {creating && <PlanDialog tid={tid} onClose={() => setCreating(false)} />}
    </Card>
  );
}

function PlanDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const qc = useQueryClient();
  const people = usePeople(tid);
  const clips = useQuery({ queryKey: ["coaching", tid, "clips"], queryFn: () => api<{ items: Clip[] }>(`${base(tid)}/clips`) });
  const [agent, setAgent] = useState("");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [due, setDue] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [tasks, setTasks] = useState<string[]>([""]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const agents = (people.data?.items ?? []).filter((p) => p.roles.includes("agent"));
  const agentClips = useMemo(() => (clips.data?.items ?? []).filter((c) => !agent || c.agent_user_id === agent || c.agent_user_id === null), [clips.data, agent]);
  const save = useMutation({
    mutationFn: () => post<Plan>(`${base(tid)}/plans`, {
      agent_user_id: agent, title: title.trim(), goal: goal.trim() || undefined, due_on: due || undefined,
      items: [
        ...picked.map((id) => ({ kind: "clip", clip_id: id, text: `Listen to “${(clips.data?.items ?? []).find((c) => c.id === id)?.title ?? "the clip"}”` })),
        ...tasks.map((t) => t.trim()).filter(Boolean).map((t) => ({ kind: "task", text: t })),
      ],
    }),
    onSuccess: () => { toast.success("Plan assigned"); qc.invalidateQueries({ queryKey: ["coaching", tid] }); onClose(); },
    onError: (e) => {
      if (e instanceof ApiError && e.errors.length) setErrors(Object.fromEntries(e.errors.map((x) => [x.field.split(".")[0]!, x.message])));
      else toast.error(errorText(e));
    },
  });
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title="New coaching plan" description="The agent sees the plan and its clips on their Quality page."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={!agent || !title.trim()} loading={save.isPending} data-testid="plan-save"><GraduationCap className="h-4 w-4" />Assign plan</Button></>}>
      <div className="space-y-4">
        <Field label="Agent" htmlFor="plan-agent" error={errors.agent_user_id}>
          <Select id="plan-agent" value={agent} onValueChange={setAgent} placeholder="Choose an agent" options={agents.map((p) => ({ value: p.id, label: personLabel(p) }))} />
        </Field>
        <Field label="Title" htmlFor="plan-title" error={errors.title}><Input id="plan-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="Goal (optional)" htmlFor="plan-goal"><Textarea id="plan-goal" rows={2} maxLength={1000} value={goal} onChange={(e) => setGoal(e.target.value)} /></Field>
        <Field label="Due date (optional)" htmlFor="plan-due" error={errors.due_on}><Input id="plan-due" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
        <fieldset>
          <legend className="mb-2 text-[13px] font-medium">Clips to listen to</legend>
          {agentClips.length === 0 ? <p className="text-[12.5px] text-muted-fg">No clips for this agent yet.</p> : (
            <div className="space-y-1">
              {agentClips.map((c) => (
                <label key={c.id} className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.includes(c.id)}
                    onChange={(e) => setPicked((s) => e.target.checked ? [...s, c.id] : s.filter((x) => x !== c.id))} />
                  {c.title} <span className="text-muted-fg">({span(c)})</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        <fieldset>
          <legend className="mb-2 text-[13px] font-medium">Practice steps</legend>
          <div className="space-y-2">
            {tasks.map((t, n) => (
              <Input key={n} aria-label={`Step ${n + 1}`} value={t} maxLength={300} placeholder="For example: practise the identity check twice"
                onChange={(e) => setTasks((s) => s.map((x, i) => (i === n ? e.target.value : x)))} />
            ))}
            <Button size="sm" variant="ghost" onClick={() => setTasks((s) => [...s, ""])} disabled={tasks.length >= 20}><Plus className="h-3.5 w-3.5" />Add a step</Button>
          </div>
          {errors.items && <p role="alert" className="mt-1 text-[12.5px] text-danger">{errors.items}</p>}
        </fieldset>
      </div>
    </Dialog>
  );
}
