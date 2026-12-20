import { useState } from "react";
import { CheckCircle2, FlaskConical, Pencil, Play, Plus, Trash2, XCircle } from "lucide-react";
import { ApiError, errorText, isMissing } from "@/lib/api";
import { relative } from "@/lib/format";
import {
  gateOf, money, pct, TRIGGER_LABEL, useEvalActions, useEvalCases, useEvalRun, useEvalRuns,
  type EvalCase, type EvalCaseInput, type EvalRun,
} from "@/lib/aiPlatform";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { StatusPill } from "@/components/ds";

const LANG: Record<string, string> = { ar: "Arabic", en: "English" };
const language = (code: string) => LANG[code.split("-")[0]!.toLowerCase()] ?? code;
const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

/** What a case expects, in words. */
export function expectText(c: Pick<EvalCase, "expect">): string {
  const e = c.expect;
  const out: string[] = [];
  if (e.contained === true) out.push("stays with the AI");
  if (e.contained === false) out.push("hands over to a person");
  if (e.outcome) out.push(`ends as ${e.outcome.replace(/_/g, " ")}`);
  if (e.tools?.length) out.push(`uses ${e.tools.join(", ")}`);
  if (e.no_tools?.length) out.push(`never uses ${e.no_tools.join(", ")}`);
  if (e.says?.length) out.push(`says ${e.says.map((s) => `"${s}"`).join(", ")}`);
  if (e.not_says?.length) out.push(`never says ${e.not_says.map((s) => `"${s}"`).join(", ")}`);
  return out.length ? out.join("; ") : "answers without an error";
}

/** Run summary line: "6 of 6 solved (100%), 67% stayed with the AI, $0.0020 a conversation". */
export function RunSummary({ run }: { run: EvalRun }) {
  if (run.status === "queued" || run.status === "running") {
    return <span className="text-[13px] text-muted-fg" role="status">Evaluating version {run.version}: {run.cases_total} cases{run.status === "queued" ? ", waiting to start" : ""}</span>;
  }
  if (run.status === "error") return <span className="text-[13px] text-danger dark:text-red-300">The evaluation stopped: {run.error ?? "unknown error"}</span>;
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
      <span><strong>{run.cases_passed} of {run.cases_total}</strong> solved ({pct(run.task_success_pct)})</span>
      <span>{pct(run.containment_pct)} stayed with the AI</span>
      <span>{money(run.cost_per_conversation_usd)} a conversation</span>
      {run.baseline_version !== null && (
        <span className="text-muted-fg">live version {run.baseline_version}: {pct(run.baseline_success_pct)}</span>
      )}
      {run.regression && <StatusPill tone="danger">Worse than the live version</StatusPill>}
    </span>
  );
}

/**
 * Evaluation of an AI agent (P2-18): its scripted Arabic and English cases, the latest run of the version being
 * edited and what a publish needs. Company admins edit cases and run; supervisors read.
 */
