import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, PhoneOff, Send, ShieldCheck, XCircle } from "lucide-react";
import { errorText, post } from "@/lib/api";
import { svc } from "@/lib/svc";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { StatusPill } from "@/components/ds";
import { cn } from "@/lib/cn";

/**
 * Test call (build plan P2-04): talk to an AI agent by typing. The voice agent runs the chosen version with
 * simulated speech; the model, the AI gateway's rules and the tools are real, but tools run as dry runs unless
 * marked safe for tests, and nothing goes to the phone system, reports or the event bus. The debug side shows
 * what was heard, the replies, each tool step with the gateway's decision, and the delay of each stage.
 */

interface Utterance { role: string; text: string; at?: string; fast?: boolean }
interface Step { kind: "proposed" | "checked" | "ran" | "failed"; tool: string; turn: number; decision?: string; reasons?: string[];
  arguments?: unknown; result?: unknown; dry_run?: boolean; ms?: number; error?: string }
interface Latency { turn: number; endpoint_ms: number | null; stt_final_ms: number | null; model_first_text_ms: number | null; tts_ms: number | null; eot_to_first_audio_ms: number | null }
interface Approval { approval_id: string; tool: string; reasons?: string[]; approver_roles?: string[] }
interface Debug {
  test_call_id: string; agent: { id: string; name: string; version: string }; state: string; turns: number;
  transcript: Utterance[]; trace: Step[]; latency: Latency[]; events: Array<{ type: string; data: Record<string, unknown> }>;
  pending_approvals: Approval[]; call_control: Array<{ action: string; target?: { type: string; value: string } }>;
  result: { outcome: string; handoff_reason?: string | null } | null; turn_ms?: number; timed_out?: boolean;
}

const DECISION: Record<string, string> = { allow: "allowed", deny: "refused", needs_confirmation: "needs the caller's yes", needs_approval: "needs a supervisor" };

function merge(a: Debug, d: Debug): Debug {
  return { ...d, transcript: [...a.transcript, ...d.transcript], trace: [...a.trace, ...d.trace], latency: [...a.latency, ...d.latency],
    events: [...a.events, ...d.events], call_control: [...a.call_control, ...d.call_control] };
}

const ms = (v: number | null | undefined) => (v == null ? "n/a" : `${v} ms`);

