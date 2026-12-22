import { displayZone } from "@/lib/zone";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Pencil, Plus, ShieldBan, ShieldCheck, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/api";
import { relative } from "@/lib/format";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { ChipPicker, move, put, useSave, type Options } from "./shared";

type Target = "extension" | "queue" | "ivr" | "voicemail" | "external" | "reject" | "busy";
type SchedState = "always" | "open" | "closed" | "holiday" | "not_open";
export interface InboundRule {
  id: string; name: string; priority: number; enabled: boolean; did_ids: string[]; caller_match: "any" | "numbers" | "anonymous";
  caller_patterns: string[]; schedule_id: string | null; schedule_name: string | null; schedule_state: SchedState;
  target_type: Target; target_value: string | null; description: string | null;
}
interface ListEntry { id: string; direction: "in" | "out"; kind: "allow" | "block"; pattern: string; note: string | null; expires_at: string | null; created_at: string }
export interface CallSettings {
  reject_anonymous: boolean; time_zone: string; currency: string; max_concurrent_external: number | null;
  fraud_intl_calls_per_hour: number | null; fraud_intl_cost_per_day: number | string | null; fraud_high_risk_alert: boolean;
  fraud_action: "alert" | "block"; alert_emails: string[];
}

export const useSettings = (tid: string) =>
  useQuery({ queryKey: ["callrules-settings", tid], queryFn: () => api<CallSettings>(`/tenants/${tid}/call-rules/settings`) });

const TARGET_LABEL: Record<Target, string> = {
  extension: "Ring an extension", queue: "Send to a queue", ivr: "Play an IVR", voicemail: "Voicemail of",
  external: "Forward to an outside number", reject: "Reject the call", busy: "Play busy",
};
const STATE_LABEL: Record<SchedState, string> = {
  always: "Any time", open: "When open", closed: "After hours (not holidays)", holiday: "On holidays", not_open: "After hours or holidays",
};

