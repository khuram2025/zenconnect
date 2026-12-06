import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { ClassBadge, ClassPicker, money, put, useSave, type Options } from "./shared";
import { useSettings, type CallSettings } from "./Inbound";

type Subject = "company" | "department" | "extension";
export interface Quota {
  id: string; name: string; enabled: boolean; subject_type: Subject; subject_id: string; period: "day" | "month";
  max_cost: string | null; max_minutes: number | null; classes: string[]; warn_percent: number; action: "alert" | "block";
  used_cost: string; used_seconds: string;
}

export function subjectText(type: string | null, id: string | null, opts: Options | undefined) {
  if (!type || type === "company") return "Whole company";
  if (type === "department") return `Department ${opts?.departments.find((d) => d.id === id)?.name ?? "(deleted)"}`;
  const x = opts?.extensions.find((e) => e.extension === id);
  return `Ext ${id}${x?.display_name ? ` ${x.display_name}` : ""}`;
}

export function QuotasTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-quotas", tid], queryFn: () => api<{ items: Quota[] }>(`/tenants/${tid}/call-rules/quotas`), refetchInterval: 30_000 });
  const settings = useSettings(tid);
  const cur = settings.data?.currency ?? "AED";
  const [edit, setEdit] = useState<Quota | "new" | null>(null);
  const [delQ, setDelQ] = useState<Quota | null>(null);
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/quotas/${id}`), "Quota deleted");
  const toggle = useSave(tid, (x: Quota) => patch(`/tenants/${tid}/call-rules/quotas/${x.id}`, { enabled: !x.enabled }));
  const items = q.data?.items ?? [];
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Spending and minutes quotas" description="Limits per day or month for the company, a department or one extension. You get a warning at the warning level; at 100% outside calls are blocked until the period ends, or only an alert is raised. Emergency and internal calls are never blocked."
          action={isAdmin && <Button size="sm" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Add quota</Button>} />
        <div className="mt-3">
          {!items.length ? <EmptyState title="No quotas" description="Example: 2,000 AED a month for the company, 30 international minutes a day per agent." /> : (
            <Table>
              <thead><tr><Th>Quota</Th><Th>For</Th><Th>Limit</Th><Th className="w-64">Used this {""}period</Th><Th>At the limit</Th><Th className="w-28" /></tr></thead>
              <tbody>
                {items.map((x) => {
                  const pc = x.max_cost ? (Number(x.used_cost) * 100) / Number(x.max_cost) : 0;
                  const pm = x.max_minutes ? (Number(x.used_seconds) / 60 * 100) / x.max_minutes : 0;
                  return (
                    <tr key={x.id} className={x.enabled ? "" : "opacity-55"}>
                      <Td><div className="font-medium">{x.name}</div><div className="mt-0.5 flex flex-wrap gap-1">{x.classes.length ? x.classes.map((c) => <ClassBadge key={c} c={c} />) : <span className="text-[12px] text-muted-fg">All outside calls</span>}</div></Td>
                      <Td className="text-[12.5px]">{subjectText(x.subject_type, x.subject_id, opts)}</Td>
                      <Td className="tabular text-[12.5px]">
                        {x.max_cost && <div>{money(x.max_cost, cur)} a {x.period}</div>}
                        {x.max_minutes && <div>{x.max_minutes.toLocaleString()} min a {x.period}</div>}
                      </Td>
                      <Td>
                        {x.max_cost && <UseBar pct={pc} warn={x.warn_percent} label={money(x.used_cost, cur)} />}
                        {x.max_minutes && <UseBar pct={pm} warn={x.warn_percent} label={`${Math.round(Number(x.used_seconds) / 60).toLocaleString()} min`} />}
                      </Td>
                      <Td>{x.action === "block" ? <Badge tone="danger">Block calls</Badge> : <Badge tone="warning">Alert only</Badge>}</Td>
                      <Td>{isAdmin && <div className="flex justify-end gap-0.5">
                        <Switch checked={x.enabled} onCheckedChange={() => toggle.mutate(x)} />
                        <Button size="iconSm" variant="ghost" aria-label="Edit" onClick={() => setEdit(x)}><Pencil className="h-4 w-4" /></Button>
                        <Button size="iconSm" variant="ghost" aria-label="Delete" onClick={() => setDelQ(x)}><Trash2 className="h-4 w-4" /></Button>
                      </div>}</Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </div>
      </Card>
      {settings.data && <ControlCard tid={tid} s={settings.data} isAdmin={isAdmin} />}
      {edit && <QuotaDialog tid={tid} opts={opts} quota={edit === "new" ? null : edit} currency={cur} onClose={() => setEdit(null)} />}
      <ConfirmDelete open={!!delQ} title={`Delete "${delQ?.name}"?`} description="Blocks it put in place are lifted." busy={remove.isPending}
        onCancel={() => setDelQ(null)} onConfirm={() => delQ && remove.mutate(delQ.id, { onSuccess: () => setDelQ(null) })} />
    </div>
  );
}

function UseBar({ pct, warn, label }: { pct: number; warn: number; label: string }) {
  const p = Math.min(100, Math.max(0, pct));
  return (
    <div className="mb-1 last:mb-0">
      <div className="flex justify-between text-[12px]"><span className="tabular">{label}</span><span className="tabular text-muted-fg">{Math.round(pct)}%</span></div>
      <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", pct >= 100 ? "bg-danger" : pct >= warn ? "bg-warning" : "bg-primary")} style={{ width: `${p}%` }} />
      </div>
    </div>
  );
}

function QuotaDialog({ tid, opts, quota, currency, onClose }: { tid: string; opts: Options | undefined; quota: Quota | null; currency: string; onClose: () => void }) {
  const [f, setF] = useState({
    name: quota?.name ?? "", subject_type: quota?.subject_type ?? "company" as Subject, subject_id: quota?.subject_id ?? "", period: quota?.period ?? "month",
    max_cost: quota?.max_cost ? String(Number(quota.max_cost)) : "", max_minutes: quota?.max_minutes ? String(quota.max_minutes) : "",
    classes: quota?.classes ?? [], warn_percent: String(quota?.warn_percent ?? 80), action: quota?.action ?? "block",
  });
  const save = useSave(tid, () => {
    const body = {
      name: f.name, subject_type: f.subject_type, subject_id: f.subject_type === "company" ? "" : f.subject_id, period: f.period,
      max_cost: f.max_cost ? Number(f.max_cost) : null, max_minutes: f.max_minutes ? Number(f.max_minutes) : null,
      classes: f.classes, warn_percent: Number(f.warn_percent) || 80, action: f.action,
    };
    return quota ? patch(`/tenants/${tid}/call-rules/quotas/${quota.id}`, body) : post(`/tenants/${tid}/call-rules/quotas`, body);
  }, "Quota saved");
  const err = save.error;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={quota ? `Edit ${quota.name}` : "New quota"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Monthly company budget" autoFocus /></Field>
        <Field label="Period"><Select value={f.period} onValueChange={(v) => setF({ ...f, period: v as "day" | "month" })} options={[{ value: "day", label: "Per day" }, { value: "month", label: "Per month" }]} /></Field>
        <Field label="For"><Select value={f.subject_type} onValueChange={(v) => setF({ ...f, subject_type: v as Subject, subject_id: "" })}
          options={[{ value: "company", label: "The whole company" }, { value: "department", label: "A department" }, { value: "extension", label: "One extension" }]} /></Field>
        {f.subject_type !== "company" ? (
          <Field label={f.subject_type === "department" ? "Department" : "Extension"} error={fe(err, "subject_id")}>
            <Select value={f.subject_id} onValueChange={(v) => setF({ ...f, subject_id: v })} placeholder="Choose"
              options={f.subject_type === "department" ? (opts?.departments ?? []).map((d) => ({ value: d.id, label: d.name }))
                : (opts?.extensions ?? []).map((x) => ({ value: x.extension, label: `${x.extension}${x.display_name ? ` ${x.display_name}` : ""}` }))} />
          </Field>
        ) : <div />}
        <Field label={`Spend limit (${currency})`} hint="Needs rate tables to price calls" error={fe(err, "max_cost")}>
          <Input type="number" min={0} step="any" value={f.max_cost} onChange={(e) => setF({ ...f, max_cost: e.target.value })} placeholder="No spend limit" />
        </Field>
        <Field label="Minutes limit" hint="Billed minutes of answered outside calls" error={fe(err, "max_minutes")}>
          <Input type="number" min={1} value={f.max_minutes} onChange={(e) => setF({ ...f, max_minutes: e.target.value })} placeholder="No minutes limit" />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Counts calls to" hint="None picked = every outside call">
            <ClassPicker value={f.classes} onChange={(v) => setF({ ...f, classes: v })} />
          </Field>
        </div>
        <Field label="Warn at (%)" error={fe(err, "warn_percent")}><Input type="number" min={1} max={99} value={f.warn_percent} onChange={(e) => setF({ ...f, warn_percent: e.target.value })} /></Field>
        <Field label="At 100%"><Select value={f.action} onValueChange={(v) => setF({ ...f, action: v as "alert" | "block" })}
          options={[{ value: "block", label: "Block these calls until the period ends" }, { value: "alert", label: "Only raise an alert" }]} /></Field>
      </div>
    </Dialog>
  );
}

/** Company-wide call control: concurrent limit, fraud guard, alert e-mails, currency and time zone. */
function ControlCard({ tid, s, isAdmin }: { tid: string; s: CallSettings; isAdmin: boolean }) {
  const init = () => ({
    max_concurrent_external: s.max_concurrent_external ? String(s.max_concurrent_external) : "",
    fraud_intl_calls_per_hour: s.fraud_intl_calls_per_hour ? String(s.fraud_intl_calls_per_hour) : "",
    fraud_intl_cost_per_day: s.fraud_intl_cost_per_day ? String(Number(s.fraud_intl_cost_per_day)) : "",
    fraud_high_risk_alert: s.fraud_high_risk_alert, fraud_action: s.fraud_action, alert_emails: s.alert_emails.join(", "),
    currency: s.currency, time_zone: s.time_zone,
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [s]);
  const save = useSave(tid, () => put(`/tenants/${tid}/call-rules/settings`, {
    max_concurrent_external: f.max_concurrent_external ? Number(f.max_concurrent_external) : null,
    fraud_intl_calls_per_hour: f.fraud_intl_calls_per_hour ? Number(f.fraud_intl_calls_per_hour) : null,
    fraud_intl_cost_per_day: f.fraud_intl_cost_per_day ? Number(f.fraud_intl_cost_per_day) : null,
    fraud_high_risk_alert: f.fraud_high_risk_alert, fraud_action: f.fraud_action,
    alert_emails: f.alert_emails.split(/[\s,;]+/).filter(Boolean), currency: f.currency, time_zone: f.time_zone,
  }), "Saved");
  const err = save.error;
  const emailErr = Object.values((err as { errors?: { field: string; message: string }[] } | null)?.errors ?? []).find((e) => e.field.startsWith("alert_emails"))?.message;
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><ShieldAlert className="h-4 w-4 text-primary" />Call control and fraud guard</span>}
        description="Company-wide limits that stop runaway bills and toll fraud (hacked phones dialling premium or satellite numbers at night)." />
      <form className="mt-4 grid gap-4 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-3" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
        <Field label="Outside calls at once, whole company" hint="Empty = only trunk limits" error={fe(err, "max_concurrent_external")}>
          <Input type="number" min={1} disabled={!isAdmin} value={f.max_concurrent_external} onChange={(e) => setF({ ...f, max_concurrent_external: e.target.value })} placeholder="No limit" />
        </Field>
        <Field label="International calls per hour, company" hint="More than this trips the guard" error={fe(err, "fraud_intl_calls_per_hour")}>
          <Input type="number" min={1} disabled={!isAdmin} value={f.fraud_intl_calls_per_hour} onChange={(e) => setF({ ...f, fraud_intl_calls_per_hour: e.target.value })} placeholder="Off" />
        </Field>
        <Field label={`International spend per day (${s.currency})`} hint="More than this trips the guard" error={fe(err, "fraud_intl_cost_per_day")}>
          <Input type="number" min={0} step="any" disabled={!isAdmin} value={f.fraud_intl_cost_per_day} onChange={(e) => setF({ ...f, fraud_intl_cost_per_day: e.target.value })} placeholder="Off" />
        </Field>
        <Field label="When the guard trips">
          <Select value={f.fraud_action} disabled={!isAdmin} onValueChange={(v) => setF({ ...f, fraud_action: v as "alert" | "block" })}
            options={[{ value: "alert", label: "Alert only" }, { value: "block", label: "Block international calls until an admin lifts it" }]} />
        </Field>
        <Field label="Alert e-mails" hint="Kept for e-mail alerts, which are not sent yet. Alerts show on the Usage tab." error={emailErr}>
          <Input disabled={!isAdmin} value={f.alert_emails} onChange={(e) => setF({ ...f, alert_emails: e.target.value })} placeholder="it@company.com" />
        </Field>
        <div className="grid grid-cols-[90px_1fr] gap-3">
          <Field label="Currency" error={fe(err, "currency")}><Input disabled={!isAdmin} maxLength={3} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></Field>
          <Field label="Time zone" hint="Days and months start here" error={fe(err, "time_zone")}><Input disabled={!isAdmin} value={f.time_zone} onChange={(e) => setF({ ...f, time_zone: e.target.value })} /></Field>
        </div>
        <label className="flex items-center gap-2 text-[13px] sm:col-span-2 lg:col-span-3">
          <Switch disabled={!isAdmin} checked={f.fraud_high_risk_alert} onCheckedChange={(v) => setF({ ...f, fraud_high_risk_alert: v })} />
          Alert on every answered call to a high-risk number (satellite, premium international, known fraud destinations)
        </label>
        {isAdmin && <div className="sm:col-span-2 lg:col-span-3"><Button type="submit" loading={save.isPending}>Save</Button></div>}
      </form>
    </Card>
  );
}
