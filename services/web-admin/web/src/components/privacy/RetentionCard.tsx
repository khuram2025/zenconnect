import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowUpRight, Play, ScanSearch } from "lucide-react";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { tenantPath } from "@/lib/session";
import { dateTime } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton, Table, Td, Th } from "@/components/ui/misc";

// Data retention per store (build plan P6-06, ADR 0034 section 6). A company admin sets how many days each store
// keeps customer data and whether the daily run only reports what is older ("Report only", the default) or
// removes it. Preview counts what a period would touch without changing anything.

type Store = "messages" | "call_records" | "campaign_records" | "callback_requests";
type Mode = "report" | "apply";
interface Run {
  id: string; store: Store; mode: Mode; days: number; counts: Record<string, number>; trigger: "schedule" | "manual";
  started_at: string; error: string | null;
}
interface Setting { store: Store; days: number | null; mode: Mode; updated_at: string | null; last_run: Run | null }
interface Other { store: "transcripts" | "recordings" | "reports" | "voicemail"; days: number | null; deletes: boolean; page: string | null }
interface Retention { stores: Setting[]; other: Other[]; runs: Run[]; schedule_hour: number }

export const STORES: Record<Store, { label: string; what: string; how: string }> = {
  messages: { label: "Messages", what: "Closed chats, WhatsApp, SMS and e-mail conversations with their messages; reminders already sent", how: "Deleted" },
  call_records: { label: "Call records", what: "Call history, billing rows, queue contacts and post-call surveys", how: "Number hidden, name removed; counts and costs stay" },
  campaign_records: { label: "Campaign numbers", what: "Finished campaign numbers (done, blocked, cancelled) with their attempts", how: "Deleted" },
  callback_requests: { label: "Callback requests", what: "Completed or cancelled callback requests from the public API", how: "Deleted" },
};
const COUNT_LABELS: Record<string, string> = {
  conversations: "conversations", reminders: "reminders", call_records: "call records", billing_rows: "billing rows",
  queue_contacts: "queue contacts", call_surveys: "surveys", campaign_records: "campaign numbers", callback_requests: "callback requests",
};
const OTHER: Record<Other["store"], { label: string; where: string }> = {
  transcripts: { label: "Transcripts and AI results", where: "Recording and AI" },
  recordings: { label: "Call recordings", where: "Recording and AI" },
  reports: { label: "Report data", where: "Reports settings" },
  voicemail: { label: "Voicemail messages", where: "Dial codes, voicemail" },
};

export const countText = (c: Record<string, number>) => {
  const parts = Object.entries(c).filter(([, n]) => n > 0).map(([k, n]) => `${n.toLocaleString()} ${COUNT_LABELS[k] ?? k}`);
  return parts.length ? parts.join(", ") : "nothing";
};

