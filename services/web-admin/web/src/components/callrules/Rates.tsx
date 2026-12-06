import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Calculator, Download, Pencil, Plus, Star, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, del, patch, post } from "@/lib/api";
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
import { money, put, useSave, type Options } from "./shared";

interface RateTable { id: string; name: string; currency: string; is_default: boolean; description: string | null; rate_count: number; trunk_ids: string[] }
interface Rate {
  id: string; prefix: string; description: string | null; per_minute: string; connection_fee: string;
  first_increment: number; next_increment: number; min_seconds: number;
}

/** Cost of a call of `secs` seconds at a rate, as the database prices it (call_billed_seconds). */
export function priceOf(r: Pick<Rate, "per_minute" | "connection_fee" | "first_increment" | "next_increment" | "min_seconds">, secs: number) {
  if (secs <= 0) return { billed: 0, cost: 0 };
  let billed = Math.max(secs, r.min_seconds);
  billed = billed <= r.first_increment ? r.first_increment : r.first_increment + Math.ceil((billed - r.first_increment) / r.next_increment) * r.next_increment;
  return { billed, cost: Number(r.connection_fee) + (Number(r.per_minute) * billed) / 60 };
}

export function RatesTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const tables = useQuery({ queryKey: ["callrules-ratetables", tid], queryFn: () => api<{ items: RateTable[] }>(`/tenants/${tid}/call-rules/rate-tables`) });
  const list = tables.data?.items ?? [];
  const [sel, setSel] = useState<string | null>(null);
  const [edit, setEdit] = useState<RateTable | "new" | null>(null);
  useEffect(() => {
    if ((!sel || !list.some((t) => t.id === sel)) && list[0]) setSel(list[0].id);
  }, [list, sel]);
  const current = list.find((t) => t.id === sel) ?? null;

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-[300px_1fr]">
        <Card className="self-start">
          <CardHeader title="Rate tables" description="What each call costs. Calls use the table of the trunk they went out on, else the default."
            action={isAdmin && <Button size="sm" variant="secondary" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />New</Button>} />
          <div className="mt-3 space-y-1 px-3 pb-3">
            {!list.length && <p className="text-[13px] text-muted-fg">No rate tables yet. Calls are counted in minutes but not priced.</p>}
            {list.map((t) => (
              <button key={t.id} type="button" onClick={() => setSel(t.id)}
                className={cn("flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[13px] transition-colors", t.id === sel ? "bg-primary/10 text-primary" : "hover:bg-muted")}>
                <span className="min-w-0 truncate font-medium">{t.name}</span>
                <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-fg">{t.is_default && <Star className="h-3.5 w-3.5 text-primary" />}{t.rate_count} · {t.currency}</span>
              </button>
            ))}
          </div>
        </Card>
        {current ? <RateTableCard tid={tid} table={current} isAdmin={isAdmin} onEdit={() => setEdit(current)} /> : (
          <Card><EmptyState title="Price your calls" description="Create a rate table, then add a rate per prefix (like +971 or +44) or import your carrier's price list as CSV."
            action={isAdmin ? <Button size="sm" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Create rate table</Button> : undefined} /></Card>
        )}
      </div>
      <TrunkRatesCard tid={tid} opts={opts} tables={list} isAdmin={isAdmin} />
      {edit && <TableDialog tid={tid} table={edit === "new" ? null : edit} onClose={() => setEdit(null)} onCreated={(id) => setSel(id)} />}
    </div>
  );
}

function TableDialog({ tid, table, onClose, onCreated }: { tid: string; table: RateTable | null; onClose: () => void; onCreated: (id: string) => void }) {
  const [f, setF] = useState({ name: table?.name ?? "", currency: table?.currency ?? "AED", description: table?.description ?? "", is_default: table?.is_default ?? false });
  const save = useSave(tid, () => (table ? patch<RateTable>(`/tenants/${tid}/call-rules/rate-tables/${table.id}`, { ...f, description: f.description || null })
    : post<RateTable>(`/tenants/${tid}/call-rules/rate-tables`, { ...f, description: f.description || null })), "Rate table saved");
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={table ? `Edit ${table.name}` : "New rate table"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: (r) => { if (r && !table) onCreated(r.id); onClose(); } })}>Save</Button></>}>
      <div className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-[1fr_120px]">
          <Field label="Name" error={fe(save.error, "name")}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="du SIP trunk 2026" autoFocus /></Field>
          <Field label="Currency" error={fe(save.error, "currency")}><Input value={f.currency} maxLength={3} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></Field>
        </div>
        <Field label="Note"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Optional" /></Field>
        <label className="flex items-center gap-2 text-[13px]"><Switch checked={f.is_default} onCheckedChange={(v) => setF({ ...f, is_default: v })} />Default for trunks without their own table</label>
      </div>
    </Dialog>
  );
}