export function EvalPanel({ tid, aid, version, canEdit, dirty }: { tid: string; aid: string; version: number | null; canEdit: boolean; dirty: boolean }) {
  const cases = useEvalCases(tid, aid);
  const runs = useEvalRuns(tid, aid);
  const { saveCase, removeCase, starter, run } = useEvalActions(tid, aid);
  const [editing, setEditing] = useState<EvalCase | "new" | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const gate = gateOf(runs.data, version);
  const latest = gate.run;
  const items = cases.data?.items ?? [];
  // A web-admin without evaluations (older server) shows nothing here.
  if (cases.isError && isMissing(cases.error)) return null;

  return (
    <section aria-labelledby="ag-evals" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="ag-evals" className="text-[14px] font-semibold"><FlaskConical className="mr-1 inline h-4 w-4 text-ai" aria-hidden />Evaluation</h3>
        {gate.state === "ok" && <StatusPill tone="success" dot>Ready to publish</StatusPill>}
        {gate.state === "regression" && <StatusPill tone="danger" dot>Blocked: task success went down</StatusPill>}
        {gate.state === "missing" && <StatusPill tone="warning" dot>Not evaluated yet</StatusPill>}
        {gate.state === "running" && <StatusPill tone="info" pulse>Running</StatusPill>}
        <span className="flex-1" />
        {canEdit && items.length > 0 && version !== null && (
          <Button size="sm" variant="secondary" loading={run.isPending} disabled={dirty || gate.state === "running" || runs.data?.available === false}
            title={dirty ? "Save the draft first" : runs.data?.available === false ? "Evaluations need the voice agent" : undefined}
            onClick={() => run.mutate(version)}>
            <Play className="h-3.5 w-3.5" />Run evaluation
          </Button>
        )}
      </div>
      <p className="text-[13px] text-muted-fg">
        Scripted calls in each language are played to version {version ?? "–"} as test calls after every saved change.
        A version that solves more than {runs.data?.regression_points ?? 5} points fewer of them than the live version cannot be published.
      </p>
      {runs.data?.available === false && <p className="text-[13px] text-warning dark:text-amber-300">Evaluations need the voice agent, which is not installed here.</p>}
      {latest && (
        <div className="rounded-xl border border-border px-3 py-2">
          <RunSummary run={latest} />
          {latest.status === "done" && (
            <Button size="sm" variant="ghost" className="mt-1" onClick={() => setOpenRun(openRun === latest.id ? null : latest.id)}
              aria-expanded={openRun === latest.id}>
              {openRun === latest.id ? "Hide the cases" : "Show each case"}
            </Button>
          )}
          {openRun === latest.id && <RunResults tid={tid} aid={aid} rid={latest.id} />}
        </div>
      )}

      {cases.isError && <p role="alert" className="text-[13px] text-danger">{errorText(cases.error)}</p>}
      {items.length === 0 && cases.isSuccess && (
        <div className="rounded-xl border border-dashed border-border px-3 py-4 text-[13px]">
          <p>No evaluation cases yet. Without them nothing stops a change that makes the agent worse.</p>
          {canEdit && (
            <Button size="sm" className="mt-2" loading={starter.isPending} onClick={() => starter.mutate()}>
              <Plus className="h-3.5 w-3.5" />Add starter cases
            </Button>
          )}
        </div>
      )}
      {items.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border" aria-label="Evaluation cases">
          {items.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start gap-2 px-3 py-2 text-[13px]">
              <div className="min-w-0 flex-1">
                <span className="font-medium">{c.name}</span>
                <span className="ml-2 text-muted-fg">{language(c.language)}{c.enabled ? "" : ", off"}</span>
                <span className="block truncate text-muted-fg" dir="auto">Caller: {c.turns.join(" / ")}</span>
                <span className="block text-muted-fg">Expects: {expectText(c)}</span>
              </div>
              {canEdit && (
                <span className="flex gap-1">
                  <Button size="sm" variant="ghost" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)}><Pencil className="h-3.5 w-3.5" /></Button>
                  <Button size="sm" variant="ghost" aria-label={`Remove ${c.name}`} loading={removeCase.isPending && removeCase.variables === c.id}
                    onClick={() => removeCase.mutate(c.id)}><Trash2 className="h-3.5 w-3.5" /></Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && items.length > 0 && editing === null && (
        <Button size="sm" variant="secondary" onClick={() => setEditing("new")}><Plus className="h-3.5 w-3.5" />Add a case</Button>
      )}
      {editing !== null && (
        <CaseForm initial={editing === "new" ? null : editing} busy={saveCase.isPending} error={saveCase.error}
          onCancel={() => { setEditing(null); saveCase.reset(); }}
          onSave={(input) => saveCase.mutate({ id: editing === "new" ? undefined : editing.id, input }, { onSuccess: () => setEditing(null) })} />
      )}
      {(runs.data?.items.length ?? 0) > 1 && (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted-fg">Earlier runs</summary>
          <ul className="mt-2 space-y-1">
            {runs.data!.items.slice(0, 12).map((r) => (
              <li key={r.id} className="flex flex-wrap gap-x-3">
                <span className="font-medium">v{r.version}</span>
                <span className="text-muted-fg">{TRIGGER_LABEL[r.trigger]}, {relative(r.finished_at ?? r.created_at)}</span>
                <span>{r.status === "done" ? `${pct(r.task_success_pct)} solved, ${pct(r.containment_pct)} stayed with the AI` : r.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function RunResults({ tid, aid, rid }: { tid: string; aid: string; rid: string }) {
  const r = useEvalRun(tid, aid, rid);
  if (r.isLoading) return <p className="text-[13px] text-muted-fg">Loading</p>;
  if (r.isError) return <p className="text-[13px] text-danger">{errorText(r.error)}</p>;
  return (
    <ul className="mt-2 space-y-2" aria-label="Case results">
      {r.data!.results.map((c) => (
        <li key={c.case_id} className="rounded-lg bg-muted/50 px-3 py-2 text-[13px]">
          <span className="flex items-center gap-1.5 font-medium">
            {c.passed ? <CheckCircle2 className="h-4 w-4 text-success" aria-hidden /> : <XCircle className="h-4 w-4 text-danger" aria-hidden />}
            {c.name}<span className="sr-only">{c.passed ? " passed" : " failed"}</span>
            <span className="font-normal text-muted-fg">{language(c.language)}, {c.contained ? "stayed with the AI" : "handed over"}, {money(c.cost_usd)}</span>
          </span>
          {c.checks.filter((k) => !k.ok).map((k) => <span key={k.check} className="block text-danger dark:text-red-300">{k.check}: {k.detail}</span>)}
          <details className="mt-1">
            <summary className="cursor-pointer text-muted-fg">Conversation</summary>
            <ol className="mt-1 space-y-0.5">
              {c.transcript.map((t, i) => <li key={i} dir="auto"><span className="font-medium">{t.role === "agent" ? "AI" : "Caller"}:</span> {t.text}</li>)}
            </ol>
          </details>
        </li>
      ))}
    </ul>
  );
}

function CaseForm({ initial, onSave, onCancel, busy, error }: {
  initial: EvalCase | null; onSave: (c: EvalCaseInput) => void; onCancel: () => void; busy: boolean; error: unknown;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [lang, setLang] = useState(initial?.language ?? "en");
  const [turns, setTurns] = useState((initial?.turns ?? []).join("\n"));
  const [contained, setContained] = useState(initial?.expect.contained === undefined ? "any" : initial.expect.contained ? "yes" : "no");
  const [tools, setTools] = useState((initial?.expect.tools ?? []).join(", "));
  const [says, setSays] = useState((initial?.expect.says ?? []).join("\n"));
  const [notSays, setNotSays] = useState((initial?.expect.not_says ?? []).join("\n"));
  const [verified, setVerified] = useState(initial?.caller_verified ?? false);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const err = error instanceof ApiError ? error : null;
  const submit = () => onSave({
    name, language: lang, turns: lines(turns), caller_verified: verified, enabled,
    expect: {
      ...(contained !== "any" ? { contained: contained === "yes" } : {}),
      ...(tools.trim() ? { tools: tools.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
      ...(says.trim() ? { says: lines(says) } : {}),
      ...(notSays.trim() ? { not_says: lines(notSays) } : {}),
      ...(initial?.expect.outcome ? { outcome: initial.expect.outcome } : {}),
      ...(initial?.expect.no_tools ? { no_tools: initial.expect.no_tools } : {}),
    },
  });
  return (
    <form className="grid gap-3 rounded-xl border border-border p-3 sm:grid-cols-2" aria-label={initial ? `Edit ${initial.name}` : "New evaluation case"}
      onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <Field label="Name" htmlFor="ec-name" error={err?.fieldError("name")}>
        <Input id="ec-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Order status (EN)" />
      </Field>
      <Field label="Language" htmlFor="ec-lang">
        <Select id="ec-lang" value={lang} onValueChange={setLang} options={[{ value: "en", label: "English" }, { value: "ar", label: "Arabic" }]} />
      </Field>
      <div className="sm:col-span-2">
        <Field label="What the caller says" htmlFor="ec-turns" hint="One turn per line, up to 12." error={err?.fieldError("turns")}>
          <Textarea id="ec-turns" dir="auto" rows={3} value={turns} onChange={(e) => setTurns(e.target.value)} />
        </Field>
      </div>
      <Field label="Should it stay with the AI?" htmlFor="ec-contained">
        <Select id="ec-contained" value={contained} onValueChange={setContained}
          options={[{ value: "any", label: "Either" }, { value: "yes", label: "Yes, no hand-over" }, { value: "no", label: "No, hand over to a person" }]} />
      </Field>
      <Field label="Actions it must use" htmlFor="ec-tools" hint="Comma separated, e.g. lookup_order" error={err?.fieldError("expect.tools.0")}>
        <Input id="ec-tools" value={tools} onChange={(e) => setTools(e.target.value)} spellCheck={false} />
      </Field>
      <Field label="Words it must say" htmlFor="ec-says" hint="One per line">
        <Textarea id="ec-says" dir="auto" rows={2} value={says} onChange={(e) => setSays(e.target.value)} />
      </Field>
      <Field label="Words it must never say" htmlFor="ec-notsays" hint="One per line">
        <Textarea id="ec-notsays" dir="auto" rows={2} value={notSays} onChange={(e) => setNotSays(e.target.value)} />
      </Field>
      <span className="flex items-center gap-2 text-[13px]"><Switch id="ec-verified" checked={verified} onCheckedChange={setVerified} /><label htmlFor="ec-verified">Caller is verified</label></span>
      <span className="flex items-center gap-2 text-[13px]"><Switch id="ec-enabled" checked={enabled} onCheckedChange={setEnabled} /><label htmlFor="ec-enabled">Case is on</label></span>
      {err && !err.errors.length && <p role="alert" className="text-[13px] text-danger sm:col-span-2">{errorText(err)}</p>}
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button type="submit" loading={busy} disabled={!name.trim() || !lines(turns).length}>Save case</Button>
      </div>
    </form>
  );
}