function Row({ tid, s }: { tid: string; s: Setting }) {
  const qc = useQueryClient();
  const [days, setDays] = useState(s.days === null ? "" : String(s.days));
  const [mode, setMode] = useState<Mode>(s.mode);
  const [preview, setPreview] = useState<Run | null>(null);
  useEffect(() => { setDays(s.days === null ? "" : String(s.days)); setMode(s.mode); }, [s.days, s.mode]);
  // A preview stays until a later run of this store replaces it.
  useEffect(() => { setPreview((p) => (p && s.last_run && s.last_run.id !== p.id ? null : p)); }, [s.last_run]);
  const n = days.trim() === "" ? null : Number(days);
  const valid = n === null || (Number.isInteger(n) && n >= 30 && n <= 3660);
  const dirty = n !== s.days || (n !== null && mode !== s.mode);
  const meta = STORES[s.store];
  const save = useMutation({
    mutationFn: () => api<Setting>(`/tenants/${tid}/privacy/retention/${s.store}`, { method: "PUT", body: { days: n, mode } }),
    onSuccess: () => { toast.success(`${meta.label}: saved`); void qc.invalidateQueries({ queryKey: ["retention", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const look = useMutation({
    mutationFn: () => api<{ items: Run[] }>(`/tenants/${tid}/privacy/retention/run`, { method: "POST", body: { store: s.store, days: n } }),
    onSuccess: (r) => { setPreview(r.items[0] ?? null); void qc.invalidateQueries({ queryKey: ["retention", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const id = `ret-${s.store}`;
  const last = s.last_run;
  return (
    <tr data-testid={id}>
      <Td className="align-top">
        <div className="font-medium">{meta.label}</div>
        <div className="mt-0.5 max-w-xs text-[12.5px] text-muted-fg">{meta.what}</div>
        <div className="mt-0.5 text-[12.5px] text-muted-fg">When past the period: {meta.how.toLowerCase()}.</div>
      </Td>
      <Td className="relative align-top">
        <label className="sr-only" htmlFor={`${id}-days`}>{meta.label}: keep for days</label>
        <Input id={`${id}-days`} type="number" min={30} max={3660} inputMode="numeric" value={days} placeholder="Keep"
          onChange={(e) => setDays(e.target.value)} className="w-28" aria-invalid={!valid} />
        {!valid && <div className="mt-1 text-[12px] text-danger">30 to 3660 days</div>}
      </Td>
      <Td className="relative align-top">
        <label className="sr-only" htmlFor={`${id}-mode`}>{meta.label}: what the daily run does</label>
        <Select id={`${id}-mode`} value={mode} onValueChange={(v) => setMode(v as Mode)} disabled={n === null} className="w-40"
          options={[{ value: "report", label: "Report only" }, { value: "apply", label: "Remove" }]} />
      </Td>
      <Td className="align-top text-[12.5px]">
        {preview ? (
          <span data-testid={`${id}-preview`}>Older than {preview.days} days: {countText(preview.counts)}. Nothing changed.</span>
        ) : last ? (
          <span className="text-muted-fg">
            {dateTime(last.started_at)}: {last.error ? <span className="text-danger">failed</span> : <>{last.mode === "apply" ? "removed" : "found"} {countText(last.counts)}</>}
          </span>
        ) : <span className="text-muted-fg">Not run yet</span>}
      </Td>
      <Td className="whitespace-nowrap align-top text-right">
        <div className="flex justify-end gap-1.5">
          <Button size="sm" variant="secondary" disabled={n === null || !valid} loading={look.isPending} onClick={() => look.mutate()}
            aria-label={`Preview ${meta.label.toLowerCase()}`}><ScanSearch className="size-4" /> Preview</Button>
          <Button size="sm" disabled={!dirty || !valid} loading={save.isPending} onClick={() => save.mutate()}
            aria-label={`Save ${meta.label.toLowerCase()}`}>Save</Button>
        </div>
      </Td>
    </tr>
  );
}

export function RetentionCard({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["retention", tid], queryFn: () => api<Retention>(`/tenants/${tid}/privacy/retention`) });
  const [confirm, setConfirm] = useState(false);
  const removing = (q.data?.stores ?? []).filter((s) => s.days !== null && s.mode === "apply");
  const runNow = useMutation({
    mutationFn: () => api<{ items: Run[] }>(`/tenants/${tid}/privacy/retention/run`, { method: "POST", body: { apply: true } }),
    onSuccess: (r) => {
      setConfirm(false);
      toast.success(`Removed: ${r.items.map((x) => `${STORES[x.store].label} ${countText(x.counts)}`).join("; ")}`);
      void qc.invalidateQueries({ queryKey: ["retention", tid] });
    },
    onError: (e) => { setConfirm(false); toast.error(errorText(e)); },
  });

  return (
    <Card className="mt-6" id="retention" data-testid="retention">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="flex items-center gap-2 text-[14px] font-semibold"><Archive className="size-4 text-muted-fg" /> Data retention</h2>
        <span className="text-[12.5px] text-muted-fg">
          How long customer data is kept. Empty keeps it. The daily run at {String(q.data?.schedule_hour ?? 3).padStart(2, "0")}:00 only reports unless you choose Remove.
        </span>
        <Button size="sm" variant="danger" className="ml-auto" disabled={removing.length === 0} onClick={() => setConfirm(true)}
          title={removing.length ? undefined : "No store is set to Remove"}><Play className="size-4" /> Remove now</Button>
      </div>
      {q.isLoading ? <div className="space-y-2 p-5">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-12" />)}</div>
        : q.isError ? <p className="p-5 text-[13px] text-danger">{errorText(q.error)}</p>
        : (
          <>
            <Table>
              <thead><tr><Th>Data</Th><Th>Keep for (days)</Th><Th>Daily run</Th><Th>Last result</Th><Th className="relative text-right"><span className="sr-only">Actions</span></Th></tr></thead>
              <tbody>{(q.data?.stores ?? []).map((s) => <Row key={s.store} tid={tid} s={s} />)}</tbody>
            </Table>
            <div className="border-t border-border px-4 py-3">
              <h3 className="text-[13px] font-medium">Set elsewhere</h3>
              <ul className="mt-1.5 grid gap-1 text-[12.5px] text-muted-fg md:grid-cols-2" data-testid="retention-other">
                {(q.data?.other ?? []).map((o) => (
                  <li key={o.store} className="flex flex-wrap items-center gap-1.5">
                    <span className="text-fg">{OTHER[o.store].label}:</span>
                    {o.days === null ? "kept until deleted" : `${o.days} days`}
                    {o.days !== null && !o.deletes && <Badge>report only</Badge>}
                    {o.page ? (
                      <Link className="inline-flex items-center gap-0.5 text-primary hover:underline" to={tenantPath(tid, o.page)}>
                        {OTHER[o.store].where}<ArrowUpRight className="size-3" />
                      </Link>
                    ) : <span>({OTHER[o.store].where})</span>}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[12px] text-muted-fg">The audit log, this page's request log, do-not-call and block lists are never aged out.</p>
            </div>
            {(q.data?.runs?.length ?? 0) > 0 && (
              <details className="border-t border-border px-4 py-3 text-[12.5px]">
                <summary className="cursor-pointer font-medium">Recent runs</summary>
                <Table className="mt-2" data-testid="retention-runs">
                  <thead><tr><Th>When</Th><Th>Data</Th><Th>Run</Th><Th>Result</Th></tr></thead>
                  <tbody>
                    {q.data!.runs.slice(0, 15).map((r) => (
                      <tr key={r.id}>
                        <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(r.started_at)}</Td>
                        <Td>{STORES[r.store]?.label ?? r.store}</Td>
                        <Td>{r.trigger === "schedule" ? "Daily" : "By hand"}, {r.mode === "apply" ? "remove" : "report"}, {r.days} days</Td>
                        <Td>{r.error ? <span className="text-danger">Failed</span> : countText(r.counts)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </details>
            )}
          </>
        )}
      <Dialog open={confirm} onOpenChange={setConfirm} title="Remove old data now?"
        description="This cannot be undone. Only the stores set to Remove are touched, with their saved periods."
        footer={<>
          <Button variant="secondary" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" loading={runNow.isPending} onClick={() => runNow.mutate()}><Play className="size-4" /> Remove now</Button>
        </>}>
        <ul className="list-disc pl-5 text-[13px]">
          {removing.map((s) => <li key={s.store}>{STORES[s.store].label}: older than {s.days} days</li>)}
        </ul>
      </Dialog>
    </Card>
  );
}