function RateTableCard({ tid, table, isAdmin, onEdit }: { tid: string; table: RateTable; isAdmin: boolean; onEdit: () => void }) {
  const q = useQuery({ queryKey: ["callrules-rates", tid, table.id], queryFn: () => api<{ items: Rate[] }>(`/tenants/${tid}/call-rules/rate-tables/${table.id}/rates`) });
  const [filter, setFilter] = useState("");
  const [delTable, setDelTable] = useState(false);
  const [importing, setImporting] = useState(false);
  const blank = { prefix: "", description: "", per_minute: "", connection_fee: "0", first_increment: "60", next_increment: "60", min_seconds: "0" };
  const [f, setF] = useState(blank);
  const add = useSave(tid, () => post(`/tenants/${tid}/call-rules/rate-tables/${table.id}/rates`, {
    prefix: f.prefix.startsWith("+") ? f.prefix : `+${f.prefix}`, description: f.description || null, per_minute: Number(f.per_minute),
    connection_fee: Number(f.connection_fee) || 0, first_increment: Number(f.first_increment) || 60, next_increment: Number(f.next_increment) || 60, min_seconds: Number(f.min_seconds) || 0,
  }), "Rate saved");
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/rate-tables/${table.id}/rates/${id}`));
  const removeTable = useSave(tid, () => del(`/tenants/${tid}/call-rules/rate-tables/${table.id}`), "Rate table deleted");
  const rates = useMemo(() => (q.data?.items ?? []).filter((r) => !filter || r.prefix.includes(filter) || (r.description ?? "").toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  const [calc, setCalc] = useState({ number: "", secs: "61" });
  const match = useMemo(() => {
    const n = calc.number.replace(/[^\d+]/g, "");
    const e = n.startsWith("+") ? n : n.startsWith("00") ? `+${n.slice(2)}` : n ? `+${n}` : "";
    if (!e) return null;
    return (q.data?.items ?? []).filter((r) => e.startsWith(r.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0] ?? null;
  }, [calc.number, q.data]);
  const est = match ? priceOf(match, Number(calc.secs) || 0) : null;

  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2">{table.name}{table.is_default && <Badge tone="primary">Default</Badge>}</span>}
        description={`${table.rate_count} prefixes in ${table.currency}. The longest matching prefix sets the price; "+" alone prices every other number.`}
        action={<div className="flex gap-1.5">
          <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-[13px] font-medium hover:bg-muted" href={`/api/v1/tenants/${tid}/call-rules/rate-tables/${table.id}/rates.csv`} download={`${table.name}.csv`}><Download className="h-4 w-4" />CSV</a>
          {isAdmin && <>
            <Button size="sm" variant="secondary" onClick={() => setImporting(true)}><Upload className="h-4 w-4" />Import</Button>
            <Button size="iconSm" variant="ghost" aria-label="Edit table" onClick={onEdit}><Pencil className="h-4 w-4" /></Button>
            <Button size="iconSm" variant="ghost" aria-label="Delete table" onClick={() => setDelTable(true)}><Trash2 className="h-4 w-4" /></Button>
          </>}
        </div>} />
      <div className="mx-5 mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-subtle px-3 py-2.5 text-[13px]">
        <Calculator className="mb-2 h-4 w-4 text-primary" />
        <Field label="Price a call to"><Input className="w-48 font-mono" value={calc.number} onChange={(e) => setCalc({ ...calc, number: e.target.value })} placeholder="+447700900123" /></Field>
        <Field label="Seconds"><Input className="w-24" type="number" min={0} value={calc.secs} onChange={(e) => setCalc({ ...calc, secs: e.target.value })} /></Field>
        <div className="mb-2 min-w-0">
          {!calc.number ? <span className="text-muted-fg">Type a number to see what it costs.</span>
            : !match ? <span className="text-warning">No rate matches; the call would be counted but not priced.</span>
            : <span><b>{money(est!.cost, table.currency)}</b> <span className="text-muted-fg">({match.prefix}{match.description ? ` ${match.description}` : ""}, billed {est!.billed} s)</span></span>}
        </div>
      </div>
      {isAdmin && (
        <form className="mt-4 grid items-end gap-2 px-5 sm:grid-cols-[0.9fr_1.3fr_0.8fr_0.8fr_0.6fr_0.6fr_0.6fr_auto]"
          onSubmit={(e) => { e.preventDefault(); add.mutate(undefined, { onSuccess: () => setF(blank) }); }}>
          <Field label="Prefix" error={fe(add.error, "prefix")}><Input className="font-mono" value={f.prefix} onChange={(e) => setF({ ...f, prefix: e.target.value })} placeholder="+9715" /></Field>
          <Field label="Destination"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="UAE mobile" /></Field>
          <Field label="Per minute" error={fe(add.error, "per_minute")}><Input type="number" step="any" min={0} value={f.per_minute} onChange={(e) => setF({ ...f, per_minute: e.target.value })} /></Field>
          <Field label="Per call"><Input type="number" step="any" min={0} value={f.connection_fee} onChange={(e) => setF({ ...f, connection_fee: e.target.value })} /></Field>
          <Field label="First (s)"><Input type="number" min={1} value={f.first_increment} onChange={(e) => setF({ ...f, first_increment: e.target.value })} /></Field>
          <Field label="Then (s)"><Input type="number" min={1} value={f.next_increment} onChange={(e) => setF({ ...f, next_increment: e.target.value })} /></Field>
          <Field label="Min (s)"><Input type="number" min={0} value={f.min_seconds} onChange={(e) => setF({ ...f, min_seconds: e.target.value })} /></Field>
          <Button type="submit" variant="secondary" loading={add.isPending} disabled={!f.prefix || f.per_minute === ""}><Plus className="h-4 w-4" />Save</Button>
        </form>
      )}
      <div className="mt-4">
        {(q.data?.items.length ?? 0) > 12 && <Input className="mx-5 mb-2 w-60" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by prefix or name" />}
        {!rates.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">{q.isLoading ? "Loading…" : "No rates yet."}</p> : (
          <div className="max-h-[460px] overflow-y-auto scroll-thin">
            <Table>
              <thead><tr><Th>Prefix</Th><Th>Destination</Th><Th className="text-right">Per minute</Th><Th className="text-right">Per call</Th><Th>Billing</Th><Th className="w-12" /></tr></thead>
              <tbody>
                {rates.map((r) => (
                  <tr key={r.id}>
                    <Td className="font-mono text-[12.5px]">{r.prefix === "+" ? "+ (all others)" : r.prefix}</Td>
                    <Td className="text-[12.5px]">{r.description}</Td>
                    <Td className="tabular text-right">{money(r.per_minute, table.currency)}</Td>
                    <Td className="tabular text-right text-muted-fg">{Number(r.connection_fee) ? money(r.connection_fee, table.currency) : "–"}</Td>
                    <Td className="tabular text-[12.5px] text-muted-fg">{r.first_increment}/{r.next_increment}{r.min_seconds ? `, min ${r.min_seconds} s` : ""}</Td>
                    <Td>{isAdmin && <Button size="iconSm" variant="ghost" aria-label={`Remove ${r.prefix}`} onClick={() => remove.mutate(r.id)}><Trash2 className="h-4 w-4" /></Button>}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
      {importing && <ImportDialog tid={tid} table={table} onClose={() => setImporting(false)} />}
      <ConfirmDelete open={delTable} title={`Delete "${table.name}"?`} description="Its rates are deleted. Calls already priced keep their cost; new calls on its trunks use the default table." busy={removeTable.isPending}
        onCancel={() => setDelTable(false)} onConfirm={() => removeTable.mutate(undefined, { onSuccess: () => setDelTable(false) })} />
    </Card>
  );
}

function ImportDialog({ tid, table, onClose }: { tid: string; table: RateTable; onClose: () => void }) {
  const [csv, setCsv] = useState("");
  const [file, setFile] = useState("");
  const [replace, setReplace] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const run = useSave(tid, () => post<{ imported: number }>(`/tenants/${tid}/call-rules/rate-tables/${table.id}/import`, { csv, replace }));
  const lines = run.error instanceof ApiError ? run.error.errors : [];
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Import rates into ${table.name}`}
      description="A CSV with a header line. Needed columns: prefix and per_minute. Optional: description, connection_fee, first_increment, next_increment, min_seconds. Prefixes may be written 971, 00971 or +971."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button loading={run.isPending} disabled={!csv.trim()} onClick={() => run.mutate(undefined, { onSuccess: (r) => { toast.success(`${r.imported} rates imported`); onClose(); } })}>Import</Button></>}>
      <div className="grid gap-3">
        <input ref={input} type="file" accept=".csv,text/csv,text/plain" className="hidden" onChange={async (e) => {
          const fl = e.target.files?.[0];
          if (!fl) return;
          if (fl.size > 5_000_000) { toast.error("The file is larger than 5 MB"); return; }
          setFile(fl.name);
          setCsv(await fl.text());
        }} />
        <div className="flex items-center gap-3">
          <Button variant="secondary" onClick={() => input.current?.click()}><Upload className="h-4 w-4" />Choose file</Button>
          <span className="truncate text-[13px] text-muted-fg">{file || "or paste below"}</span>
        </div>
        <textarea className="h-40 w-full rounded-md border border-border bg-card p-2 font-mono text-[12px]" value={csv} onChange={(e) => setCsv(e.target.value)}
          placeholder={"prefix,description,per_minute,connection_fee,first_increment,next_increment\n+971,UAE fixed,0.12,0,60,60\n+9715,UAE mobile,0.25,0,30,6"} />
        <label className="flex items-center gap-2 text-[13px]"><Switch checked={replace} onCheckedChange={setReplace} />Replace every rate in this table (otherwise rows are added or updated)</label>
        {lines.length > 0 && (
          <div className="max-h-32 overflow-y-auto rounded-md border border-danger/30 bg-danger/5 p-2 text-[12.5px] text-danger">
            {lines.map((l) => <div key={l.field}>Line {l.field.replace("line.", "")}: {l.message}</div>)}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function TrunkRatesCard({ tid, opts, tables, isAdmin }: { tid: string; opts: Options | undefined; tables: RateTable[]; isAdmin: boolean }) {
  const assign = useSave(tid, (a: { trunk: string; table: string | null }) => put(`/tenants/${tid}/call-rules/trunk-rates/${a.trunk}`, { rate_table_id: a.table }), "Saved");
  const def = tables.find((t) => t.is_default);
  const tableOf = (trunk: string) => tables.find((t) => t.trunk_ids.includes(trunk))?.id ?? "default";
  const [days, setDays] = useState("30");
  const reprice = useSave(tid, () => {
    const to = new Date();
    const from = new Date(to.getTime() - Number(days) * 86_400_000);
    return post<{ priced: number }>(`/tenants/${tid}/call-rules/reprice`, { from: from.toISOString(), to: to.toISOString() });
  });
  return (
    <Card>
      <CardHeader title="Trunk prices" description="Which rate table prices calls on each trunk. A call is priced when it ends, from the trunk it actually went out on." />
      <div className="mt-3">
        {!opts?.trunks.length ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No trunks yet.</p> : (
          <Table>
            <thead><tr><Th>Trunk</Th><Th className="w-72">Rate table</Th></tr></thead>
            <tbody>
              {opts.trunks.map((t) => (
                <tr key={t.id}>
                  <Td className="font-medium">{t.name}{!t.enabled && <span className="ml-1.5 text-[12px] text-muted-fg">(off)</span>}</Td>
                  <Td><Select value={tableOf(t.id)} disabled={!isAdmin || !tables.length}
                    options={[{ value: "default", label: def ? `Default (${def.name})` : "Default (none yet)" }, ...tables.map((x) => ({ value: x.id, label: x.name }))]}
                    onValueChange={(v) => assign.mutate({ trunk: t.id, table: v === "default" ? null : v })} /></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-4 text-[13px]">
          <span>Changed a price? Price again the calls of the last</span>
          <div className="w-28"><Select value={days} onValueChange={setDays} options={[{ value: "1", label: "day" }, { value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }]} /></div>
          <Button size="sm" variant="secondary" loading={reprice.isPending} onClick={() => reprice.mutate(undefined, { onSuccess: (r) => toast.success(`${r.priced} calls priced again`) })}>Price again</Button>
          <span className="text-muted-fg">Usage totals are rebuilt too; blocks already in place stay until lifted.</span>
        </div>
      )}
    </Card>
  );
}
