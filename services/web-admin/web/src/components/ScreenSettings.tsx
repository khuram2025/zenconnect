import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Lock, LockOpen, TriangleAlert } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { RecordingEncryption, ScreenConsent, ScreenPolicy } from "@/lib/quality";
import { svc, useServiceAvailable } from "@/lib/svc";
import { displayZone } from "@/lib/zone";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/misc";

const csv = (v: string) => v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
const n = (v: number) => v.toLocaleString("en-GB");

/** What is stored encrypted (docs/adr/0167). Switched on by whoever runs the server, shown to administrators. */
export function EncryptionCard({ tid }: { tid: string }) {
  const rec = useQuery({
    queryKey: ["rec-encryption", tid], retry: 1, refetchInterval: 30_000,
    queryFn: () => svc<RecordingEncryption>("recordings", `tenants/${tid}/recording-encryption`),
  });
  const trunks = useQuery({
    queryKey: ["trunk-encryption", tid], retry: 1, refetchInterval: 30_000,
    queryFn: () => api<{ mode: RecordingEncryption["mode"]; total: number; encrypted: number }>(`/tenants/${tid}/trunks/password-encryption`),
  });
  if (rec.isLoading || trunks.isLoading) return <Skeleton className="h-32" />;
  const r = rec.data, t = trunks.data;
  return (
    <Card data-testid="encryption-card">
      <CardHeader title="Encrypted storage" description="Whether call recordings and trunk passwords are stored so that a copied disk or backup does not reveal them. The person who runs the server switches this on; the keys are kept there, never here." />
      <ul className="space-y-2.5 px-5 pb-5 text-[13px]">
        {r ? <Line label="Recordings" what="recordings" mode={r.mode} total={r.total} encrypted={r.encrypted}
          problem={!r.ready ? "Encryption is asked for, but the server has no key for it. Recordings are stored without encryption."
            : r.failed ? `${n(r.failed)} could not be converted and stay as they are. Last reason: ${r.last_error ?? "unknown"}` : null} />
          : <li role="alert">The recordings could not be checked.</li>}
        {t ? <Line label="Trunk passwords" what="passwords" mode={t.mode} total={t.total} encrypted={t.encrypted} problem={null} /> : <li role="alert">The trunk passwords could not be checked.</li>}
      </ul>
    </Card>
  );
}

function Line({ label, what, mode, total, encrypted, problem }: { label: string; what: string; mode: RecordingEncryption["mode"]; total: number; encrypted: number; problem: string | null }) {
  const on = mode === "on";
  const text = on
    ? encrypted >= total ? `All ${total ? "" : "new "}${what} are encrypted${total ? ` (${n(total)})` : ""}.` : `${n(encrypted)} of ${n(total)} ${what} are encrypted. The rest follow by themselves.`
    : mode === "decrypt" ? encrypted ? `Encryption is being taken back: ${n(encrypted)} ${what} left to convert.` : `Encryption was taken back. All ${what} are stored without it.`
    : encrypted ? `Off for new ${what}. ${n(encrypted)} of ${n(total)} are still encrypted and keep working.` : `Not encrypted.`;
  return (
    <li className="flex items-start gap-3">
      <span className={cn("mt-0.5", problem ? "text-warning" : on ? "text-success" : "text-muted-fg")} aria-hidden>
        {problem ? <TriangleAlert className="h-4 w-4" /> : on ? <Lock className="h-4 w-4" /> : <LockOpen className="h-4 w-4" />}
      </span>
      <div><span className="font-medium">{label}.</span> {text}{problem && <p role="alert" className="mt-0.5 text-warning">{problem}</p>}</div>
    </li>
  );
}

const ANSWER: Record<ScreenConsent["decision"], { label: string; tone: "success" | "neutral" | "warning" }> = {
  accepted: { label: "Agreed", tone: "success" }, declined: { label: "Said no", tone: "neutral" }, withdrawn: { label: "Turned off", tone: "warning" },
};

