import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Ban, BellRing, Check, Unlock } from "lucide-react";
import { api, post } from "@/lib/api";
import { relative } from "@/lib/format";
import { fe } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { CLASS_LABEL, ClassBadge, ClassPicker, money, useSave, type Options } from "./shared";
import { subjectText } from "./Quotas";
import { useSettings } from "./Inbound";

interface Block {
  id: string; subject_type: string; subject_id: string; classes: string[]; reason: "quota" | "fraud" | "manual"; quota_name: string | null;
  message: string; created_at: string; until: string | null; lifted_at: string | null; active: boolean;
}
interface Alert { id: string; kind: string; subject_type: string | null; subject_id: string | null; message: string; created_at: string; acknowledged_at: string | null }
interface ReportRow { key: string; calls: number; seconds: string; billed_seconds: string; cost: string; unrated: number; currency: string | null }
interface Charge {
  cdr_id: number; start_stamp: string; extension: string | null; dialed_e164: string; call_class: string; trunk_name: string | null;
  rate_prefix: string | null; billsec: number; billed_seconds: number; cost: string | null; currency: string;
}

const KIND: Record<string, { label: string; tone: "warning" | "danger" | "success" | "info" }> = {
  quota_warning: { label: "Quota warning", tone: "warning" }, quota_reached: { label: "Quota reached", tone: "danger" },
  fraud_intl_rate: { label: "Fraud: call rate", tone: "danger" }, fraud_intl_cost: { label: "Fraud: spend", tone: "danger" },
  fraud_high_risk: { label: "High-risk number", tone: "danger" }, blocked: { label: "Blocked", tone: "danger" }, unblocked: { label: "Unblocked", tone: "success" },
};
const DENIED: Record<string, string> = {
  denied_rule_block: "Blocked by a rule", denied_class_not_allowed: "Not allowed by profile", denied_number_blocked: "Number on the blocked list",
  denied_external_calls_off: "Outside calls off", denied_blocked_quota: "Quota block", denied_blocked_fraud: "Fraud guard", denied_blocked_manual: "Admin block",
  denied_no_rule: "No rule matched", denied_no_route: "No trunk", denied_limit: "Too many calls at once", denied_anonymous: "Hidden caller rejected", denied_caller_blocked: "Blocked caller",
};
const GROUPS = [
  { value: "extension", label: "Extension" }, { value: "class", label: "Number type" }, { value: "destination", label: "Destination" },
  { value: "trunk", label: "Trunk" }, { value: "day", label: "Day" },
];

function range(preset: string): { from: string; to: string } {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (preset === "today") return { from: start.toISOString(), to: new Date(start.getTime() + 86_400_000).toISOString() };
  if (preset === "7d") return { from: new Date(start.getTime() - 6 * 86_400_000).toISOString(), to: new Date(start.getTime() + 86_400_000).toISOString() };
  if (preset === "last_month") {
    const a = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return { from: a.toISOString(), to: new Date(now.getFullYear(), now.getMonth(), 1).toISOString() };
  }
  return { from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), to: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString() };
}

export function UsageTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  return (
    <div className="space-y-6">
      <AlertsCard tid={tid} opts={opts} isAdmin={isAdmin} />
      <BlocksCard tid={tid} opts={opts} isAdmin={isAdmin} />
      <ReportCard tid={tid} opts={opts} />
      <ChargesCard tid={tid} opts={opts} />
    </div>
  );
}

export const useAlerts = (tid: string) =>
  useQuery({ queryKey: ["callrules-alerts", tid], queryFn: () => api<{ items: Alert[]; unacknowledged: number }>(`/tenants/${tid}/call-rules/alerts`), refetchInterval: 30_000 });

