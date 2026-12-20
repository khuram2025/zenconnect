import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Loader2, Sparkles } from "lucide-react";
import { svc, useServiceAvailable } from "@/lib/svc";
import { errorText } from "@/lib/api";
import { Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/misc";
import { cn } from "@/lib/cn";

/**
 * Wrap-up at hang-up (build plan P2-12). conv-intel drafts the summary, the outcome (the company's disposition
 * list) and the contact reason (the company's reason list) when the call ends; the agent edits or accepts, and
 * Finish saves it to the conversation (PATCH summary, status confirmed: conv-intel records whether it was
 * edited) before the agent becomes available again. Without conv-intel, or for a call it did not transcribe,
 * the panel keeps the console's own outcome list and the draft written from the call details.
 */

interface Option { code: string; label: string }
interface Draft { summary: string; disposition: string | null; reason: string | null; method: string; status: string; generated_at: string | null }
export interface WrapUpView { call_id: string; status: string; post_call_status: string; summary: Draft | null; dispositions: Option[]; reasons: Option[] }

/** The console's outcome list when conv-intel has none for the call. */
export const LOCAL_OUTCOMES = ["Resolved", "Follow-up needed", "Escalated", "Sale", "Information only", "Wrong number"];

export interface WrapUpHandle { finish: () => void; append: (line: string) => void }

export function WrapUpPanel({ tid, callId, fallbackDraft, onDone, handle }: {
  tid: string;
  callId: string;
  /** Notes written from the call details, used until (or unless) conv-intel's draft arrives. */
  fallbackDraft: string;
  /** Tells the ACD the wrap-up is over: the outcome label and the notes. Returns false when that failed. */
  onDone: (outcome: string | undefined, notes: string) => Promise<boolean>;
  handle?: Ref<WrapUpHandle>;
}) {
  const up = useServiceAvailable("conv-intel");
  const started = useRef(Date.now());
  const [waited, setWaited] = useState(false);
  const q = useQuery({
    queryKey: ["wrap-up", tid, callId],
    queryFn: () => svc<WrapUpView>("conv-intel", `tenants/${tid}/conversations/${encodeURIComponent(callId)}/wrap-up`),
    enabled: up && !!callId,
    retry: false,
    // Poll until the draft is there (it is written within seconds of hang-up), for at most 20 s.
    refetchInterval: (query) => {
      const d = query.state.data as WrapUpView | undefined;
      if (query.state.error || d?.summary || Date.now() - started.current > 20_000) return false;
      return 1000;
    },
  });
  const view = q.data;
  const remote = !!view;
  const draft = view?.summary ?? null;

  const [text, setText] = useState(fallbackDraft);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [reason, setReason] = useState<string>("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Take the AI draft once it arrives, unless the agent already started writing.
  useEffect(() => {
    if (!draft || touched) return;
    setText(draft.summary);
    setOutcome(draft.disposition);
    setReason(draft.reason ?? "");
  }, [draft]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 8000);
    return () => clearTimeout(t);
  }, []);

  const outcomes: Option[] = remote ? view.dispositions : LOCAL_OUTCOMES.map((l) => ({ code: l, label: l }));
  const drafting = up && !q.isError && !draft && !waited && (q.isLoading || remote);
  const fromAi = !!draft && (draft.method === "model" || draft.method === "extractive");
  const edited = !!draft && (text.trim() !== draft.summary || outcome !== draft.disposition || (reason || null) !== draft.reason);

  async function finish() {
    if (!outcome || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (remote) {
        await svc("conv-intel", `tenants/${tid}/conversations/${encodeURIComponent(callId)}/summary`, {
          method: "PATCH", body: { summary: text.trim(), disposition: outcome, reason, status: "confirmed" },
        });
      }
      const label = outcomes.find((o) => o.code === outcome)?.label ?? outcome;
      await onDone(label, text.trim());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  useImperativeHandle(handle, () => ({
    finish,
    append: (line: string) => { setText((t) => `${t}${t ? "\n" : ""}${line}`); setTouched(true); },
  }));

  return (
    <div data-testid="wrap-up">
      <div className="mb-3 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Outcome">
        {outcomes.map((d) => (
          <button key={d.code} type="button" role="radio" aria-checked={outcome === d.code} onClick={() => { setOutcome(d.code); setTouched(true); }}
            className={cn("rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors", outcome === d.code ? "border-primary bg-primary text-primary-fg" : "border-border bg-card hover:bg-muted")}>{d.label}</button>
        ))}
      </div>
      {remote && view.reasons.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <label htmlFor="wrap-up-reason" className="text-[12.5px] font-medium text-muted-fg">Contact reason</label>
          <div className="w-56"><Select id="wrap-up-reason" value={reason} onValueChange={(v) => { setReason(v); setTouched(true); }}
            options={view.reasons.map((r) => ({ value: r.code, label: r.label }))} placeholder="Choose a reason" /></div>
        </div>
      )}
      <div className="relative">
        <Textarea value={text} onChange={(e) => { setText(e.target.value); setTouched(true); }} rows={4} aria-label="Call notes" className="pr-32" />
        <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary" data-testid="wrap-up-source">
          {drafting ? <><Loader2 className="h-3 w-3 animate-spin" />Drafting…</>
            : fromAi ? <><Sparkles className="h-3 w-3" />{edited ? "AI draft, edited" : "Draft from AI"}</>
            : "From call details"}
        </span>
      </div>
      {error && <p className="mt-2 text-[12.5px] text-danger" role="alert">Could not save the wrap-up: {error}</p>}
      <div className="mt-3 flex items-center justify-end gap-2">
        {!outcome && <span className="text-[12px] text-muted-fg">Choose an outcome to finish</span>}
        <Button onClick={finish} disabled={!outcome || saving}><Check className="h-4 w-4" />Finish wrap-up <Kbd className="ml-1 border-white/30 bg-white/15 text-white">⌘↵</Kbd></Button>
      </div>
    </div>
  );
}