/** Whose screen is recorded with their calls, the notice they agree to, and how long it is kept (docs/adr/0169). */
export function ScreenPolicyCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["screen-policy", tid], retry: 1,
    queryFn: () => svc<{ policy: ScreenPolicy; available: boolean; notice_hash: string }>("recordings", `tenants/${tid}/screen-policy`),
  });
  const acdUp = useServiceAvailable("acd");
  const queues = useQuery({
    queryKey: ["acd", tid, "queues"], enabled: acdUp,
    queryFn: () => svc<{ items: Array<{ id: string; display_name: string; name: string }> }>("acd", `tenants/${tid}/queues?limit=200`),
  });
  const consents = useQuery({
    queryKey: ["screen-consents", tid], enabled: admin, retry: 1,
    queryFn: () => svc<{ items: ScreenConsent[] | null }>("recordings", `tenants/${tid}/screen-consents`),
  });
  const [p, setP] = useState<ScreenPolicy | null>(null);
  const [exts, setExts] = useState("");
  useEffect(() => { if (q.data) { setP(q.data.policy); setExts((q.data.policy.extensions ?? []).join(", ")); } }, [q.data]);
  const save = useMutation({
    mutationFn: () => svc("recordings", `tenants/${tid}/screen-policy`, { method: "PUT", body: { ...p, extensions: csv(exts) } }),
    onSuccess: () => { toast.success("Screen recording saved."); void qc.invalidateQueries({ queryKey: ["screen-policy", tid] }); void qc.invalidateQueries({ queryKey: ["screen-me"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isError) return <Card><p className="p-5 text-sm" role="alert">The screen recording settings could not be loaded.</p></Card>;
  if (!p || !q.data) return <Skeleton className="h-64" />;
  const set = (patch: Partial<ScreenPolicy>) => setP({ ...p, ...patch });
  const ids = p.queue_ids ?? [];
  const reworded = q.data.policy.notice.trim() !== p.notice.trim();
  return (
    <Card data-testid="screen-policy-card">
      <CardHeader title="Screen recording" description="Records the agent's screen together with their recorded calls, for coaching and quality reviews. Only agents who agreed are recorded. It stops during payments, when the call recording is paused and when the call ends. Check what the law and your agreements with staff ask for before you turn it on." />
      <fieldset disabled={!admin} className="space-y-5 px-5 pb-5">
        {!q.data.available && (
          <p role="status" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
            Screens can show customer data, so they are only stored encrypted. Recordings are not encrypted on this system yet, so screen recording can't be turned on.
          </p>
        )}
        <Field label="Record screens">
          <Select value={p.mode} onValueChange={(v) => set({ mode: v as ScreenPolicy["mode"] })} disabled={!admin || (!q.data.available && p.mode === "off")}
            options={[{ value: "off", label: "Nobody's" }, { value: "selected", label: "Only for the queues and extensions below" }, { value: "always", label: "Everybody's, on every recorded call" }]} />
        </Field>
        {p.mode !== "off" && (
          <>
            {p.mode === "selected" && (
              <>
                {!!queues.data?.items.length && (
                  <Field label="Queues" hint="Whoever answers a call from these queues.">
                    <div className="flex flex-wrap gap-2">
                      {queues.data.items.map((x) => {
                        const on = ids.includes(x.id);
                        return (
                          <button key={x.id} type="button" aria-pressed={on} onClick={() => set({ queue_ids: on ? ids.filter((i) => i !== x.id) : [...ids, x.id] })}
                            className={cn("rounded-full border px-3 py-1 text-[12.5px]", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:bg-muted")}>
                            {x.display_name || x.name}
                          </button>
                        );
                      })}
                    </div>
                  </Field>
                )}
                <Field label="Extensions" hint="On all their recorded calls. Separate with commas.">
                  <Input value={exts} onChange={(e) => setExts(e.target.value)} placeholder="1001, 1002" />
                </Field>
              </>
            )}
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Keep for (days)" hint="0 = as long as the call recording. Never longer than that.">
                <Input type="number" min={0} max={3650} value={p.retention_days} onChange={(e) => set({ retention_days: Math.max(0, Number(e.target.value) || 0) })} />
              </Field>
              <Field label="Sharpness">
                <Select value={String(p.max_height)} onValueChange={(v) => set({ max_height: Number(v) })} options={[{ value: "720", label: "720 lines (smaller)" }, { value: "1080", label: "1080 lines (small text)" }]} />
              </Field>
              <Field label="Pictures per second">
                <Select value={String(p.fps)} onValueChange={(v) => set({ fps: Number(v) })} options={[...new Set([2, 5, 10, p.fps])].sort((a, b) => a - b).map((v) => ({ value: String(v), label: String(v) }))} />
              </Field>
            </div>
            <Field label="Notice" hint="Agents read this and answer before anything is recorded. Write it in the languages your agents read.">
              <Textarea rows={4} dir="auto" value={p.notice} onChange={(e) => set({ notice: e.target.value })} />
            </Field>
            {reworded && <p className="text-[12.5px] text-warning">New words need a new answer: nobody's screen is recorded until they have agreed again.</p>}
          </>
        )}
        {admin ? <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></div>
          : <p className="text-[12.5px] text-muted-fg">Only admins can change these settings.</p>}
      </fieldset>
      {admin && !!consents.data?.items?.length && (
        <div className="border-t border-border px-5 py-4">
          <h3 className="mb-2 text-[13px] font-medium">Answers</h3>
          <ul className="divide-y divide-border text-[13px]" data-testid="screen-consents">
            {consents.data.items.map((c) => (
              <li key={c.user_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                <span className="min-w-0 flex-1 truncate">{c.name ?? "Former user"}</span>
                {c.decision === "accepted" && c.notice_hash !== q.data.notice_hash ? <Badge tone="warning">Agreed to earlier words</Badge> : <Badge tone={ANSWER[c.decision].tone}>{ANSWER[c.decision].label}</Badge>}
                <time className="text-[12px] text-muted-fg" dateTime={c.at}>{new Date(c.at).toLocaleString("en-GB", { timeZone: displayZone(), day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