export function TestCallDialog({ tid, aid, name, onClose }: { tid: string; aid: string; name: string; onClose: () => void }) {
  const [verified, setVerified] = useState(true);
  const [call, setCall] = useState<Debug | null>(null);
  const [text, setText] = useState("");
  const [lastTurn, setLastTurn] = useState<number | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const dbgEnd = useRef<HTMLDivElement>(null);
  const path = (p: string) => `tenants/${tid}/voice/test-calls/${call?.test_call_id}${p}`;

  const start = useMutation({
    mutationFn: () => post<Debug>(`/tenants/${tid}/ai-agents/${aid}/test-calls`, { caller_verified: verified }),
    onSuccess: (d) => setCall(d),
  });
  const say = useMutation({
    mutationFn: (t: string) => svc<Debug>("voice-agent", path("/say"), { method: "POST", body: { text: t } }),
    onSuccess: (d) => { setCall((c) => (c ? merge(c, d) : d)); setLastTurn(d.turn_ms ?? null); setText(""); },
  });
  const decide = useMutation({
    mutationFn: (v: { id: string; approved: boolean }) => svc<Debug>("voice-agent", path(`/approvals/${v.id}`), { method: "POST", body: { approved: v.approved } }),
    onSuccess: (d) => setCall((c) => (c ? merge(c, d) : d)),
  });
  const hangup = useMutation({
    mutationFn: () => svc<Debug>("voice-agent", path("/end"), { method: "POST", body: {} }),
    onSuccess: (d) => setCall((c) => (c ? { ...c, state: d.state, result: d.result, call_control: d.call_control, pending_approvals: [] } : d)),
  });
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [call?.transcript.length]);
  useEffect(() => { dbgEnd.current?.scrollIntoView({ block: "end" }); }, [call?.trace.length, call?.latency.length, call?.state]);

  const ended = call?.state === "ended";
  const busy = say.isPending || decide.isPending;
  const error = [start.error, say.error, decide.error, hangup.error].find(Boolean);
  const submit = (e: FormEvent) => { e.preventDefault(); if (text.trim() && !busy && !ended) say.mutate(text.trim()); };
  const turns = [...new Set([...(call?.trace ?? []).map((s) => s.turn), ...(call?.latency ?? []).map((l) => l.turn)])].sort((a, b) => a - b);

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={`Test call: ${name}`}
      description={call ? <span className="flex flex-wrap items-center gap-1.5"><span>{call.agent.version}</span>
        <StatusPill tone={ended ? "neutral" : "info"} dot>{ended ? "Ended" : "On the line"}</StatusPill>
        <StatusPill tone="neutral">Speech simulated, actions are dry runs</StatusPill></span> : aid}
      footer={<>
        <span className="flex-1" />
        {call && !ended && <Button variant="outlineDanger" className="dark:text-red-300" loading={hangup.isPending} onClick={() => hangup.mutate()}><PhoneOff className="h-4 w-4" />End test call</Button>}
        <Button variant="secondary" onClick={onClose}>Close</Button>
      </>}>
      {error && <p role="alert" className="mb-3 rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300">{errorText(error)}</p>}
      {!call ? (
        <div className="space-y-4" data-testid="test-call-start">
          <p className="max-w-2xl text-[13px] text-muted-fg">
            Talk to this AI agent by typing what a caller says. The phone line, speech recognition and the voice are simulated.
            The AI model, your company's AI rules and the actions are real, but actions run as dry runs: they are checked and change
            nothing, unless an action is marked safe for tests. Nothing goes to your phone lines, reports or wallboard.
          </p>
          <label htmlFor="tc-verified" className="flex items-center gap-2 text-[13px]">
            <Switch id="tc-verified" checked={verified} onCheckedChange={setVerified} />
            The caller has proved who they are (as after the keypad check in the IVR)
          </label>
          <Button onClick={() => start.mutate()} loading={start.isPending}>Start test call</Button>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <section aria-labelledby="tc-conv" className="flex min-h-[320px] flex-col rounded-xl border border-border">
            <h3 id="tc-conv" className="border-b border-border px-3 py-2 text-[13px] font-semibold">Conversation</h3>
            <div className="flex-1 overflow-y-auto p-3" data-testid="test-call-transcript" tabIndex={0} role="region" aria-label="Conversation so far">
            <ol className="space-y-2">
              {call.transcript.filter((u) => u.role === "caller" || u.role === "agent").map((u, i) => (
                <li key={i} className={cn("max-w-[85%] rounded-xl px-3 py-2 text-[13px]", u.role === "caller" ? "ml-auto bg-primary text-primary-fg" : "bg-muted")}>
                  <span className="sr-only">{u.role === "caller" ? "Caller: " : "AI agent: "}</span>{u.text}
                </li>
              ))}
            </ol>
            <div ref={end} />
            </div>
            {call.pending_approvals.map((p) => (
              <div key={p.approval_id} className="mx-3 mb-2 rounded-lg border border-warning/50 bg-warning/10 p-2.5 text-[13px]" data-testid="test-call-approval">
                <p className="font-medium">The agent asks for approval: {p.tool.replace(/_/g, " ")}</p>
                {p.reasons?.length ? <p className="text-muted-fg">{p.reasons.join("; ")}</p> : null}
                <div className="mt-2 flex gap-2">
                  <Button size="sm" loading={decide.isPending && decide.variables?.approved} onClick={() => decide.mutate({ id: p.approval_id, approved: true })}><CheckCircle2 className="h-3.5 w-3.5" />Approve</Button>
                  <Button size="sm" variant="secondary" loading={decide.isPending && !decide.variables?.approved} onClick={() => decide.mutate({ id: p.approval_id, approved: false })}><XCircle className="h-3.5 w-3.5" />Refuse</Button>
                </div>
              </div>
            ))}
            <form onSubmit={submit} className="flex gap-2 border-t border-border p-3">
              <label htmlFor="tc-say" className="sr-only">What the caller says</label>
              <Input id="tc-say" value={text} onChange={(e) => setText(e.target.value)} placeholder={ended ? "The call has ended" : "What the caller says"} disabled={ended} maxLength={500} autoComplete="off" />
              <Button type="submit" loading={say.isPending} disabled={ended || !text.trim()}><Send className="h-4 w-4" />Say</Button>
            </form>
          </section>

          <section aria-labelledby="tc-debug" className="rounded-xl border border-border" data-testid="test-call-debug">
            <h3 id="tc-debug" className="border-b border-border px-3 py-2 text-[13px] font-semibold">What happened{lastTurn != null && <span className="font-normal text-muted-fg"> (last turn {lastTurn} ms)</span>}</h3>
            <div className="max-h-[420px] space-y-3 overflow-y-auto p-3 text-[12.5px]" tabIndex={0} aria-label="Debug steps">
              {turns.length === 0 && <p className="text-muted-fg">Each turn's timings and actions show here.</p>}
              {turns.map((t) => {
                const lat = call.latency.find((l) => l.turn === t);
                return (
                  <div key={t} className="space-y-1.5">
                    <p className="font-semibold">Turn {t}</p>
                    {lat && (
                      <p className="text-muted-fg" data-testid="test-call-latency">
                        Heard in {ms(lat.stt_final_ms)} · model's first words {ms(lat.model_first_text_ms)} · speech {ms(lat.tts_ms)} · first audio {ms(lat.eot_to_first_audio_ms)} after the caller stopped
                      </p>
                    )}
                    {call.trace.filter((s) => s.turn === t).map((s, i) => (
                      <div key={i} className="rounded-lg bg-muted/60 px-2.5 py-1.5">
                        <p>
                          <span className="font-mono font-medium">{s.tool}</span>{" "}
                          {s.kind === "proposed" && <>proposed: {DECISION[s.decision ?? ""] ?? s.decision}</>}
                          {s.kind === "checked" && <>final check: {DECISION[s.decision ?? ""] ?? s.decision}</>}
                          {s.kind === "ran" && <>{s.dry_run ? "dry run, nothing changed" : "ran (safe for tests)"} in {s.ms} ms</>}
                          {s.kind === "failed" && <>failed: {s.error}</>}
                          {s.reasons?.length ? <span className="text-muted-fg"> ({s.reasons.join("; ")})</span> : null}
                        </p>
                        {(s.arguments !== undefined || s.result !== undefined) && (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-muted-fg">Arguments and result</summary>
                            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11.5px]">{JSON.stringify({ arguments: s.arguments, result: s.result }, null, 2)}</pre>
                          </details>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })}
              {call.call_control.map((c, i) => (
                <p key={i} className="rounded-lg bg-muted/60 px-2.5 py-1.5"><ShieldCheck className="mr-1 inline h-3.5 w-3.5" />
                  {c.action === "transfer" && c.target ? `Would transfer to ${c.target.type} ${c.target.value}` : `Would ${c.action}`} (recorded, not sent to the phone system)</p>
              ))}
              {call.result && <p className="font-medium">Ended: {call.result.outcome}{call.result.handoff_reason ? ` (${call.result.handoff_reason})` : ""}</p>}
              <div ref={dbgEnd} />
            </div>
          </section>
        </div>
      )}
    </Dialog>
  );
}
