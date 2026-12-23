import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCheck, MessageSquareText, Send } from "lucide-react";
import { api, errorText, post, ApiError } from "@/lib/api";
import { draftFeedback } from "@/lib/coachingDraft";
import { dateTime } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { EmptyState, Skeleton } from "@/components/ui/misc";

/** Written feedback to an agent (ADR 0060): drafted from coaching moments, sent by a person, answered by the agent. */

export interface FeedbackMoment {
  id: string; agent_user_id: string | null; agent_name: string | null; kind: string; title: string; detail: string | null; suggestion: string | null;
  quote: string | null; at_ms: number | null; occurred_at: string;
}
interface Feedback {
  id: string; agent_name: string | null; body: string; ai_drafted: boolean; created_by_name: string | null; created_at: string; read_at: string | null;
  reply: string | null; about_me: boolean; moments: Array<Pick<FeedbackMoment, "id" | "kind" | "title" | "quote" | "at_ms" | "occurred_at">>;
}

const base = (tid: string) => `/tenants/${tid}/coaching`;
const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

export function FeedbackDialog({ tid, moment, open: openMoments, onClose }: { tid: string; moment: FeedbackMoment; open: FeedbackMoment[]; onClose: () => void }) {
  const qc = useQueryClient();
  const choices = useMemo(() => openMoments.filter((m) => m.agent_user_id === moment.agent_user_id).slice(0, 10), [openMoments, moment.agent_user_id]);
  const [picked, setPicked] = useState<string[]>([moment.id]);
  const draft = draftFeedback(moment.agent_name, choices.filter((m) => picked.includes(m.id)));
  /** The supervisor's own text; null while they have not touched the draft. */
  const [own, setOwn] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const text = own ?? draft;
  const send = useMutation({
    mutationFn: () => post<Feedback>(`${base(tid)}/feedback`, {
      agent_user_id: moment.agent_user_id, body: text.trim(), moment_ids: picked,
      ai_drafted: choices.some((m) => picked.includes(m.id) && !!m.suggestion),
    }),
    onSuccess: () => { toast.success("Feedback sent"); void qc.invalidateQueries({ queryKey: ["coaching", tid] }); onClose(); },
    onError: (e) => { if (e instanceof ApiError && e.errors.length) setError(e.errors[0]!.message); else toast.error(errorText(e)); },
  });
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={`Feedback for ${moment.agent_name ?? "the agent"}`}
      description="This is a draft. Read it, change what you like, then send it. The agent sees it on their Quality page."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={() => send.mutate()} disabled={!text.trim()} loading={send.isPending} data-testid="feedback-send"><Send className="h-4 w-4" />Send feedback</Button></>}>
      <div className="space-y-4">
        <fieldset>
          <legend className="mb-2 text-[13px] font-medium">Moments to talk about</legend>
          <div className="space-y-2">
            {choices.map((m) => (
              <label key={m.id} className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.includes(m.id)}
                  onChange={(e) => setPicked((s) => e.target.checked ? [...s, m.id] : s.filter((x) => x !== m.id))} />
                <span className="min-w-0"><span className="block">{m.title}</span>{m.quote && <q className="block text-[12.5px] text-muted-fg" dir="auto">{m.quote}</q>}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Your message" htmlFor="feedback-body" error={error}
          hint={own === null ? "The draft follows the moments you pick until you change it." : "This is your own text now."}>
          <Textarea id="feedback-body" rows={11} maxLength={4000} dir="auto" value={text} onChange={(e) => { setOwn(e.target.value); setError(undefined); }} />
        </Field>
        {own !== null && <Button size="sm" variant="ghost" onClick={() => setOwn(null)}>Start again from the draft</Button>}
      </div>
    </Dialog>
  );
}

export function FeedbackList({ tid, coach }: { tid: string; coach: boolean }) {
  const q = useQuery({ queryKey: ["coaching", tid, "feedback"], queryFn: () => api<{ items: Feedback[] }>(`${base(tid)}/feedback`) });
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><MessageSquareText className="h-4 w-4 text-primary" aria-hidden />{coach ? "Feedback sent" : "Feedback for you"}</span>}
        description={coach ? "What you and other coaches wrote to agents, and what they answered." : "What your supervisor wrote to you about your calls. You can answer."} />
      <div className="px-5 pb-4 pt-3">
        {q.isLoading ? <Skeleton className="h-16" /> : items.length === 0 ? (
          <EmptyState title="No feedback yet" description={coach ? "Write feedback from a coaching moment." : "Feedback from your supervisor shows up here."} />
        ) : (
          <ul className="space-y-3" data-testid="feedback">{items.map((f) => <Item key={f.id} tid={tid} f={f} />)}</ul>
        )}
      </div>
    </Card>
  );
}

function Item({ tid, f }: { tid: string; f: Feedback }) {
  const qc = useQueryClient();
  const [reply, setReply] = useState("");
  const read = useMutation({
    mutationFn: () => post<Feedback>(`${base(tid)}/feedback/${f.id}/read`, reply.trim() ? { reply: reply.trim() } : {}),
    onSuccess: () => { toast.success(reply.trim() ? "Answer sent" : "Marked as read"); setReply(""); void qc.invalidateQueries({ queryKey: ["coaching", tid, "feedback"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <li className="space-y-2 rounded-xl border border-border p-3 text-[13px]">
      <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted-fg">
        <b className="text-[13px] font-medium text-fg">{f.about_me ? `From ${f.created_by_name ?? "your supervisor"}` : `To ${f.agent_name ?? "an agent"}`}</b>
        {dateTime(f.created_at)}
        {f.read_at ? <Badge>Read</Badge> : <Badge tone="warning">Not read yet</Badge>}
      </p>
      <p className="whitespace-pre-line" dir="auto">{f.body}</p>
      {f.moments.length > 0 && (
        <ul className="space-y-1 border-t border-border/70 pt-2 text-[12.5px] text-muted-fg" aria-label="The moments this is about">
          {f.moments.map((m) => (
            <li key={m.id}>
              <span className="text-fg/80">{m.title}</span> · {dateTime(m.occurred_at)}{m.at_ms != null && ` · at ${clock(m.at_ms)}`}
              {m.quote && <q className="block w-fit" dir="auto">{m.quote}</q>}
            </li>
          ))}
        </ul>
      )}
      {f.reply && <p className="rounded-lg bg-subtle px-3 py-2" dir="auto"><b className="block text-[12.5px] font-medium">{f.about_me ? "Your answer" : "Answer"}</b>{f.reply}</p>}
      {f.about_me && !f.reply && (
        <div className="flex flex-wrap items-end gap-2">
          <Input aria-label="Your answer (optional)" placeholder="Answer, if you like" className="min-w-[180px] flex-1" value={reply} maxLength={1000} dir="auto" onChange={(e) => setReply(e.target.value)} />
          {(!f.read_at || reply.trim()) && (
            <Button size="sm" onClick={() => read.mutate()} loading={read.isPending}>
              {reply.trim() ? <Send className="h-3.5 w-3.5" /> : <CheckCheck className="h-3.5 w-3.5" />}{reply.trim() ? "Send answer" : "Mark as read"}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