export function InboundTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-inbound", tid], queryFn: () => api<{ items: InboundRule[] }>(`/tenants/${tid}/call-rules/inbound`) });
  const [edit, setEdit] = useState<InboundRule | "new" | null>(null);
  const [delRule, setDelRule] = useState<InboundRule | null>(null);
  const order = useSave(tid, (ids: string[]) => put(`/tenants/${tid}/call-rules/inbound-order`, { ids }));
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/inbound/${id}`), "Rule deleted");
  const toggle = useSave(tid, (r: InboundRule) => patch(`/tenants/${tid}/call-rules/inbound/${r.id}`, { enabled: !r.enabled }));
  const items = q.data?.items ?? [];
  const dids = new Map((opts?.dids ?? []).map((d) => [d.id, d.e164]));
  const target = (r: InboundRule) => targetText(r.target_type, r.target_value, opts);

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Inbound rules" description="Checked from the top before a number's own destination. Use them for after-hours routing, VIP callers or sending one caller somewhere else. A call no rule matches goes where its number points on the Voice & chat page."
          action={isAdmin && <Button size="sm" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Add rule</Button>} />
        <div className="mt-3">
          {!items.length ? (
            <EmptyState title="No inbound rules" description="Each number rings its own destination. Add a rule to route by caller, by business hours or by holiday." />
          ) : (
            <Table>
              <thead><tr><Th className="w-12">#</Th><Th>Rule</Th><Th>Numbers called</Th><Th>Callers</Th><Th>When</Th><Th>Goes to</Th><Th className="w-40" /></tr></thead>
              <tbody>
                {items.map((r, i) => (
                  <tr key={r.id} className={r.enabled ? "" : "opacity-55"}>
                    <Td className="tabular text-muted-fg">{i + 1}</Td>
                    <Td><div className="font-medium">{r.name}</div>{r.description && <div className="text-[12px] text-muted-fg">{r.description}</div>}</Td>
                    <Td className="font-mono text-[12.5px]">{r.did_ids.length ? r.did_ids.map((d) => dids.get(d) ?? "?").join(", ") : <span className="font-sans text-muted-fg">All numbers</span>}</Td>
                    <Td className="text-[12.5px]">
                      {r.caller_match === "any" ? <span className="text-muted-fg">Anyone</span> : r.caller_match === "anonymous" ? "Hidden caller ID"
                        : <span className="font-mono">{r.caller_patterns.slice(0, 3).join(", ")}{r.caller_patterns.length > 3 ? ` +${r.caller_patterns.length - 3}` : ""}</span>}
                    </Td>
                    <Td className="text-[12.5px]">{r.schedule_state === "always" ? <span className="text-muted-fg">Any time</span> : <>{STATE_LABEL[r.schedule_state]}<div className="text-muted-fg">{r.schedule_name}</div></>}</Td>
                    <Td className="text-[12.5px]">{r.target_type === "reject" || r.target_type === "busy" ? <Badge tone="danger">{TARGET_LABEL[r.target_type]}</Badge> : target(r)}</Td>
                    <Td>
                      {isAdmin && (
                        <div className="flex items-center justify-end gap-0.5">
                          <Switch checked={r.enabled} onCheckedChange={() => toggle.mutate(r)} />
                          <Button size="iconSm" variant="ghost" aria-label="Move up" disabled={i === 0} onClick={() => order.mutate(move(items, i, -1).map((x) => x.id))}><ArrowUp className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Move down" disabled={i === items.length - 1} onClick={() => order.mutate(move(items, i, 1).map((x) => x.id))}><ArrowDown className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Edit" onClick={() => setEdit(r)}><Pencil className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Delete" onClick={() => setDelRule(r)}><Trash2 className="h-4 w-4" /></Button>
                        </div>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </div>
      </Card>
      <NumberListCard tid={tid} isAdmin={isAdmin} />
      {edit && <InboundDialog tid={tid} opts={opts} rule={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
      <ConfirmDelete open={!!delRule} title={`Delete "${delRule?.name}"?`} description="Calls it matched go to the next rule or the number's own destination." busy={remove.isPending}
        onCancel={() => setDelRule(null)} onConfirm={() => delRule && remove.mutate(delRule.id, { onSuccess: () => setDelRule(null) })} />
    </div>
  );
}

export function targetText(type: string, value: string | null, opts: Options | undefined): string {
  if (type === "reject" || type === "busy") return TARGET_LABEL[type as Target];
  if (type === "extension" || type === "voicemail") {
    const x = opts?.extensions.find((e) => e.extension === value);
    return `${type === "voicemail" ? "Voicemail " : "Ext "}${value}${x?.display_name ? ` ${x.display_name}` : ""}`;
  }
  if (type === "queue") return `Queue ${opts?.queues.find((x) => x.number === value)?.display_name ?? value}`;
  if (type === "ivr") return `IVR ${opts?.ivrs.find((x) => x.id === value)?.name ?? "(deleted)"}`;
  return `Forward to ${value}`;
}

function InboundDialog({ tid, opts, rule, onClose }: { tid: string; opts: Options | undefined; rule: InboundRule | null; onClose: () => void }) {
  const [f, setF] = useState({
    name: rule?.name ?? "", description: rule?.description ?? "", did_ids: rule?.did_ids ?? [],
    caller_match: rule?.caller_match ?? "any", caller_patterns: rule?.caller_patterns.join("\n") ?? "",
    schedule_id: rule?.schedule_id ?? "", schedule_state: rule?.schedule_state ?? "always",
    target_type: rule?.target_type ?? "extension", target_value: rule?.target_value ?? "",
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = useSave(tid, () => {
    const body = {
      name: f.name, description: f.description || null, did_ids: f.did_ids, caller_match: f.caller_match,
      caller_patterns: f.caller_match === "numbers" ? f.caller_patterns.split(/[\s,;]+/).filter(Boolean) : [],
      schedule_state: f.schedule_state, schedule_id: f.schedule_state === "always" ? null : f.schedule_id || null,
      target_type: f.target_type, target_value: f.target_type === "reject" || f.target_type === "busy" ? null : f.target_value || null,
    };
    return rule ? patch(`/tenants/${tid}/call-rules/inbound/${rule.id}`, body) : post(`/tenants/${tid}/call-rules/inbound`, body);
  }, rule ? "Rule saved" : "Rule added");
  const err = save.error;
  const valueOptions = (() => {
    switch (f.target_type) {
      case "extension": case "voicemail": return (opts?.extensions ?? []).map((x) => ({ value: x.extension, label: `${x.extension}${x.display_name ? ` ${x.display_name}` : ""}` }));
      case "queue": return (opts?.queues ?? []).map((x) => ({ value: x.number, label: `${x.display_name} (${x.number})` }));
      case "ivr": return (opts?.ivrs ?? []).map((x) => ({ value: x.id, label: x.name }));
      default: return null;
    }
  })();
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={rule ? `Edit ${rule.name}` : "New inbound rule"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="After hours to voicemail" autoFocus /></Field>
        <Field label="Note"><Input value={f.description} onChange={(e) => set("description", e.target.value)} placeholder="Optional" /></Field>
        <div className="sm:col-span-2">
          <Field label="When someone calls" hint="Pick none for every number" error={fe(err, "did_ids")}>
            <ChipPicker items={(opts?.dids ?? []).map((d) => ({ id: d.id, label: <span className="font-mono">{d.e164}</span> }))} value={f.did_ids}
              onChange={(v) => set("did_ids", v)} empty="No phone numbers yet. Add them on the Voice & chat page." />
          </Field>
        </div>
        <Field label="From">
          <Select value={f.caller_match} onValueChange={(v) => set("caller_match", v as typeof f.caller_match)}
            options={[{ value: "any", label: "Any caller" }, { value: "numbers", label: "These callers" }, { value: "anonymous", label: "Callers who hide their number" }]} />
        </Field>
        <Field label="During" error={fe(err, "schedule_state")}>
          <Select value={f.schedule_state} onValueChange={(v) => set("schedule_state", v as SchedState)}
            options={(Object.keys(STATE_LABEL) as SchedState[]).map((k) => ({ value: k, label: STATE_LABEL[k] }))} />
        </Field>
        {f.caller_match === "numbers" && (
          <div className="sm:col-span-2">
            <Field label="Caller numbers" hint="One per line. A trailing * matches a prefix: +9665*, 050*. Local forms are turned into +country code." error={fe(err, "caller_patterns")}>
              <Textarea className="font-mono" rows={4} value={f.caller_patterns} onChange={(e) => set("caller_patterns", e.target.value)} placeholder={"+971501234567\n+9665*"} />
            </Field>
            {Object.keys(fieldErrors(err)).filter((k) => k.startsWith("caller_patterns.")).map((k) => <p key={k} className="text-[12.5px] text-danger">{fieldErrors(err)[k]}</p>)}
          </div>
        )}
        {f.schedule_state !== "always" && (
          <Field label="Business hours" hint="Shared with IVRs; edit on the Business hours page" error={fe(err, "schedule_id")}>
            <Select value={f.schedule_id} onValueChange={(v) => set("schedule_id", v)} placeholder={opts?.schedules.length ? "Choose hours" : "No schedules yet"}
              options={(opts?.schedules ?? []).map((s) => ({ value: s.id, label: `${s.name} (${s.timezone})` }))} />
          </Field>
        )}
        <Field label="Send the call to">
          <Select value={f.target_type} onValueChange={(v) => setF((x) => ({ ...x, target_type: v as Target, target_value: "" }))}
            options={(Object.keys(TARGET_LABEL) as Target[]).map((k) => ({ value: k, label: TARGET_LABEL[k] }))} />
        </Field>
        {f.target_type !== "reject" && f.target_type !== "busy" && (
          <Field label={f.target_type === "external" ? "Outside number" : "Which one"} error={fe(err, "target_value")}
            hint={f.target_type === "external" ? "Goes out on your outbound rules; the original caller ID is kept when the trunk allows it" : undefined}>
            {valueOptions ? (
              <Select value={f.target_value} onValueChange={(v) => set("target_value", v)} placeholder="Choose" options={valueOptions} />
            ) : (
              <Input className="font-mono" value={f.target_value} onChange={(e) => set("target_value", e.target.value)} placeholder="+971501234567" />
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

/** Field errors keyed by field name from an API problem. */
function fieldErrors(err: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const errs = (err as { errors?: Array<{ field: string; message: string }> } | null)?.errors;
  for (const e of errs ?? []) out[e.field] = e.message;
  return out;
}

function NumberListCard({ tid, isAdmin }: { tid: string; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-numbers", tid], queryFn: () => api<{ items: ListEntry[] }>(`/tenants/${tid}/call-rules/numbers`) });
  const settings = useSettings(tid);
  const [f, setF] = useState({ direction: "in" as "in" | "out", kind: "block" as "allow" | "block", pattern: "", note: "" });
  const add = useSave(tid, () => post(`/tenants/${tid}/call-rules/numbers`, { ...f, note: f.note || null }), "Added");
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/numbers/${id}`));
  const anon = useSave(tid, (v: boolean) => put(`/tenants/${tid}/call-rules/settings`, { reject_anonymous: v }), "Saved");
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title="Blocked and allowed numbers"
        description="Blocked incoming callers are refused before any rule. Blocked outgoing numbers cannot be dialled by anyone. Allowed outgoing numbers can be dialled by everyone, whatever their permission profile (but quotas still apply). A trailing * blocks a whole prefix." />
      <div className="mx-5 mt-3 flex items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
        <div>
          <div className="text-[13px] font-medium">Reject callers who hide their number</div>
          <div className="text-[12.5px] text-muted-fg">Anonymous incoming calls hear a short message and are refused. Inbound rules for hidden callers are skipped.</div>
        </div>
        <Switch checked={!!settings.data?.reject_anonymous} disabled={!isAdmin || !settings.data} onCheckedChange={(v) => anon.mutate(v)} />
      </div>
      {isAdmin && (
        <form className="mt-4 grid items-end gap-2 px-5 sm:grid-cols-[0.9fr_0.8fr_1.2fr_1.2fr_auto]" onSubmit={(e) => { e.preventDefault(); add.mutate(undefined, { onSuccess: () => setF((x) => ({ ...x, pattern: "", note: "" })) }); }}>
          <Field label="Direction"><Select value={f.direction} onValueChange={(v) => setF((x) => ({ ...x, direction: v as "in" | "out" }))} options={[{ value: "in", label: "Incoming caller" }, { value: "out", label: "Dialled number" }]} /></Field>
          <Field label="List"><Select value={f.kind} onValueChange={(v) => setF((x) => ({ ...x, kind: v as "allow" | "block" }))} options={[{ value: "block", label: "Block" }, { value: "allow", label: "Allow" }]} /></Field>
          <Field label="Number or prefix*" error={fe(add.error, "pattern")}><Input className="font-mono" value={f.pattern} onChange={(e) => setF((x) => ({ ...x, pattern: e.target.value }))} placeholder="+97150123456 or +882*" /></Field>
          <Field label="Note"><Input value={f.note} onChange={(e) => setF((x) => ({ ...x, note: e.target.value }))} placeholder="Optional" /></Field>
          <Button type="submit" variant="secondary" loading={add.isPending} disabled={!f.pattern.trim()}><Plus className="h-4 w-4" />Add</Button>
        </form>
      )}
      <div className="mt-4">
        {!items.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No numbers listed.</p> : (
          <Table>
            <thead><tr><Th>Number</Th><Th>List</Th><Th>Note</Th><Th>Added</Th><Th className="w-12" /></tr></thead>
            <tbody>
              {items.map((x) => (
                <tr key={x.id}>
                  <Td className="font-mono text-[12.5px]">{x.pattern}</Td>
                  <Td>{x.kind === "block"
                    ? <Badge tone="danger"><ShieldBan className="h-3 w-3" />Blocked {x.direction === "in" ? "caller" : "destination"}</Badge>
                    : <Badge tone="success"><ShieldCheck className="h-3 w-3" />Allowed {x.direction === "in" ? "caller" : "destination"}</Badge>}</Td>
                  <Td className="text-[12.5px] text-muted-fg">{x.note}{x.expires_at ? ` (until ${new Date(x.expires_at).toLocaleDateString(undefined, { timeZone: displayZone() })})` : ""}</Td>
                  <Td className="text-[12.5px] text-muted-fg">{relative(x.created_at)}</Td>
                  <Td>{isAdmin && <Button size="iconSm" variant="ghost" aria-label="Remove" onClick={() => remove.mutate(x.id)}><Trash2 className="h-4 w-4" /></Button>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
    </Card>
  );
}
