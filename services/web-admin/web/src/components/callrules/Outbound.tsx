import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Ban, Pencil, Plus, Trash2, X } from "lucide-react";
import { api, del, patch, post } from "@/lib/api";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { ChipPicker, move, useSave, type Options } from "./shared";

interface Route { position?: number; trunk_id: string; trunk_name?: string; strip: number; prepend: string; caller_id: string | null }
export interface OutboundRule {
  id: string; name: string; priority: number; enabled: boolean; match_on: "dialed" | "e164"; prefixes: string[]; lengths: string[];
  from_extensions: string[]; from_department_ids: string[]; action: "route" | "block"; block_message: string | null; description: string | null; routes: Route[];
}
interface Rewrite { id: string; name: string; priority: number; enabled: boolean; direction: "in" | "out"; trunk_id: string | null; trunk_name: string | null; pattern: string; replacement: string }

export function OutboundTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-outbound", tid], queryFn: () => api<{ items: OutboundRule[] }>(`/tenants/${tid}/call-rules/outbound`) });
  const [edit, setEdit] = useState<OutboundRule | "new" | null>(null);
  const [delId, setDelId] = useState<OutboundRule | null>(null);
  const order = useSave(tid, (ids: string[]) => api(`/tenants/${tid}/call-rules/outbound-order`, { method: "PUT", body: { ids } }));
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/outbound/${id}`), "Rule deleted");
  const toggle = useSave(tid, (r: OutboundRule) => patch(`/tenants/${tid}/call-rules/outbound/${r.id}`, { enabled: !r.enabled }));
  const items = q.data?.items ?? [];
  const dept = new Map((opts?.departments ?? []).map((d) => [d.id, d.name]));

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Outbound rules" description="Checked from the top; the first rule that matches the number and the caller decides which trunks the call uses, in order. Emergency numbers always go out first. With no rules, calls use the trunk prefixes and the default trunk."
          action={isAdmin && <Button size="sm" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Add rule</Button>} />
        <div className="mt-3">
          {!items.length ? (
            <EmptyState title="No outbound rules" description="Outside calls use each trunk's prefix and the default trunk, with fallbacks. Add a rule to route by number, length or caller, or to block destinations." />
          ) : (
            <Table>
              <thead><tr><Th className="w-16">#</Th><Th>Rule</Th><Th>Numbers</Th><Th>Callers</Th><Th>Routes</Th><Th className="w-40" /></tr></thead>
              <tbody>
                {items.map((r, i) => (
                  <tr key={r.id} className={r.enabled ? "" : "opacity-55"}>
                    <Td className="tabular text-muted-fg">{i + 1}</Td>
                    <Td><div className="font-medium">{r.name}</div>{r.description && <div className="text-[12px] text-muted-fg">{r.description}</div>}</Td>
                    <Td className="font-mono text-[12.5px]">
                      {r.prefixes.length ? r.prefixes.join(", ") : <span className="font-sans text-muted-fg">Any</span>}
                      {r.lengths.length ? <span className="font-sans text-muted-fg"> · {r.lengths.join(", ")} digits</span> : null}
                      {r.match_on === "e164" && <Badge className="ml-1.5">+E.164</Badge>}
                    </Td>
                    <Td className="text-[12.5px]">
                      {!r.from_extensions.length && !r.from_department_ids.length ? <span className="text-muted-fg">Everyone</span> : (
                        <>{r.from_extensions.join(", ")}{r.from_extensions.length && r.from_department_ids.length ? "; " : ""}{r.from_department_ids.map((d) => dept.get(d) ?? "Department").join(", ")}</>
                      )}
                    </Td>
                    <Td className="text-[12.5px]">
                      {r.action === "block" ? <Badge tone="danger"><Ban className="h-3 w-3" />Blocked</Badge>
                        : r.routes.map((x) => <div key={x.position}>{x.position}. {x.trunk_name}{x.strip ? `, drop ${x.strip}` : ""}{x.prepend ? `, add ${x.prepend}` : ""}{x.caller_id ? ` · CID ${x.caller_id}` : ""}</div>)}
                    </Td>
                    <Td>
                      {isAdmin && (
                        <div className="flex items-center justify-end gap-0.5">
                          <Switch checked={r.enabled} onCheckedChange={() => toggle.mutate(r)} />
                          <Button size="iconSm" variant="ghost" aria-label="Move up" disabled={i === 0} onClick={() => order.mutate(move(items, i, -1).map((x) => x.id))}><ArrowUp className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Move down" disabled={i === items.length - 1} onClick={() => order.mutate(move(items, i, 1).map((x) => x.id))}><ArrowDown className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Edit" onClick={() => setEdit(r)}><Pencil className="h-4 w-4" /></Button>
                          <Button size="iconSm" variant="ghost" aria-label="Delete" onClick={() => setDelId(r)}><Trash2 className="h-4 w-4" /></Button>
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
      <RewriteCard tid={tid} opts={opts} isAdmin={isAdmin} />
      {edit && <OutboundDialog tid={tid} opts={opts} rule={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
      <ConfirmDelete open={!!delId} title={`Delete "${delId?.name}"?`} description="Calls this rule routed will use the next matching rule." busy={remove.isPending}
        onCancel={() => setDelId(null)} onConfirm={() => delId && remove.mutate(delId.id, { onSuccess: () => setDelId(null) })} />
    </div>
  );
}

const blankRoute = (trunk = ""): Route => ({ trunk_id: trunk, strip: 0, prepend: "", caller_id: null });

function OutboundDialog({ tid, opts, rule, onClose }: { tid: string; opts: Options | undefined; rule: OutboundRule | null; onClose: () => void }) {
  const trunks = opts?.trunks ?? [];
  const [f, setF] = useState({
    name: rule?.name ?? "", description: rule?.description ?? "", match_on: rule?.match_on ?? "dialed",
    prefixes: rule?.prefixes.join(", ") ?? "", lengths: rule?.lengths.join(", ") ?? "", from_extensions: rule?.from_extensions.join(", ") ?? "",
    from_department_ids: rule?.from_department_ids ?? [], action: rule?.action ?? "route", block_message: rule?.block_message ?? "",
    routes: rule?.routes.length ? rule.routes.map((r) => ({ ...r })) : [blankRoute(trunks.find((t) => t.is_default_outbound)?.id ?? trunks[0]?.id ?? "")],
  });
  useEffect(() => {
    if (!rule && !f.routes[0]?.trunk_id && trunks[0]) setF((x) => ({ ...x, routes: [blankRoute(trunks[0]!.id)] }));
  }, [trunks.length]);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const setRoute = (i: number, r: Partial<Route>) => set("routes", f.routes.map((x, j) => (j === i ? { ...x, ...r } : x)));
  const save = useSave(tid, () => {
    const body = {
      name: f.name, description: f.description || null, match_on: f.match_on, prefixes: f.prefixes, lengths: f.lengths, from_extensions: f.from_extensions,
      from_department_ids: f.from_department_ids, action: f.action, block_message: f.block_message || null,
      routes: f.action === "route" ? f.routes.filter((r) => r.trunk_id).map((r) => ({ trunk_id: r.trunk_id, strip: Number(r.strip) || 0, prepend: r.prepend, caller_id: r.caller_id || null })) : [],
    };
    return rule ? patch(`/tenants/${tid}/call-rules/outbound/${rule.id}`, body) : post(`/tenants/${tid}/call-rules/outbound`, body);
  }, rule ? "Rule saved" : "Rule added");
  const err = save.error;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={rule ? `Edit ${rule.name}` : "New outbound rule"}
      description="Leave a field empty to match anything. Use commas for lists and a dash for ranges, as in 0-3,5 or 1000-1099."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Saudi mobiles" autoFocus /></Field>
        <Field label="Note" error={fe(err, "description")}><Input value={f.description} onChange={(e) => set("description", e.target.value)} placeholder="Optional" /></Field>
        <Field label="Numbers starting with" hint="e.g. 9, 00966, +9665 or 0-3,5" error={fe(err, "prefixes")}>
          <Input className="font-mono" value={f.prefixes} onChange={(e) => set("prefixes", e.target.value)} placeholder="Any" />
        </Field>
        <Field label="Number length (digits)" hint="e.g. 10 or 9,10,13-15" error={fe(err, "lengths")}>
          <Input className="font-mono" value={f.lengths} onChange={(e) => set("lengths", e.target.value)} placeholder="Any" />
        </Field>
        <Field label="Compare with" hint={f.match_on === "dialed" ? "The digits exactly as the caller dialled them (like 3CX)" : "The number in international form, e.g. +9665..., however it was dialled"}>
          <Select value={f.match_on} onValueChange={(v) => set("match_on", v as "dialed" | "e164")}
            options={[{ value: "dialed", label: "Digits as dialled" }, { value: "e164", label: "International form (+country code)" }]} />
        </Field>
        <Field label="Calls from extensions" hint="e.g. 1000,1003-1005; empty = everyone" error={fe(err, "from_extensions")}>
          <Input className="font-mono" value={f.from_extensions} onChange={(e) => set("from_extensions", e.target.value)} placeholder="Everyone" />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Calls from departments" hint="Members of these departments match too" error={fe(err, "from_department_ids")}>
            <ChipPicker items={(opts?.departments ?? []).map((d) => ({ id: d.id, label: d.name }))} value={f.from_department_ids}
              onChange={(v) => set("from_department_ids", v)} empty="No departments yet. Add them on the Users page." />
          </Field>
        </div>
        <Field label="Then">
          <Select value={f.action} onValueChange={(v) => set("action", v as "route" | "block")}
            options={[{ value: "route", label: "Send the call on these routes" }, { value: "block", label: "Block the call" }]} />
        </Field>
        {f.action === "block" && <Field label="Reason (for the log)"><Input value={f.block_message} onChange={(e) => set("block_message", e.target.value)} placeholder="Satellite numbers are not allowed" /></Field>}
      </div>
      {f.action === "route" && (
        <div className="mt-5">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-[13px] font-medium">Routes, tried in order</p>
            {f.routes.length < 5 && <Button size="sm" variant="ghost" onClick={() => set("routes", [...f.routes, blankRoute(trunks[0]?.id ?? "")])}><Plus className="h-4 w-4" />Add backup route</Button>}
          </div>
          {fe(err, "routes") && <p className="mb-2 text-[12.5px] text-danger">{fe(err, "routes")}</p>}
          <p className="mb-2 text-[12px] text-muted-fg">The next route is tried when a trunk is down, overloaded or the carrier fails (5xx, 408, 480). Busy, wrong number and refused end the call.</p>
          <div className="space-y-2">
            {f.routes.map((r, i) => (
              <div key={i} className="grid items-end gap-2 rounded-lg border border-border p-3 sm:grid-cols-[1.4fr_0.6fr_0.8fr_1fr_auto]">
                <Field label={`Route ${i + 1}`}>
                  <Select value={r.trunk_id} onValueChange={(v) => setRoute(i, { trunk_id: v })} placeholder="Trunk"
                    options={trunks.map((t) => ({ value: t.id, label: `${t.name}${t.enabled ? "" : " (off)"}` }))} />
                </Field>
                <Field label="Strip digits"><Input type="number" min={0} max={20} value={r.strip} onChange={(e) => setRoute(i, { strip: Number(e.target.value) })} /></Field>
                <Field label="Prepend"><Input className="font-mono" value={r.prepend} onChange={(e) => setRoute(i, { prepend: e.target.value })} placeholder="none" /></Field>
                <Field label="Caller ID"><Input className="font-mono" value={r.caller_id ?? ""} onChange={(e) => setRoute(i, { caller_id: e.target.value || null })} placeholder="Trunk's rule" /></Field>
                <Button size="iconSm" variant="ghost" aria-label="Remove route" disabled={f.routes.length === 1} onClick={() => set("routes", f.routes.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function RewriteCard({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-rewrites", tid], queryFn: () => api<{ items: Rewrite[] }>(`/tenants/${tid}/call-rules/rewrites`) });
  const [edit, setEdit] = useState<Rewrite | "new" | null>(null);
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/rewrites/${id}`), "Rule deleted");
  const toggle = useSave(tid, (r: Rewrite) => patch(`/tenants/${tid}/call-rules/rewrites/${r.id}`, { enabled: !r.enabled }));
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title="Caller ID rewrite" description="Change caller numbers with a pattern: incoming callers before inbound rules, or the number you send on outside calls. First match wins."
        action={isAdmin && <Button size="sm" variant="secondary" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Add rewrite</Button>} />
      <div className="mt-3">
        {!items.length ? <EmptyState title="No rewrites" description="Example: incoming ^0([1-9][0-9]+)$ to +971$1 shows local callers in international form." /> : (
          <Table>
            <thead><tr><Th>Name</Th><Th>Direction</Th><Th>Trunk</Th><Th>Pattern</Th><Th>Becomes</Th><Th className="w-28" /></tr></thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className={r.enabled ? "" : "opacity-55"}>
                  <Td className="font-medium">{r.name}</Td>
                  <Td>{r.direction === "in" ? "Incoming caller" : "Outgoing caller ID"}</Td>
                  <Td>{r.trunk_name ?? <span className="text-muted-fg">All</span>}</Td>
                  <Td className="font-mono text-[12.5px]">{r.pattern}</Td>
                  <Td className="font-mono text-[12.5px]">{r.replacement}</Td>
                  <Td>{isAdmin && <div className="flex justify-end gap-0.5">
                    <Switch checked={r.enabled} onCheckedChange={() => toggle.mutate(r)} />
                    <Button size="iconSm" variant="ghost" aria-label="Edit" onClick={() => setEdit(r)}><Pencil className="h-4 w-4" /></Button>
                    <Button size="iconSm" variant="ghost" aria-label="Delete" onClick={() => remove.mutate(r.id)}><Trash2 className="h-4 w-4" /></Button>
                  </div>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
      {edit && <RewriteDialog tid={tid} opts={opts} rule={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
    </Card>
  );
}

function RewriteDialog({ tid, opts, rule, onClose }: { tid: string; opts: Options | undefined; rule: Rewrite | null; onClose: () => void }) {
  const [f, setF] = useState({ name: rule?.name ?? "", direction: rule?.direction ?? "in", trunk_id: rule?.trunk_id ?? "all", pattern: rule?.pattern ?? "", replacement: rule?.replacement ?? "" });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = useSave(tid, () => {
    const body = { ...f, trunk_id: f.trunk_id === "all" ? null : f.trunk_id };
    return rule ? patch(`/tenants/${tid}/call-rules/rewrites/${rule.id}`, body) : post(`/tenants/${tid}/call-rules/rewrites`, body);
  }, "Rewrite saved");
  let preview: string | null = null;
  try {
    if (f.pattern) preview = new RegExp(f.pattern).source;
  } catch {
    preview = null;
  }
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={rule ? "Edit rewrite" : "New caller ID rewrite"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</Button></>}>
      <div className="grid gap-4">
        <Field label="Name" error={fe(save.error, "name")}><Input value={f.name} onChange={(e) => set("name", e.target.value)} autoFocus /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Applies to"><Select value={f.direction} onValueChange={(v) => set("direction", v as "in" | "out")} options={[{ value: "in", label: "Incoming callers" }, { value: "out", label: "Outgoing caller ID" }]} /></Field>
          <Field label="Trunk"><Select value={f.trunk_id} onValueChange={(v) => set("trunk_id", v)} options={[{ value: "all", label: "All trunks" }, ...(opts?.trunks ?? []).map((t) => ({ value: t.id, label: t.name }))]} /></Field>
        </div>
        <Field label="Pattern" hint="A regular expression on the whole number, e.g. ^0([1-9][0-9]+)$" error={fe(save.error, "pattern") ?? (f.pattern && !preview ? "Not a valid pattern" : undefined)}>
          <Input className="font-mono" value={f.pattern} onChange={(e) => set("pattern", e.target.value)} />
        </Field>
        <Field label="Becomes" hint="Digits, + and $1 to $9 for the parts in brackets, e.g. +971$1" error={fe(save.error, "replacement")}>
          <Input className="font-mono" value={f.replacement} onChange={(e) => set("replacement", e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}