function AlertsCard({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useAlerts(tid);
  const ack = useSave(tid, (ids?: string[]) => post(`/tenants/${tid}/call-rules/alerts/ack`, ids ? { ids } : {}));
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><BellRing className="h-4 w-4 text-primary" />Alerts{q.data?.unacknowledged ? <Badge tone="danger">{q.data.unacknowledged} new</Badge> : null}</span>}
        description="Quota warnings, blocks and fraud-guard trips. Each alert is also published to integrations as callpolicy.alert."
        action={isAdmin && !!q.data?.unacknowledged && <Button size="sm" variant="secondary" loading={ack.isPending} onClick={() => ack.mutate(undefined)}><Check className="h-4 w-4" />Mark all read</Button>} />
      <div className="mt-3">
        {!items.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No alerts.</p> : (
          <div className="max-h-72 overflow-y-auto scroll-thin">
            <Table>
              <tbody>
                {items.slice(0, 50).map((a) => (
                  <tr key={a.id} className={a.acknowledged_at ? "opacity-60" : ""}>
                    <Td className="w-40"><Badge tone={KIND[a.kind]?.tone ?? "info"}>{KIND[a.kind]?.label ?? a.kind}</Badge></Td>
                    <Td className="text-[13px]">{a.message}<div className="text-[12px] text-muted-fg">{subjectText(a.subject_type, a.subject_id, opts)}</div></Td>
                    <Td className="w-32 text-[12.5px] text-muted-fg">{relative(a.created_at)}</Td>
                    <Td className="w-12">{isAdmin && !a.acknowledged_at && <Button size="iconSm" variant="ghost" aria-label="Mark read" onClick={() => ack.mutate([a.id])}><Check className="h-4 w-4" /></Button>}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
    </Card>
  );
}

function BlocksCard({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-blocks", tid], queryFn: () => api<{ items: Block[] }>(`/tenants/${tid}/call-rules/blocks`), refetchInterval: 30_000 });
  const lift = useSave(tid, (id: string) => post(`/tenants/${tid}/call-rules/blocks/${id}/lift`), "Block lifted; calls go out again within a minute");
  const [adding, setAdding] = useState(false);
  const items = q.data?.items ?? [];
  const active = items.filter((b) => b.active);
  return (
    <Card>
      <CardHeader title="Blocks" description="Outside calls stopped by a quota, the fraud guard or an administrator. Emergency and internal calls always go through."
        action={isAdmin && <Button size="sm" variant="secondary" onClick={() => setAdding(true)}><Ban className="h-4 w-4" />Block calls</Button>} />
      <div className="mt-3">
        {!items.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">Nothing is blocked.</p> : (
          <Table>
            <thead><tr><Th>Who</Th><Th>Calls to</Th><Th>Why</Th><Th>Until</Th><Th className="w-28" /></tr></thead>
            <tbody>
              {[...active, ...items.filter((b) => !b.active).slice(0, 10)].map((b) => (
                <tr key={b.id} className={b.active ? "" : "opacity-55"}>
                  <Td className="text-[13px]">{subjectText(b.subject_type, b.subject_id, opts)}</Td>
                  <Td><div className="flex flex-wrap gap-1">{b.classes.length ? b.classes.map((c) => <ClassBadge key={c} c={c} />) : <span className="text-[12.5px]">All outside numbers</span>}</div></Td>
                  <Td className="text-[12.5px]"><Badge tone={b.reason === "manual" ? "neutral" : "danger"}>{b.reason === "quota" ? "Quota" : b.reason === "fraud" ? "Fraud guard" : "Admin"}</Badge> {b.message}</Td>
                  <Td className="text-[12.5px] text-muted-fg">{b.lifted_at ? `Lifted ${relative(b.lifted_at)}` : b.until ? new Date(b.until).toLocaleString() : "Until lifted"}</Td>
                  <Td>{isAdmin && b.active && <Button size="sm" variant="secondary" onClick={() => lift.mutate(b.id)}><Unlock className="h-4 w-4" />Lift</Button>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
      {adding && <BlockDialog tid={tid} opts={opts} onClose={() => setAdding(false)} />}
    </Card>
  );
}

function BlockDialog({ tid, opts, onClose }: { tid: string; opts: Options | undefined; onClose: () => void }) {
  const [f, setF] = useState({ subject_type: "extension", subject_id: "", classes: ["international", "premium", "high_risk"] as string[], message: "", hours: "" });
  const save = useSave(tid, () => post(`/tenants/${tid}/call-rules/blocks`, {
    subject_type: f.subject_type, subject_id: f.subject_type === "company" ? "" : f.subject_id, classes: f.classes, message: f.message,
    until: f.hours ? new Date(Date.now() + Number(f.hours) * 3_600_000).toISOString() : null,
  }), "Blocked");
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Block outside calls"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="danger" loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Block</Button></>}>
      <div className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Who"><Select value={f.subject_type} onValueChange={(v) => setF({ ...f, subject_type: v, subject_id: "" })}
            options={[{ value: "extension", label: "One extension" }, { value: "department", label: "A department" }, { value: "company", label: "The whole company" }]} /></Field>
          {f.subject_type !== "company" && (
            <Field label={f.subject_type === "department" ? "Department" : "Extension"} error={fe(save.error, "subject_id")}>
              <Select value={f.subject_id} onValueChange={(v) => setF({ ...f, subject_id: v })} placeholder="Choose"
                options={f.subject_type === "department" ? (opts?.departments ?? []).map((d) => ({ value: d.id, label: d.name }))
                  : (opts?.extensions ?? []).map((x) => ({ value: x.extension, label: `${x.extension}${x.display_name ? ` ${x.display_name}` : ""}` }))} />
            </Field>
          )}
        </div>
        <Field label="Calls to" hint="None picked = every outside number"><ClassPicker value={f.classes} onChange={(v) => setF({ ...f, classes: v })} /></Field>
        <Field label="Reason" error={fe(save.error, "message")}><Input value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} placeholder="Suspicious calls at night" autoFocus /></Field>
        <Field label="For how many hours" hint="Empty = until lifted"><Input type="number" min={1} value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })} placeholder="Until lifted" /></Field>
      </div>
    </Dialog>
  );
}

function ReportCard({ tid, opts }: { tid: string; opts: Options | undefined }) {
  const [preset, setPreset] = useState("month");
  const [group, setGroup] = useState("extension");
  const r = useMemo(() => range(preset), [preset]);
  const cur = useSettings(tid).data?.currency ?? "AED";
  const q = useQuery({
    queryKey: ["callrules-report", tid, preset, group],
    queryFn: () => api<{ rows: ReportRow[]; denied: Array<{ reason: string; calls: number }> }>(`/tenants/${tid}/call-rules/report?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}&group_by=${group}`),
  });
  const rows = q.data?.rows ?? [];
  const total = rows.reduce((a, x) => ({ calls: a.calls + x.calls, secs: a.secs + Number(x.billed_seconds), cost: a.cost + Number(x.cost) }), { calls: 0, secs: 0, cost: 0 });
  const keyText = (k: string) => group === "class" ? CLASS_LABEL[k] ?? k : group === "extension" && k !== "(forwarded)" ? subjectText("extension", k, opts) : k;
  const csv = () => {
    const lines = [["key", "calls", "billed_minutes", "cost", "currency"].join(","), ...rows.map((x) => [JSON.stringify(keyText(x.key)), x.calls, (Number(x.billed_seconds) / 60).toFixed(1), Number(x.cost).toFixed(4), x.currency ?? cur].join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([`${lines.join("\n")}\n`], { type: "text/csv" }));
    a.download = `call-costs-${group}-${preset}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Card>
      <CardHeader title="Call costs" description="Answered outside calls, priced when they end."
        action={<div className="flex items-center gap-2">
          <div className="w-36"><Select value={preset} onValueChange={setPreset} options={[{ value: "today", label: "Today" }, { value: "7d", label: "Last 7 days" }, { value: "month", label: "This month" }, { value: "last_month", label: "Last month" }]} /></div>
          <div className="w-36"><Select value={group} onValueChange={setGroup} options={GROUPS} /></div>
          <Button size="sm" variant="secondary" disabled={!rows.length} onClick={csv}>CSV</Button>
        </div>} />
      <div className="mt-4 grid gap-3 px-5 sm:grid-cols-3">
        <Stat label="Calls" value={total.calls.toLocaleString()} />
        <Stat label="Billed minutes" value={Math.round(total.secs / 60).toLocaleString()} />
        <Stat label="Cost" value={money(total.cost, cur)} />
      </div>
      <div className="mt-4 grid gap-6 pb-5 lg:grid-cols-[1fr_280px]">
        {!rows.length ? <EmptyState title="No priced calls" description="Answered outside calls appear here once they end." /> : (
          <div className="max-h-[420px] overflow-y-auto scroll-thin">
            <Table>
              <thead><tr><Th>{GROUPS.find((g) => g.value === group)?.label}</Th><Th className="text-right">Calls</Th><Th className="text-right">Minutes</Th><Th className="text-right">Cost</Th><Th className="w-40" /></tr></thead>
              <tbody>
                {rows.map((x) => (
                  <tr key={x.key}>
                    <Td className={group === "destination" ? "font-mono text-[12.5px]" : "text-[13px]"}>{group === "class" ? <ClassBadge c={x.key} /> : keyText(x.key)}</Td>
                    <Td className="tabular text-right">{x.calls}</Td>
                    <Td className="tabular text-right">{Math.round(Number(x.billed_seconds) / 60).toLocaleString()}</Td>
                    <Td className="tabular text-right">{money(x.cost, x.currency ?? cur)}{x.unrated ? <div className="text-[11.5px] text-warning">{x.unrated} not priced</div> : null}</Td>
                    <Td><div className="h-1.5 w-full rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${total.cost ? (Number(x.cost) * 100) / total.cost : 0}%` }} /></div></Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <div className="px-5 lg:pl-0">
          <p className="mb-2 text-[13px] font-medium">Refused calls</p>
          {!q.data?.denied.length ? <p className="text-[12.5px] text-muted-fg">None in this period.</p> : (
            <div className="space-y-1.5">
              {q.data.denied.map((d) => (
                <div key={d.reason} className="flex justify-between gap-2 text-[12.5px]"><span>{DENIED[d.reason] ?? d.reason}</span><span className="tabular font-medium">{d.calls}</span></div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div className="rounded-lg border border-border px-4 py-3"><div className="text-[12px] text-muted-fg">{label}</div><div className="tabular mt-0.5 text-[18px] font-semibold">{value}</div></div>
);

function ChargesCard({ tid, opts }: { tid: string; opts: Options | undefined }) {
  const [ext, setExt] = useState("all");
  const q = useQuery({ queryKey: ["callrules-charges", tid, ext], queryFn: () => api<{ items: Charge[] }>(`/tenants/${tid}/call-rules/charges?limit=100${ext !== "all" ? `&extension=${ext}` : ""}`) });
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title="Priced calls" description="The latest answered outside calls with their price."
        action={<div className="w-52"><Select value={ext} onValueChange={setExt} options={[{ value: "all", label: "Everyone" }, ...(opts?.extensions ?? []).map((x) => ({ value: x.extension, label: `${x.extension}${x.display_name ? ` ${x.display_name}` : ""}` }))]} /></div>} />
      <div className="mt-3">
        {!items.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No priced calls yet.</p> : (
          <div className="max-h-[420px] overflow-y-auto scroll-thin">
            <Table>
              <thead><tr><Th>When</Th><Th>From</Th><Th>Number</Th><Th>Type</Th><Th>Trunk</Th><Th className="text-right">Talk</Th><Th className="text-right">Cost</Th></tr></thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.cdr_id}>
                    <Td className="text-[12.5px] text-muted-fg">{new Date(c.start_stamp).toLocaleString()}</Td>
                    <Td className="font-mono text-[12.5px]">{c.extension ?? "–"}</Td>
                    <Td className="font-mono text-[12.5px]">{c.dialed_e164}</Td>
                    <Td><ClassBadge c={c.call_class} /></Td>
                    <Td className="text-[12.5px]">{c.trunk_name ?? "–"}</Td>
                    <Td className="tabular text-right text-[12.5px]">{Math.floor(c.billsec / 60)}:{String(c.billsec % 60).padStart(2, "0")}{c.billed_seconds !== c.billsec && <span className="text-muted-fg"> ({c.billed_seconds} s billed)</span>}</Td>
                    <Td className="tabular text-right">{c.cost === null ? <span className="text-warning">No rate</span> : money(c.cost, c.currency)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
    </Card>
  );
}

