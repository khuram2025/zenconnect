// Who supervisors see (build plan P6-05 "roles scoped by queue", migration 115, ADR 0035 s8). Server: routes/access.ts.
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/misc";

type See = "company" | "own_queues";

export interface AccessPolicy {
  supervisors_see: See;
  updated_at: string | null;
  supervisors: { id: string; display_name: string; email: string; extension: string | null; queues: string[] }[];
  queues_without_supervisor: string[];
  limited: string[];
  refused: string[];
}

const OPTIONS: { value: See; label: string; hint: string }[] = [
  { value: "company", label: "The whole company", hint: "Every supervisor sees all queues, agents and calls." },
  { value: "own_queues", label: "Only the queues they supervise", hint: "Set on each queue under Routing > Queues, in Supervisors and notifications. Administrators still see everything." },
];

export function SupervisorScopeCard({ tid, readOnly = false }: { tid: string; readOnly?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["access-policy", tid], queryFn: () => api<AccessPolicy>(`/tenants/${tid}/access-policy`) });
  const [see, setSee] = useState<See | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q.data) setSee(q.data.supervisors_see); }, [q.data]);
  const p = q.data;
  const dirty = !!p && see !== p.supervisors_see;
  const noQueues = p?.supervisors.filter((s) => s.queues.length === 0) ?? [];

  async function save() {
    if (!see) return;
    setBusy(true);
    try {
      const r = await api<AccessPolicy>(`/tenants/${tid}/access-policy`, { method: "PUT", body: { supervisors_see: see } });
      qc.setQueryData(["access-policy", tid], r);
      await qc.invalidateQueries({ queryKey: ["access-report", tid] });
      toast.success("Saved. Supervisors see the change when they next open or reload a page.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-5" data-testid="supervisor-scope">
      <CardHeader title="Who supervisors see" description="Supervisors can watch the whole contact center, or only the queues they look after." />
      <CardBody>
        {!p || !see ? <Skeleton className="h-32" /> : (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <fieldset disabled={readOnly} className="min-w-0 space-y-5">
            <fieldset className="space-y-3">
              <legend className="sr-only">Supervisors see</legend>
              {OPTIONS.map((o) => (
                <label key={o.value} className="flex cursor-pointer items-start gap-3 text-[13.5px]">
                  <input type="radio" name="supervisors-see" value={o.value} checked={see === o.value} onChange={() => setSee(o.value)} className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" />
                  <span>
                    <span className="font-medium">{o.label}</span>
                    <span className="block text-[12.5px] text-muted-fg">{o.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            {see === "own_queues" && (
              <div className="rounded-md border border-border p-3 text-[13px]">
                <p><span className="font-medium">Limited to their queues:</span> {p.limited.join(", ")}.</p>
                <p className="mt-1"><span className="font-medium">Not available to them in this version:</span> {p.refused.join(", ")}.</p>
                {noQueues.length > 0 && (
                  <p className="mt-2 text-danger">
                    {noQueues.map((s) => s.display_name).join(", ")} {noQueues.length === 1 ? "supervises" : "supervise"} no queue yet and would see no calls.
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" loading={busy} disabled={!dirty}>Save</Button>
              {dirty && <Button type="button" variant="ghost" onClick={() => setSee(p.supervisors_see)}>Undo</Button>}
            </div>

            <div className="border-t border-border pt-4">
              <div className="text-[13.5px] font-semibold">Supervisors and their queues</div>
              {p.supervisors.length === 0 ? (
                <p className="mt-1 text-[13px] text-muted-fg">No supervisors yet (administrators are not listed).</p>
              ) : (
                <ul className="mt-2 divide-y divide-border">
                  {p.supervisors.map((s) => (
                    <li key={s.id} className="py-2">
                      <div className="font-medium">{s.display_name}</div>
                      <div className="break-words text-[12.5px] text-muted-fg">
                        {s.extension ? `Extension ${s.extension}` : "No extension"} · {s.queues.length ? s.queues.join(", ") : "no queue"}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {p.queues_without_supervisor.length > 0 && (
                <p className="mt-2 break-words text-[12.5px] text-muted-fg">Queues with no supervisor: {p.queues_without_supervisor.join(", ")}.</p>
              )}
            </div>
            </fieldset>
          </form>
        )}
      </CardBody>
    </Card>
  );
}
