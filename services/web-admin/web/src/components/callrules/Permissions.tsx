import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, RotateCcw, Search, Star, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/api";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";
import { CLASS_LABEL, CLASSES, ClassBadge, ClassPicker, put, useSave, type Options } from "./shared";

export interface Profile {
  id: string; name: string; description: string | null; allowed_classes: string[]; max_call_seconds: number | null; max_concurrent: number | null;
  is_default: boolean; extension_count: number; department_count: number;
}
interface ClassPrefix { id: string; class: string; prefix: string; note: string | null }
interface Assignments {
  extensions: Array<{ extension: string; display_name: string | null; own_profile_id: string | null; effective_profile_id: string | null }>;
  departments: Array<{ department_id: string; profile_id: string; priority: number }>;
}

export const useProfiles = (tid: string) =>
  useQuery({ queryKey: ["callrules-profiles", tid], queryFn: () => api<{ items: Profile[] }>(`/tenants/${tid}/call-rules/profiles`) });

export function PermissionsTab({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  return (
    <div className="space-y-6">
      <ProfilesCard tid={tid} isAdmin={isAdmin} />
      <AssignCard tid={tid} opts={opts} isAdmin={isAdmin} />
      <ClassesCard tid={tid} isAdmin={isAdmin} />
    </div>
  );
}

function ProfilesCard({ tid, isAdmin }: { tid: string; isAdmin: boolean }) {
  const q = useProfiles(tid);
  const [edit, setEdit] = useState<Profile | "new" | null>(null);
  const [delP, setDelP] = useState<Profile | null>(null);
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/profiles/${id}`), "Profile deleted");
  const makeDefault = useSave(tid, (id: string) => patch(`/tenants/${tid}/call-rules/profiles/${id}`, { is_default: true }), "Default changed");
  const items = q.data?.items ?? [];
  return (
    <Card>
      <CardHeader title="Permission profiles" description="What kind of numbers people may dial. Everyone gets the default profile unless their extension or one of their departments has another. Internal calls and emergency numbers are always allowed."
        action={isAdmin && <Button size="sm" onClick={() => setEdit("new")}><Plus className="h-4 w-4" />Add profile</Button>} />
      <div className="mt-3">
        <Table>
          <thead><tr><Th>Profile</Th><Th>May call</Th><Th>Longest call</Th><Th>Calls at once</Th><Th>Used by</Th><Th className="w-28" /></tr></thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id}>
                <Td>
                  <div className="flex items-center gap-1.5 font-medium">{p.name}{p.is_default && <Badge tone="primary"><Star className="h-3 w-3" />Default</Badge>}</div>
                  {p.description && <div className="text-[12px] text-muted-fg">{p.description}</div>}
                </Td>
                <Td><div className="flex flex-wrap gap-1">{p.allowed_classes.length ? p.allowed_classes.map((c) => <ClassBadge key={c} c={c} />) : <span className="text-[12.5px] text-muted-fg">Internal only</span>}</div></Td>
                <Td className="tabular text-[12.5px]">{p.max_call_seconds ? `${Math.round(p.max_call_seconds / 60)} min` : <span className="text-muted-fg">No limit</span>}</Td>
                <Td className="tabular text-[12.5px]">{p.max_concurrent ?? <span className="text-muted-fg">No limit</span>}</Td>
                <Td className="whitespace-nowrap text-[12.5px] text-muted-fg">{p.is_default ? "Everyone else" : `${p.extension_count} ext, ${p.department_count} dept`}</Td>
                <Td>{isAdmin && <div className="flex justify-end gap-0.5">
                  {!p.is_default && <Button size="iconSm" variant="ghost" aria-label="Make default" title="Make default" onClick={() => makeDefault.mutate(p.id)}><Star className="h-4 w-4" /></Button>}
                  <Button size="iconSm" variant="ghost" aria-label="Edit" onClick={() => setEdit(p)}><Pencil className="h-4 w-4" /></Button>
                  {!p.is_default && <Button size="iconSm" variant="ghost" aria-label="Delete" onClick={() => setDelP(p)}><Trash2 className="h-4 w-4" /></Button>}
                </div>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {edit && <ProfileDialog tid={tid} profile={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
      <ConfirmDelete open={!!delP} title={`Delete "${delP?.name}"?`} description="Extensions and departments that use it fall back to the default profile." busy={remove.isPending}
        onCancel={() => setDelP(null)} onConfirm={() => delP && remove.mutate(delP.id, { onSuccess: () => setDelP(null) })} />
    </Card>
  );
}

function ProfileDialog({ tid, profile, onClose }: { tid: string; profile: Profile | null; onClose: () => void }) {
  const [f, setF] = useState({
    name: profile?.name ?? "", description: profile?.description ?? "", allowed_classes: profile?.allowed_classes ?? ["local", "national", "mobile", "tollfree"],
    max_min: profile?.max_call_seconds ? String(Math.round(profile.max_call_seconds / 60)) : "", max_concurrent: profile?.max_concurrent ? String(profile.max_concurrent) : "",
  });
  const save = useSave(tid, () => {
    const body = {
      name: f.name, description: f.description || null, allowed_classes: f.allowed_classes,
      max_call_seconds: f.max_min ? Number(f.max_min) * 60 : null, max_concurrent: f.max_concurrent ? Number(f.max_concurrent) : null,
    };
    return profile ? patch(`/tenants/${tid}/call-rules/profiles/${profile.id}`, body) : post(`/tenants/${tid}/call-rules/profiles`, body);
  }, "Profile saved");
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={profile ? `Edit ${profile.name}` : "New permission profile"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</Button></>}>
      <div className="grid gap-4">
        <Field label="Name" error={fe(save.error, "name")}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Sales (GCC)" autoFocus /></Field>
        <Field label="Note"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Optional" /></Field>
        <Field label="May call" hint="Premium-rate and high-risk numbers are where toll fraud happens; allow them only where needed." error={fe(save.error, "allowed_classes")}>
          <ClassPicker value={f.allowed_classes} onChange={(v) => setF({ ...f, allowed_classes: v })} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Longest outside call (minutes)" hint="Empty = no limit" error={fe(save.error, "max_call_seconds")}>
            <Input type="number" min={1} max={1440} value={f.max_min} onChange={(e) => setF({ ...f, max_min: e.target.value })} placeholder="No limit" />
          </Field>
          <Field label="Outside calls at once, per person" hint="Empty = no limit" error={fe(save.error, "max_concurrent")}>
            <Input type="number" min={1} max={100} value={f.max_concurrent} onChange={(e) => setF({ ...f, max_concurrent: e.target.value })} placeholder="No limit" />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}

function AssignCard({ tid, opts, isAdmin }: { tid: string; opts: Options | undefined; isAdmin: boolean }) {
  const profiles = useProfiles(tid).data?.items ?? [];
  const q = useQuery({ queryKey: ["callrules-assignments", tid], queryFn: () => api<Assignments>(`/tenants/${tid}/call-rules/assignments`) });
  const [search, setSearch] = useState("");
  const setExt = useSave(tid, (a: { ext: string; profile_id: string | null }) => put(`/tenants/${tid}/call-rules/assignments/extensions/${a.ext}`, { profile_id: a.profile_id }), "Saved");
  const setDept = useSave(tid, (a: { id: string; profile_id: string | null; priority: number }) => put(`/tenants/${tid}/call-rules/assignments/departments/${a.id}`, { profile_id: a.profile_id, priority: a.priority }), "Saved");
  const name = new Map(profiles.map((p) => [p.id, p.name]));
  const pOptions = [{ value: "inherit", label: "Not set" }, ...profiles.map((p) => ({ value: p.id, label: p.name }))];
  const deptRows = new Map((q.data?.departments ?? []).map((d) => [d.department_id, d]));
  const exts = useMemo(() => (q.data?.extensions ?? []).filter((e) => !search || `${e.extension} ${e.display_name ?? ""}`.toLowerCase().includes(search.toLowerCase())), [q.data, search]);
  return (
    <Card>
      <CardHeader title="Who gets which profile" description="An extension's own profile wins. Otherwise its departments' profiles apply, the lowest order number first. Everyone else gets the default." />
      <div className="mt-4 grid gap-6 px-5 pb-5 lg:grid-cols-[1fr_1.3fr]">
        <div>
          <p className="mb-2 text-[13px] font-medium">Departments</p>
          {!opts?.departments.length ? <p className="text-[12.5px] text-muted-fg">No departments yet. Add them on the Users page.</p> : (
            <Table>
              <thead><tr><Th>Department</Th><Th>Profile</Th><Th className="w-24">Order</Th></tr></thead>
              <tbody>
                {opts.departments.map((d) => {
                  const cur = deptRows.get(d.id);
                  return (
                    <tr key={d.id}>
                      <Td className="font-medium">{d.name}</Td>
                      <Td><Select value={cur?.profile_id ?? "inherit"} disabled={!isAdmin} options={pOptions}
                        onValueChange={(v) => setDept.mutate({ id: d.id, profile_id: v === "inherit" ? null : v, priority: cur?.priority ?? 100 })} /></Td>
                      <Td><Input className="w-20" type="number" min={1} disabled={!isAdmin || !cur} defaultValue={cur?.priority ?? 100} key={`${d.id}-${cur?.priority}`}
                        onBlur={(e) => cur && Number(e.target.value) !== cur.priority && setDept.mutate({ id: d.id, profile_id: cur.profile_id, priority: Number(e.target.value) || 100 })} /></Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[13px] font-medium">Extensions</p>
            <div className="relative w-52"><Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-fg" /><Input className="pl-8" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find" /></div>
          </div>
          <div className="max-h-[420px] overflow-y-auto scroll-thin">
            <Table>
              <thead><tr><Th>Extension</Th><Th>Own profile</Th><Th>Gets</Th></tr></thead>
              <tbody>
                {exts.map((e) => (
                  <tr key={e.extension}>
                    <Td><span className="font-mono">{e.extension}</span> <span className="text-muted-fg">{e.display_name}</span></Td>
                    <Td className="w-48"><Select value={e.own_profile_id ?? "inherit"} disabled={!isAdmin} options={pOptions}
                      onValueChange={(v) => setExt.mutate({ ext: e.extension, profile_id: v === "inherit" ? null : v })} /></Td>
                    <Td className="text-[12.5px]">{e.effective_profile_id ? name.get(e.effective_profile_id) : "–"}{!e.own_profile_id && <span className="text-muted-fg"> (inherited)</span>}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </div>
      </div>
    </Card>
  );
}

function ClassesCard({ tid, isAdmin }: { tid: string; isAdmin: boolean }) {
  const q = useQuery({ queryKey: ["callrules-classes", tid], queryFn: () => api<{ items: ClassPrefix[] }>(`/tenants/${tid}/call-rules/classes`) });
  const [f, setF] = useState({ class: "mobile", prefix: "", note: "" });
  const add = useSave(tid, () => post(`/tenants/${tid}/call-rules/classes`, { ...f, note: f.note || null }), "Prefix added");
  const remove = useSave(tid, (id: string) => del(`/tenants/${tid}/call-rules/classes/${id}`));
  const seed = useSave(tid, () => post<{ added: number }>(`/tenants/${tid}/call-rules/classes/seed`), "Country defaults added");
  const items = q.data?.items ?? [];
  const byClass = CLASSES.map((c) => ({ c, rows: items.filter((x) => x.class === c) })).filter((g) => g.rows.length);
  return (
    <Card>
      <CardHeader title="Number types" description="How a dialled number is classed, by its longest matching prefix in international form. A number in your own country with no match is National; anything else is International."
        action={isAdmin && <Button size="sm" variant="secondary" loading={seed.isPending} onClick={() => seed.mutate(undefined)}><RotateCcw className="h-4 w-4" />Add country defaults</Button>} />
      {isAdmin && (
        <form className="mt-3 grid items-end gap-2 px-5 sm:grid-cols-[1fr_1fr_1.4fr_auto]" onSubmit={(e) => { e.preventDefault(); add.mutate(undefined, { onSuccess: () => setF({ ...f, prefix: "", note: "" }) }); }}>
          <Field label="Type"><Select value={f.class} onValueChange={(v) => setF({ ...f, class: v })} options={CLASSES.map((c) => ({ value: c, label: CLASS_LABEL[c]! }))} /></Field>
          <Field label="Prefix" error={fe(add.error, "prefix")}><Input className="font-mono" value={f.prefix} onChange={(e) => setF({ ...f, prefix: e.target.value })} placeholder="+9715" /></Field>
          <Field label="Note"><Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Optional" /></Field>
          <Button type="submit" variant="secondary" disabled={!f.prefix.trim()} loading={add.isPending}><Plus className="h-4 w-4" />Add</Button>
        </form>
      )}
      <div className="mt-4 px-5 pb-5">
        {!byClass.length ? <EmptyState title="No prefixes" description="Add your country's defaults to class mobile, toll-free and premium-rate numbers." /> : (
          <div className="grid gap-3 md:grid-cols-2">
            {byClass.map((g) => (
              <div key={g.c} className="rounded-lg border border-border p-3">
                <div className="mb-2"><ClassBadge c={g.c} /></div>
                <div className="flex flex-wrap gap-1.5">
                  {g.rows.map((x) => (
                    <span key={x.id} className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 font-mono text-[12px]" title={x.note ?? undefined}>
                      {x.prefix}
                      {isAdmin && <button type="button" aria-label={`Remove ${x.prefix}`} className="text-muted-fg hover:text-danger" onClick={() => remove.mutate(x.id)}>×</button>}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
