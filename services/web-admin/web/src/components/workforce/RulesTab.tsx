import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fe } from "@/components/admin";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input, Label } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/misc";
import { Switch } from "@/components/ui/switch";
import { errorText } from "@/lib/api";
import { workforce, type Settings } from "@/lib/workforce";

type NumberKey = Exclude<keyof Settings, "trades_need_approval">;
const FIELDS: Array<{ key: NumberKey; label: string; hint: string; min: number; max: number }> = [
  { key: "sla_target_pct", label: "Calls to answer in time (%)", hint: "In time is each queue's own answer goal in seconds. 80 is the usual target.", min: 50, max: 99 },
  { key: "max_occupancy_pct", label: "Busiest an agent should be (%)", hint: "Time on calls and wrap-up while on queue. Above about 85% people tire and calls take longer.", min: 50, max: 100 },
  { key: "shrinkage_pct", label: "Extra agents for absence (%)", hint: "For sick days, late starts and unplanned breaks. Breaks in the shifts are already left out.", min: 0, max: 60 },
  { key: "adherence_grace_minutes", label: "Minutes off schedule that do not count", hint: "A shorter slip is forgiven. A longer one counts in full.", min: 0, max: 60 },
];

/** How agents needed and adherence are worked out. Administrators change it, supervisors read it. */
export function RulesTab({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["workforce", tid, "settings"], queryFn: () => workforce.settings(tid) });
  const [form, setForm] = useState<Settings | null>(null);
  useEffect(() => { if (data) setForm(data); }, [data]);
  const save = useMutation({
    mutationFn: () => workforce.saveSettings(tid, form!),
    onSuccess: () => { toast.success("Rules saved"); void qc.invalidateQueries({ queryKey: ["workforce", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (error) return <p className="text-[13px] text-danger">{errorText(error)}</p>;
  if (!form) return <Skeleton className="h-64" />;
  return (
    <Card className="max-w-2xl">
      <CardHeader title="Planning rules" description={admin ? "They apply to every queue." : "Set by your administrator."} />
      <CardBody className="space-y-5">
        <div className="grid gap-5 sm:grid-cols-2">
          {FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint} htmlFor={f.key} error={fe(save.error, f.key)}>
              <Input id={f.key} type="number" min={f.min} max={f.max} disabled={!admin} value={Number.isNaN(form[f.key]) ? "" : form[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.target.valueAsNumber })} />
            </Field>
          ))}
        </div>
        <div className="flex items-start gap-3">
          <Switch id="trades-approval" disabled={!admin} checked={form.trades_need_approval} onCheckedChange={(v) => setForm({ ...form, trades_need_approval: v })} />
          <div><Label htmlFor="trades-approval">A supervisor approves shift trades</Label><p className="mt-0.5 text-[12.5px] text-muted-fg">When off, the shifts change hands as soon as the colleague accepts.</p></div>
        </div>
        {admin && <Button loading={save.isPending} disabled={FIELDS.some((f) => Number.isNaN(form[f.key]))} onClick={() => save.mutate()}>Save rules</Button>}
      </CardBody>
    </Card>
  );
}
