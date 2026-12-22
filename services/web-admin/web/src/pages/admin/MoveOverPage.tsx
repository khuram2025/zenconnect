import { useEffect, useId, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Download, FileUp, Info, Trash2 } from "lucide-react";
import { ApiError, api, del, errorText, patch, post } from "@/lib/api";
import { tenantPath, useTenantId } from "@/lib/session";
import { dateTime } from "@/lib/format";
import { KINDS, VENDOR, passwordCsv, type FirstPassword, type Kind, type Move, type MoveFormat, type MoveItem, type MoveSummary } from "@/lib/switchover";
import { ConfirmDelete, Tabs } from "@/components/admin";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";

const LANGUAGES = [{ value: "en", label: "English" }, { value: "ar", label: "Arabic" }];
/** The shared badge colours are too faint on dark cards for small text. */
const DARK = { neutral: "", primary: "dark:text-blue-300", info: "dark:text-sky-300", success: "dark:text-emerald-300", warning: "dark:text-amber-300", danger: "dark:text-red-300" } as const;
const STATUS = { ready: ["Not created yet", "neutral"], applying: ["Creating", "info"], partial: ["Not finished", "warning"], done: ["Moved", "success"] } as const;

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob(["\uFEFF" + text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Moving a company over from 3CX or Genesys: choose the export files, look at exactly what would be created,
 * then create it and work down the checklist. Nothing is created before "Create" is pressed.
 */
export function MoveOverPage() {
  const tid = useTenantId();
  const [params, setParams] = useSearchParams();
  const id = params.get("import");
  const open = (x: string | null) => setParams(x ? { import: x } : {});
  // First passwords exist only in the answer to "Create": they are shown here once and never read back.
  const [passwords, setPasswords] = useState<FirstPassword[]>([]);
  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <PageHeader
        title="Move from another phone system"
        description="Bring people, queues, ring groups and phone menus over from 3CX or Genesys. You see everything before it is created."
        actions={id && <Button variant="secondary" onClick={() => { setPasswords([]); open(null); }}><ArrowLeft className="h-4 w-4" />All imports</Button>}
      />
      {id
        ? <OneMove key={id} tid={tid} id={id} passwords={passwords} onPasswords={setPasswords} onGone={() => open(null)} />
        : <Start tid={tid} onOpen={open} />}
    </div>
  );
}

// ---------------------------------------------------------------------------- choosing files

function Start({ tid, onOpen }: { tid: string; onOpen: (id: string) => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [language, setLanguage] = useState<"en" | "ar">("en");
  const formats = useQuery({ queryKey: ["switchover", "formats"], queryFn: () => api<{ items: MoveFormat[] }>(`/tenants/${tid}/switchover/formats`), staleTime: Infinity });
  const past = useQuery({ queryKey: ["switchover", tid], queryFn: () => api<{ items: MoveSummary[] }>(`/tenants/${tid}/switchover`) });
  const langId = useId();
  const read = useMutation({
    mutationFn: async (files: File[]) => {
      if (files.reduce((n, f) => n + f.size, 0) > 8 * 1024 * 1024) throw new ApiError(422, "too_large", "Too large", "These files are larger than 8 MB together. Split them and move one part at a time.");
      return post<Move>(`/tenants/${tid}/switchover`, { language, files: await Promise.all(files.map(async (f) => ({ name: f.name, content: await f.text() }))) });
    },
    onSuccess: (m) => { qc.setQueryData(["switchover", tid, m.id], m); void qc.invalidateQueries({ queryKey: ["switchover", tid], exact: true }); onOpen(m.id); },
    onSettled: () => { if (input.current) input.current.value = ""; },
  });
  const choose = (l: FileList | null) => { if (l?.length) read.mutate([...l]); };
  return (
    <div className="space-y-6">
      <Card className="p-6">
        <div className="flex flex-col gap-5 md:flex-row md:items-end">
          <div className="flex-1">
            <h2 className="text-[15px] font-semibold">Choose the export files</h2>
            <p className="mt-1 text-[13px] text-muted-fg">Pick all files of the old system together, so queues and menus find their people. Passwords in the files are not read, and the files are not kept.</p>
          </div>
          <div className="w-full md:w-48">
            <Field label="Phone menus speak" htmlFor={langId}><Select id={langId} value={language} onValueChange={(v) => setLanguage(v as "en" | "ar")} options={LANGUAGES} /></Field>
          </div>
          <input ref={input} type="file" multiple accept=".csv,.txt,.json,.yaml,.yml" className="sr-only" aria-label="Export files" tabIndex={-1} onChange={(e) => choose(e.target.files)} />
          <Button loading={read.isPending} onClick={() => input.current?.click()}><FileUp className="h-4 w-4" />Choose files</Button>
        </div>
        {read.error && <p role="alert" className="mt-4 flex items-start gap-2 rounded-md bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />{errorText(read.error)}</p>}
      </Card>

      {(past.data?.items.length ?? 0) > 0 && (
        <Card>
          <CardHeader title="Earlier imports" />
          <ul className="mt-2 divide-y divide-border border-t border-border">
            {past.data!.items.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-medium">{VENDOR[m.vendor]}, {dateTime(m.created_at)}</div>
                  <div className="truncate text-[12.5px] text-muted-fg">{m.files.map((f) => f.name).join(", ")}</div>
                </div>
                <Badge tone={STATUS[m.status][1]} className={DARK[STATUS[m.status][1]]}>{STATUS[m.status][0]}</Badge>
                <Button size="sm" variant="secondary" onClick={() => onOpen(m.id)}>{m.status === "done" ? "Open checklist" : "Continue"}<span className="sr-only"> {VENDOR[m.vendor]} import of {dateTime(m.created_at)}</span></Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title="Files that can be read" />
        {formats.isLoading ? <div className="p-5"><Skeleton className="h-32" /></div> : (
          <ul className="mt-2 divide-y divide-border border-t border-border">
            {(formats.data?.items ?? []).map((f) => (
              <li key={f.id} className="px-5 py-3 text-[13px]">
                <div className="font-medium">{f.label}</div>
                <p className="mt-0.5 text-muted-fg">{f.how}</p>
                <p className="mt-1 flex items-start gap-1.5 text-[12.5px] text-muted-fg"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />{f.checked}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------- one import

function OneMove({ tid, id, passwords, onPasswords, onGone }: { tid: string; id: string; passwords: FirstPassword[]; onPasswords: (p: FirstPassword[]) => void; onGone: () => void }) {
  const qc = useQueryClient();
  const key = ["switchover", tid, id];
  const path = `/tenants/${tid}/switchover/${id}`;
  const move = useQuery({ queryKey: key, queryFn: () => api<Move>(path), refetchInterval: (q) => (q.state.data?.status === "applying" ? 3000 : false) });
  const [confirm, setConfirm] = useState<"create" | "forget" | null>(null);
  const set = (m: Move) => { qc.setQueryData(key, m); void qc.invalidateQueries({ queryKey: ["switchover", tid], exact: true }); };
  const change = useMutation({
    mutationFn: (b: { items?: Record<string, { include?: boolean; number?: string }>; language?: string }) => patch<Move>(path, b),
    onSuccess: set, onError: (e) => toast.error(errorText(e)),
  });
  const create = useMutation({
    mutationFn: (revision: string) => post<Move>(`${path}/apply`, { revision }),
    onSuccess: ({ passwords: made, ...m }) => {
      // Not into the query cache: only this screen may hold them, until it is closed.
      onPasswords([...passwords, ...(made ?? [])]);
      set(m);
      setConfirm(null);
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "switchover" });
      if (m.status === "done") toast.success("Everything was created"); else toast.warning("Some items were not created");
    },
    onError: (e) => { setConfirm(null); toast.error(errorText(e)); void move.refetch(); },
  });
  const forget = useMutation({ mutationFn: () => del(path), onSuccess: () => { void qc.invalidateQueries({ queryKey: ["switchover", tid], exact: true }); onGone(); }, onError: (e) => { setConfirm(null); toast.error(errorText(e)); } });

  if (move.error) return <p role="alert" className="text-danger dark:text-red-300">{errorText(move.error)}</p>;
  if (!move.data) return <Skeleton className="h-64 rounded-xl" />;
  const m = move.data;
  const p = m.preview;
  const count = (a: MoveItem["action"]) => (p ? KINDS.reduce((n, k) => n + p.counts[k.kind][a], 0) : 0);
  return (
    <div className="space-y-6">
      <Card className="flex flex-wrap items-center gap-3 p-5">
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">{VENDOR[m.vendor]}<Badge tone={STATUS[m.status][1]} className={DARK[STATUS[m.status][1]]}>{STATUS[m.status][0]}</Badge></div>
          <p className="mt-0.5 text-[12.5px] text-muted-fg">{m.files.map((f) => f.name).join(", ")}</p>
        </div>
        <Button variant="secondary" disabled={m.status === "applying"} onClick={() => setConfirm("forget")}><Trash2 className="h-4 w-4" />Forget this import</Button>
        {p && <Button disabled={!count("create") || !!count("blocked") || change.isPending} onClick={() => setConfirm("create")}>{m.status === "partial" ? "Create the rest" : `Create ${count("create")} item${count("create") === 1 ? "" : "s"}`}</Button>}
      </Card>
      {p && count("blocked") > 0 && (
        <p role="status" className="flex items-start gap-2 rounded-lg bg-warning/10 px-4 py-3 text-[13px]"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          {count("blocked")} item{count("blocked") === 1 ? " needs" : "s need"} another number before anything can be created. Type one, or untick the item to leave it out.</p>
      )}
      {m.status === "applying" && <p role="status" className="rounded-lg bg-info/10 px-4 py-3 text-[13px]">Creating everything now. This can take a minute.</p>}
      {passwords.length > 0 && <Passwords rows={passwords} />}
      {m.results.length > 0 && <Results move={m} />}
      {m.checklist.length > 0 && <Checklist tid={tid} move={m} onTick={async (step, done) => { try { set(await post<Move>(`${path}/checklist`, { step, done })); } catch (e) { toast.error(errorText(e)); } }} />}
      {p && <Preview move={m} busy={change.isPending} onChange={(b) => change.mutate(b)} />}

      <Dialog open={confirm === "create"} onOpenChange={(v) => !v && !create.isPending && setConfirm(null)} title="Create these now?"
        description="Everything already in ZenConnect stays as it is. The old system is not touched."
        footer={<><Button variant="secondary" disabled={create.isPending} onClick={() => setConfirm(null)}>Cancel</Button><Button loading={create.isPending} onClick={() => p && create.mutate(p.revision)}>Create</Button></>}>
        <ul className="space-y-1 text-[13.5px]">
          {p && KINDS.filter((k) => p.counts[k.kind].create).map((k) => <li key={k.kind}><b className="tabular">{p.counts[k.kind].create}</b> {p.counts[k.kind].create === 1 ? k.one : k.many.toLowerCase()}</li>)}
        </ul>
        {!!p?.counts.person.create && <p className="mt-3 text-[13px] text-muted-fg">First passwords are shown once, right after this. Keep the page open until you have saved them.</p>}
      </Dialog>
      <ConfirmDelete open={confirm === "forget"} title="Forget this import?" description="What was read from the files and the checklist are deleted. People, queues and menus that were created stay." action="Forget"
        busy={forget.isPending} onCancel={() => setConfirm(null)} onConfirm={() => forget.mutate()} />
    </div>
  );
}

function Passwords({ rows }: { rows: FirstPassword[] }) {
  return (
    <Card className="border-warning/40 p-5" data-testid="first-passwords">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">First passwords for {rows.length} {rows.length === 1 ? "person" : "people"}</h2>
          <p className="mt-1 text-[13px] text-muted-fg">They are shown only now and are not stored. Save them, give each person their own in private, then delete the file.</p>
        </div>
        <Button onClick={() => download("first-passwords.csv", passwordCsv(rows))}><Download className="h-4 w-4" />Save as CSV</Button>
      </div>
    </Card>
  );
}

function Results({ move }: { move: Move }) {
  const failed = move.results.filter((r) => !r.ok);
  const noted = move.results.filter((r) => r.ok && r.detail);
  return (
    <Card className="p-5" data-testid="move-results">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold">
        {failed.length ? <AlertTriangle className="h-4 w-4 text-warning" aria-hidden /> : <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />}
        {move.results.length - failed.length} created{failed.length ? `, ${failed.length} not created` : ""}
      </h2>
      {failed.length > 0 && <ul className="mt-3 space-y-1 text-[13px]">{failed.map((r) => <li key={r.id}><b>{r.name}</b> {r.number}: <span className="text-danger dark:text-red-300">{r.detail}</span></li>)}</ul>}
      {noted.length > 0 && <ul className="mt-3 space-y-1 text-[13px]">{noted.map((r) => <li key={r.id}><b>{r.name}</b> {r.number}: {r.detail}</li>)}</ul>}
      {failed.length > 0 && move.preview && <p className="mt-3 text-[13px] text-muted-fg">Press "Create the rest" to try again. Nothing is created twice.</p>}
    </Card>
  );
}

function Checklist({ tid, move, onTick }: { tid: string; move: Move; onTick: (step: string, done: boolean) => void }) {
  const done = move.checklist.filter((s) => s.done).length;
  return (
    <Card data-testid="move-checklist">
      <CardHeader title="Move-over checklist" action={<span className="text-[12.5px] text-muted-fg">{done} of {move.checklist.length} done</span>} />
      <ol className="mt-2 divide-y divide-border border-t border-border">
        {move.checklist.map((s) => (
          <li key={s.id} className="flex items-start gap-3 px-5 py-3">
            <input type="checkbox" id={`step-${s.id}`} className="mt-1 h-4 w-4 shrink-0 accent-[hsl(var(--primary))]" checked={s.done} onChange={(e) => onTick(s.id, e.target.checked)} aria-describedby={`step-${s.id}-d`} />
            <div className="min-w-0 flex-1">
              <label htmlFor={`step-${s.id}`} className="text-[13.5px] font-medium">{s.title}</label>
              <p id={`step-${s.id}-d`} className="text-[12.5px] text-muted-fg">{s.detail}</p>
            </div>
            {s.to && <Link to={tenantPath(tid, s.to)} className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">Open<span className="sr-only"> page for: {s.title}</span><ArrowRight className="h-3.5 w-3.5" aria-hidden /></Link>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

// ---------------------------------------------------------------------------- preview

function Preview({ move, busy, onChange }: { move: Move; busy: boolean; onChange: (b: { items?: Record<string, { include?: boolean; number?: string }>; language?: string }) => void }) {
  const p = move.preview!;
  const kinds = KINDS.filter((k) => p.items.some((i) => i.kind === k.kind));
  const [kind, setKind] = useState<Kind>(kinds[0]?.kind ?? "person");
  const [only, setOnly] = useState(false);
  const [shown, setShown] = useState(100);
  const langId = useId();
  const all = p.items.filter((i) => i.kind === kind && (!only || i.action === "blocked" || i.warnings.length > 0));
  return (
    <section aria-label="Preview">
      {p.notes.length > 0 && (
        <Card className="mb-4 p-5">
          <h2 className="text-[14px] font-semibold">What is not moved</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] text-muted-fg">{p.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </Card>
      )}
      <Tabs value={kind} onChange={(k) => { setKind(k); setShown(100); }} tabs={kinds.map((k) => ({ id: k.kind, label: <>{k.many}<span className="rounded bg-card px-1.5 text-[11px] tabular">{p.items.filter((i) => i.kind === k.kind).length}</span></> }))} />
      <Card>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-border px-5 py-3 text-[13px]">
          <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={only} onChange={(e) => setOnly(e.target.checked)} />Only items to check</label>
          {kind === "menu" && (
            <div className="flex items-center gap-2"><label htmlFor={langId}>Menus speak</label>
              <Select id={langId} className="w-32" value={move.language} disabled={busy} onValueChange={(language) => onChange({ language })} options={LANGUAGES} /></div>
          )}
          <span className="ml-auto text-muted-fg">Untick an item to leave it out.</span>
        </div>
        {all.length === 0 ? <p className="px-5 py-8 text-center text-[13px] text-muted-fg">Nothing to check here.</p> : (
          <Table>
            <thead><tr><Th className="w-10"><span className="sr-only">Create</span></Th><Th>Name</Th><Th>Old number</Th><Th>Number here</Th><Th>What happens</Th></tr></thead>
            <tbody>{all.slice(0, shown).map((i) => <Row key={i.id} item={i} busy={busy} onChange={(c) => onChange({ items: { [i.id]: c } })} />)}</tbody>
          </Table>
        )}
        {all.length > shown && <div className="border-t border-border p-3 text-center"><Button variant="ghost" size="sm" onClick={() => setShown(shown + 200)}>Show more ({all.length - shown} left)</Button></div>}
      </Card>
    </section>
  );
}

const ACTION = { create: ["New", "primary"], exists: ["Already here", "neutral"], skip: ["Left out", "neutral"], blocked: ["Needs a number", "danger"] } as const;

function Row({ item, busy, onChange }: { item: MoveItem; busy: boolean; onChange: (c: { include?: boolean; number?: string }) => void }) {
  const [number, setNumber] = useState(item.number);
  useEffect(() => setNumber(item.number), [item.number, item.action, item.problem]);
  const save = () => { if (number !== item.number) onChange({ number }); };
  return (
    <tr className={item.action === "blocked" ? "bg-danger/5" : undefined} data-item={item.id}>
      <Td className="align-top">
        {item.action !== "exists" && <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" aria-label={`Create ${item.name}`} checked={item.action !== "skip"} disabled={busy} onChange={(e) => onChange({ include: e.target.checked })} />}
      </Td>
      <Td className="align-top font-medium">{item.name}</Td>
      <Td className="align-top tabular text-muted-fg">{item.old_number || "None"}</Td>
      <Td className="align-top">
        {item.can_renumber && item.action !== "skip"
          ? <Input className="h-8 w-24 tabular" inputMode="numeric" maxLength={6} aria-label={`Number for ${item.name}`} aria-invalid={item.action === "blocked"} value={number}
              onChange={(e) => setNumber(e.target.value.replace(/\D/g, ""))} onBlur={save} onKeyDown={(e) => { if (e.key === "Enter") save(); }} />
          : <span className="tabular">{item.number || "None"}</span>}
      </Td>
      <Td className="min-w-[260px] align-top">
        <Badge tone={ACTION[item.action][1]} className={DARK[ACTION[item.action][1]]}>{ACTION[item.action][0]}</Badge>
        {item.problem && <p className="mt-1 text-danger dark:text-red-300">{item.problem}</p>}
        {item.warnings.map((w) => <p key={w} className="mt-1 flex items-start gap-1.5"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-label="Check" />{w}</p>)}
        {item.details.length > 0 && <ul className="mt-1 text-muted-fg">{item.details.map((d) => <li key={d}>{d}</li>)}</ul>}
      </Td>
    </tr>
  );
}
