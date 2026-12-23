import { fromServer } from "@/i18n";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowDown, ArrowLeft, ArrowUp, Building2, Clock, MoreHorizontal, Megaphone, Pencil, Phone, PhoneForwarded, Plus, Trash2, UserPlus, Users, X,
} from "lucide-react";
import { api, ApiError, del, errorText, patch, post } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import type { Extension, Page, WebUser } from "@/lib/types";
import { ivr, type ScheduleRecord } from "@/lib/ivr";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Avatar, EmptyState, PageHeader, Table, Td, Th } from "@/components/ui/misc";
import { ConfirmDelete, TableCard, Tabs, fe } from "@/components/admin";
import { cn } from "@/lib/cn";

// ---- shapes (server/src/routes/departments.ts, docs/departments.md) ----
type DeptRole = "member" | "receptionist" | "supervisor" | "manager";
type Right = "view_members" | "view_presence" | "view_call_history" | "listen_recordings" | "view_reports" | "monitor_calls" | "manage_members" | "manage_groups" | "edit_settings";
type HoursState = "open" | "closed" | "holiday";
interface Dest { type: "voicemail" | "extension" | "ring_group" | "queue" | "external" | "operator" | "hangup"; value?: string }
interface Member { user_id: string; role: DeptRole; display_name: string; email: string; extension: string | null; presence: string | null; disabled: boolean }
interface GroupRef { id: string; name: string; number: string; enabled: boolean; strategy?: string; mode?: string }
interface Department {
  id: string; name: string; description: string | null; parent_id: string | null; parent_name?: string | null; color: string | null; language: string | null;
  hours_mode: "always" | "schedule" | "parent"; schedule_id: string | null; schedule_name?: string | null; operator_extension: string | null;
  closed_dest: Dest | null; holiday_dest: Dest | null; pickup_enabled: boolean; publish_presence: boolean; record_calls: boolean;
  caller_id_e164: string | null; rights: Record<DeptRole, Right[]>; version: number; hours_now: HoursState; hours_schedule: string | null;
  member_count?: number; ring_group_count?: number; paging_group_count?: number; managers?: string[];
  members?: Member[]; ring_groups?: GroupRef[]; paging_groups?: GroupRef[]; sub_departments?: Array<{ id: string; name: string }>;
  my_rights?: Right[];
}
interface RgMember { extension_id?: string | null; extension?: string | null; display_name?: string | null; external_number?: string | null }
interface RingGroup {
  id: string; name: string; number: string; department_id: string | null; department_name?: string | null; strategy: "ring_all" | "hunt" | "round_robin";
  ring_seconds: number; rounds: number; caller_id_prefix: string | null; ringback: "ring" | "music"; hours_mode: "always" | "department" | "schedule";
  schedule_id: string | null; no_answer_dest: Dest | null; closed_dest: Dest | null; holiday_dest: Dest | null; enabled: boolean;
  members?: RgMember[]; member_list?: string | null; member_count?: number; hours_now?: HoursState; version: number;
}
interface PagingGroup {
  id: string; name: string; number: string; department_id: string | null; department_name?: string | null; mode: "page" | "intercom";
  allowed_callers: "anyone" | "department" | "members"; max_seconds: number; enabled: boolean;
  members?: Array<{ extension_id: string; extension: string; display_name: string | null }>; member_list?: string | null; member_count?: number;
}

const ROLES: Array<{ value: DeptRole; label: string; hint: string }> = [
  { value: "manager", label: "Manager", hint: "Runs the department: members, settings, groups" },
  { value: "supervisor", label: "Supervisor", hint: "Watches calls, reports and recordings, edits groups" },
  { value: "receptionist", label: "Receptionist", hint: "Answers for the department, sees its calls" },
  { value: "member", label: "Member", hint: "Works in the department" },
];
const RIGHTS: Array<{ id: Right; label: string }> = [
  { id: "view_members", label: "See the other members" },
  { id: "view_presence", label: "See their status (available, on a call, away)" },
  { id: "view_call_history", label: "See the department's call history" },
  { id: "listen_recordings", label: "Listen to the department's recordings" },
  { id: "view_reports", label: "See the department's reports" },
  { id: "monitor_calls", label: "Listen in on live calls (not decided here: see Live team, Settings)" },
  { id: "manage_members", label: "Add and remove members" },
  { id: "manage_groups", label: "Edit its ring and paging groups" },
  { id: "edit_settings", label: "Change office hours and call routing" },
];
const STRATEGIES = [
  { value: "ring_all", label: "Ring everyone at once" },
  { value: "hunt", label: "One by one, in order" },
  { value: "round_robin", label: "Take turns (round robin)" },
];
const DEST_LABEL: Record<Dest["type"], string> = {
  voicemail: "Voicemail of", extension: "Extension", ring_group: "Ring group", queue: "Queue", external: "Outside number",
  operator: "The department's receptionist", hangup: "Play 'not available' and hang up",
};
const COLORS = ["#2563eb", "#16a34a", "#d97706", "#dc2626", "#7c3aed", "#0891b2", "#db2777", "#4b5563"];

const hoursBadge = (s?: HoursState) =>
  s === "open" ? <Badge tone="success">Open now</Badge> : s === "holiday" ? <Badge tone="warning">Holiday</Badge> : s === "closed" ? <Badge tone="danger">Closed now</Badge> : null;
const destText = (d: Dest | null | undefined) => (!d ? "–" : d.value ? `${DEST_LABEL[d.type]} ${d.value}` : DEST_LABEL[d.type]);

function useSchedules(tid: string) {
  return useQuery({ queryKey: ["ivr", tid, "schedules"], queryFn: () => ivr<{ items: ScheduleRecord[] }>(tid, "schedules"), retry: false });
}
function useExtensions(tid: string) {
  return useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
}

// ============================================================================ list page
type Tab = "departments" | "ring" | "paging";

export function DepartmentsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const admin = rolesIn(me).has("tenant_admin");
  const [url,setUrl]=useSearchParams();
  const key=url.get("tab");
  const tab:Tab=key==="ring"||key==="paging"?key:"departments";
  const setTab=(id:Tab)=>setUrl(id==="departments"?{}:{tab:id});
  const depts=useQuery({queryKey:["departments",tid],queryFn:()=>api<Page<Department>>("/tenants/"+tid+"/departments")});
  const rings=useQuery({queryKey:["ring-groups",tid,"all"],queryFn:()=>api<Page<RingGroup>>("/tenants/"+tid+"/ring-groups")});
  const pages=useQuery({queryKey:["paging-groups",tid,"all"],queryFn:()=>api<Page<PagingGroup>>("/tenants/"+tid+"/paging-groups")});
  const rows=depts.data?.items;
  const counts=[["Departments",rows?.length],["Without a manager",rows?.filter(d=>!d.managers?.length).length],["Ring groups",rings.data?.items.length],["Paging & intercom",pages.data?.items.length]];
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Departments and groups"
        description="Teams with their own members, managers, office hours, receptionist and call routing, plus the ring groups and paging groups that reach them."
      />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">{counts.map(([label,n])=>
        <Card className="p-4" key={label}><div className="text-xs text-muted-fg">{label}</div><div className="mt-1 text-2xl font-semibold">{n??"—"}</div></Card>
      )}</div>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "departments", label: "Departments" }, { id: "ring", label: "Ring groups" }, { id: "paging", label: "Paging and intercom" }]} />
      {tab === "departments" && <DepartmentsTab tid={tid} admin={admin} />}
      {tab === "ring" && <RingGroupsTab tid={tid} canAdd={admin} />}
      {tab === "paging" && <PagingTab tid={tid} canAdd={admin} />}
    </div>
  );
}

function ListError({retry}:{retry:()=>void}) {
  return <div className="p-4 text-sm" role="alert">List unavailable. <button className="text-primary underline" onClick={retry}>Retry</button></div>;
}
function ListSearch({value,onChange,label}:{value:string;onChange:(s:string)=>void;label:string}) {
  return <input type="search" className="mb-3 h-10 w-full max-w-md rounded-lg border border-border bg-card px-3 text-sm" aria-label={label} placeholder={label} value={value} onChange={e=>onChange(e.target.value)}/>;
}

function DepartmentsTab({ tid, admin }: { tid: string; admin: boolean }) {
  const list = useQuery({ queryKey: ["departments", tid], queryFn: () => api<Page<Department>>(`/tenants/${tid}/departments`) });
  const [creating, setCreating] = useState(false);
  const items = list.data?.items ?? [];
  const [term,setTerm]=useState("");
  const [attention,setAttention]=useState("all");
  const tree = useMemo(() => {
    const kids = new Map<string | null, Department[]>();
    for (const d of items) kids.set(d.parent_id && items.some((x) => x.id === d.parent_id) ? d.parent_id : null, [...(kids.get(d.parent_id && items.some((x) => x.id === d.parent_id) ? d.parent_id : null) ?? []), d]);
    const out: Array<{ d: Department; depth: number }> = [];
    const walk = (p: string | null, depth: number) => (kids.get(p) ?? []).forEach((d) => { out.push({ d, depth }); walk(d.id, depth + 1); });
    walk(null, 0);
    return out.filter(({d})=>{
      const text=[d.name,d.description,d.operator_extension,...(d.managers??[])].join(" ").toLowerCase();
      return text.includes(term.trim().toLowerCase()) && (attention==="all" ||
        (attention==="manager"&&!d.managers?.length)||(attention==="empty"&&!d.member_count)||
        (attention==="operator"&&!d.operator_extension)||(attention==="closed"&&d.hours_now!=="open"));
    });
  }, [items,term,attention]);
  if(list.isError)return <ListError retry={()=>void list.refetch()}/>;
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input className="h-10 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-sm" type="search" value={term} onChange={e=>setTerm(e.target.value)} placeholder="Department, manager or operator" aria-label="Search departments"/>
        <select className="h-10 rounded-lg border border-border bg-card px-3 text-sm" aria-label="Department filter" value={attention} onChange={e=>setAttention(e.target.value)}>
          <option value="all">All departments</option><option value="manager">No manager</option><option value="operator">No operator</option>
          <option value="empty">No members</option><option value="closed">Outside hours</option>
        </select>
      </div>
      <TableCard
        loading={list.isLoading}
        toolbar={<><span className="text-[13px] text-muted-fg">{tree.length} of {items.length} departments</span>{admin && <Button className="ml-auto" size="sm" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New department</Button>}</>}
        empty={items.length&&!tree.length?<EmptyState title="No matching departments"/>: items.length === 0 ? (
          <EmptyState icon={<Building2 />} title="No departments yet" description="A department groups people (Sales, Support, Finance) with their own managers, office hours, receptionist and after-hours routing." action={admin && <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New department</Button>} />
        ) : null}
      >
        <Table>
          <thead><tr><Th>Department</Th><Th>Managers</Th><Th className="text-right">Members</Th><Th>Office hours</Th><Th>Receptionist</Th><Th>Groups</Th></tr></thead>
          <tbody>
            {tree.map(({ d, depth }) => (
              <tr key={d.id} className="hover:bg-subtle/60">
                <Td>
                  <Link to={tenantPath(tid, `departments/${d.id}`)} className="inline-flex items-center gap-2 font-medium hover:underline" style={{ paddingLeft: depth * 18 }}>
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: d.color ?? "hsl(var(--muted-fg))" }} />
                    {d.name}
                  </Link>
                  {d.description && <div className="truncate text-[12px] text-muted-fg" style={{ paddingLeft: depth * 18 + 18 }}>{d.description}</div>}
                </Td>
                <Td className="text-[12.5px]">{d.managers?.length ? d.managers.join(", ") : <span className="text-muted-fg">None yet</span>}</Td>
                <Td className="text-right tabular">{d.member_count ?? 0}</Td>
                <Td><div className="flex items-center gap-2">{hoursBadge(d.hours_now)}<span className="text-[12px] text-muted-fg">{d.hours_mode === "always" ? "Always open" : d.hours_schedule ?? "Parent's hours"}</span></div></Td>
                <Td className="font-mono">{d.operator_extension ?? <span className="font-sans text-muted-fg">–</span>}</Td>
                <Td className="text-[12.5px] text-muted-fg"><Link className="text-primary hover:underline" to={tenantPath(tid,"departments/"+d.id+"?tab=groups")}>{d.ring_group_count ?? 0} ring · {d.paging_group_count ?? 0} paging</Link></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {creating && <NewDepartmentDialog tid={tid} departments={items} onClose={() => setCreating(false)} />}
    </>
  );
}

function NewDepartmentDialog({ tid, departments, onClose }: { tid: string; departments: Department[]; onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const users = useQuery({ queryKey: ["users", tid], queryFn: () => api<Page<WebUser>>(`/tenants/${tid}/users`) });
  const [f, setF] = useState({ name: "", description: "", parent_id: "", color: COLORS[0]!, manager: "", members: [] as string[] });
  const save = useMutation({
    mutationFn: () => post<Department>(`/tenants/${tid}/departments`, {
      name: f.name, description: f.description || null, parent_id: f.parent_id || null, color: f.color,
      hours_mode: f.parent_id ? "parent" : "always",
      members: [...(f.manager ? [{ user_id: f.manager, role: "manager" }] : []), ...f.members.filter((m) => m !== f.manager).map((user_id) => ({ user_id, role: "member" }))],
    }),
    onSuccess: (d) => { toast.success(`${d.name} created`); qc.invalidateQueries({ queryKey: ["departments", tid] }); nav(tenantPath(tid, `departments/${d.id}`)); },
  });
  const err = save.error;
  const people = users.data?.items ?? [];
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title="New department" description="You can set office hours, the receptionist, routing and rights on the next screen."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="dept-form" type="submit" loading={save.isPending}>Create department</Button></>}>
      <form id="dept-form" className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Sales" autoFocus required /></Field>
          <Field label="Part of" hint="Optional: makes this a sub-department"><Select value={f.parent_id || "none"} onValueChange={(v) => setF({ ...f, parent_id: v === "none" ? "" : v })} options={[{ value: "none", label: "Top level" }, ...departments.map((d) => ({ value: d.id, label: d.name }))]} /></Field>
        </div>
        <Field label="Description"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Inbound and field sales, Riyadh" /></Field>
        <Field label="Colour"><ColorPicker value={f.color} onChange={(c) => setF({ ...f, color: c })} /></Field>
        <Field label="Manager" hint="Managers can add members and change the department's hours and routing."><Select value={f.manager || "none"} onValueChange={(v) => setF({ ...f, manager: v === "none" ? "" : v })} options={[{ value: "none", label: "Pick later" }, ...people.map((u) => ({ value: u.id, label: `${u.display_name}${u.extension ? ` (${u.extension})` : ""}` }))]} /></Field>
        <Field label="Members"><UserPicker users={people} value={f.members} onChange={(m) => setF({ ...f, members: m })} /></Field>
      </form>
    </Dialog>
  );
}

function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="flex gap-2">
      {COLORS.map((c) => (
        <button key={c} type="button" aria-label={`Colour ${c}`} aria-pressed={value === c} onClick={() => onChange(c)}
          className={cn("h-7 w-7 rounded-full border-2 transition", value === c ? "border-fg scale-110" : "border-transparent")} style={{ background: c }} />
      ))}
    </div>
  );
}

function UserPicker({ users, value, onChange, exclude = [] }: { users: WebUser[]; value: string[]; onChange: (v: string[]) => void; exclude?: string[] }) {
  const [q, setQ] = useState("");
  const shown = users.filter((u) => !exclude.includes(u.id) && `${u.display_name} ${u.email} ${u.extension ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="space-y-2">
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people by name, e-mail or extension" />
      <div className="grid max-h-52 gap-1 overflow-y-auto rounded-lg border border-border p-2 sm:grid-cols-2 scroll-thin">
        {shown.length === 0 && <p className="px-2 py-1.5 text-[12.5px] text-muted-fg">Nobody matches.</p>}
        {shown.map((u) => {
          const on = value.includes(u.id);
          return (
            <label key={u.id} className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px]", on ? "bg-primary/5" : "hover:bg-muted")}>
              <input type="checkbox" checked={on} onChange={() => onChange(on ? value.filter((x) => x !== u.id) : [...value, u.id])} className="accent-[hsl(var(--primary))]" />
              <span className="truncate">{u.display_name}</span>
              {u.extension && <span className="ml-auto font-mono text-[11.5px] text-muted-fg">{u.extension}</span>}
            </label>
          );
        })}
      </div>
      <p className="text-[12px] text-muted-fg">{value.length} selected</p>
    </div>
  );
}

// ============================================================================ department page
type DTab = "members" | "hours" | "groups" | "rights" | "options";

export function DepartmentPage() {
  const tid = useTenantId();
  const { deptId } = useParams();
  const { data: me } = useMe();
  const admin = rolesIn(me).has("tenant_admin");
  const nav = useNavigate();
  const qc = useQueryClient();
  const [url,setUrl]=useSearchParams();
  const key=url.get("tab");
  const tab:DTab=key==="hours"||key==="groups"||key==="rights"||key==="options"?key:"members";
  const setTab=(id:DTab)=>setUrl(id==="members"?{}:{tab:id});
  const [deleting, setDeleting] = useState(false);
  const q = useQuery({ queryKey: ["department", tid, deptId], queryFn: () => api<Department>(`/tenants/${tid}/departments/${deptId}`) });
  const remove = useMutation({
    mutationFn: () => del(`/tenants/${tid}/departments/${deptId}`),
    onSuccess: () => { toast.success("Department deleted"); qc.invalidateQueries({ queryKey: ["departments", tid] }); nav(tenantPath(tid, "departments")); },
    onError: (e) => toast.error(errorText(e)),
  });
  const d = q.data;
  const rights = new Set(d?.my_rights ?? []);
  const can = (r: Right) => admin || rights.has(r);
  if (q.isError) return <div className="mx-auto max-w-5xl px-6 py-8"><EmptyState icon={<Building2 />} title={q.error instanceof ApiError && q.error.status===404?"Department not found":"Unable to load department"} description={errorText(q.error)} action={<Link to={tenantPath(tid, "departments")}><Button variant="secondary">Back to departments</Button></Link>} /></div>;
  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <Link to={tenantPath(tid, "departments")} className="mb-3 inline-flex items-center gap-1.5 text-[13px] text-muted-fg hover:text-fg"><ArrowLeft className="h-4 w-4" />Departments</Link>
      {d && (
        <>
          <PageHeader
            eyebrow={d.parent_name ? `Part of ${d.parent_name}` : undefined}
            title={<span className="inline-flex items-center gap-3"><span className="h-3.5 w-3.5 rounded-full" style={{ background: d.color ?? "hsl(var(--muted-fg))" }} />{d.name}</span>}
            description={d.description ?? undefined}
            actions={<div className="flex items-center gap-2">{hoursBadge(d.hours_now)}{admin && <Button variant="secondary" size="sm" onClick={() => setDeleting(true)}><Trash2 className="h-4 w-4" />Delete</Button>}</div>}
          />
          <div className="mb-5 grid gap-3 sm:grid-cols-4">
            <Summary icon={<Users />} label="Members" value={String(d.members?.length ?? 0)} />
            <Summary icon={<Clock />} label="Office hours" value={d.hours_mode === "always" ? "Always open" : d.hours_schedule ?? "Parent's"} />
            <Summary icon={<Phone />} label="Receptionist (dial 0)" value={d.operator_extension ?? "Not set"} />
            <Summary icon={<PhoneForwarded />} label="Group pickup" value={d.pickup_enabled ? "*8" : "Off"} />
          </div>
          <Tabs value={tab} onChange={setTab} tabs={[
            { id: "members", label: `Members (${d.members?.length ?? 0})` }, { id: "hours", label: "Office hours and routing" },
            { id: "groups", label: `Ring and paging groups (${(d.ring_groups?.length ?? 0) + (d.paging_groups?.length ?? 0)})` },
            { id: "rights", label: "Rights" }, { id: "options", label: "Options" },
          ]} />
          {tab === "members" && <MembersTab tid={tid} d={d} canManage={can("manage_members")} admin={admin} />}
          {tab === "hours" && <HoursTab tid={tid} d={d} canEdit={can("edit_settings")} />}
          {tab === "groups" && <DeptGroupsTab tid={tid} d={d} canEdit={can("manage_groups")} />}
          {tab === "rights" && <RightsTab tid={tid} d={d} canEdit={admin} />}
          {tab === "options" && <OptionsTab tid={tid} d={d} canEdit={can("edit_settings")} admin={admin} />}
          <ConfirmDelete open={deleting} title={`Delete ${d.name}?`}
            description="Its members keep their extensions and settings. Its ring and paging groups stay, without a department, and sub-departments move to the top level."
            onCancel={() => setDeleting(false)} onConfirm={() => remove.mutate()} busy={remove.isPending} />
        </>
      )}
    </div>
  );
}

function Summary({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <Card className="flex items-center gap-3 p-4">
      <span className="rounded-lg bg-muted p-2 text-muted-fg [&>svg]:h-4 [&>svg]:w-4">{icon}</span>
      <span><span className="block text-[12px] text-muted-fg">{label}</span><span className="block text-[14px] font-medium">{value}</span></span>
    </Card>
  );
}

function useSaveDept(tid: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => patch<Department>(`/tenants/${tid}/departments/${id}`, body),
    onSuccess: () => { toast.success("Saved"); qc.invalidateQueries({ queryKey: ["department", tid, id] }); qc.invalidateQueries({ queryKey: ["departments", tid] }); },
    onError: (e) => { if (!(e instanceof ApiError && e.errors.length)) toast.error(errorText(e)); },
  });
}

function MembersTab({ tid, d, canManage, admin }: { tid: string; d: Department; canManage: boolean; admin: boolean }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["department", tid, d.id] }); qc.invalidateQueries({ queryKey: ["departments", tid] }); };
  const role = useMutation({
    mutationFn: ({ uid, r }: { uid: string; r: DeptRole }) => patch(`/tenants/${tid}/departments/${d.id}/members/${uid}`, { role: r }),
    onSuccess: refresh, onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (uid: string) => del(`/tenants/${tid}/departments/${d.id}/members/${uid}`),
    onSuccess: () => { toast.success("Removed from the department"); refresh(); }, onError: (e) => toast.error(errorText(e)),
  });
  const [term,search]=useState("");
  const members=(d.members??[]).filter(m=>[m.display_name,m.email,m.extension,m.role].join(" ").toLowerCase().includes(term.trim().toLowerCase()));
  return (
    <>
      <ListSearch value={term} onChange={search} label="Search members by name, extension or role"/>
      <TableCard loading={false}
        toolbar={<><span className="text-[13px] text-muted-fg">{members.length} members</span>{canManage && <Button className="ml-auto" size="sm" onClick={() => setAdding(true)}><UserPlus className="h-4 w-4" />Add people</Button>}</>}
        empty={term&&!members.length?<EmptyState title="No matching members"/>: members.length === 0 ? <EmptyState icon={<Users />} title="Nobody here yet" description="Add the people who work in this department. Members can pick up each other's calls with *8 and reach the receptionist with 0." action={canManage && <Button onClick={() => setAdding(true)}><UserPlus className="h-4 w-4" />Add people</Button>} /> : null}>
        <Table>
          <thead><tr><Th>Person</Th><Th>Extension</Th><Th>Status</Th><Th>Role in the department</Th>{canManage && <Th className="w-12" />}</tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.user_id} className={cn("hover:bg-subtle/60", m.disabled && "opacity-60")}>
                <Td><span className="inline-flex items-center gap-2"><Avatar name={m.display_name} size={26} /><span><span className="block font-medium">{m.display_name}</span><span className="block text-[12px] text-muted-fg">{m.email}</span></span></span></Td>
                <Td className="font-mono">{m.extension ?? <span className="font-sans text-muted-fg">No phone</span>}</Td>
                <Td className="text-[12.5px] capitalize text-muted-fg">{m.presence && m.presence !== "auto" ? m.presence.replace(/_/g, " ") : "–"}</Td>
                <Td className="w-56">
                  {canManage && (admin || m.role !== "manager") ? (
                    <Select value={m.role} onValueChange={(v) => role.mutate({ uid: m.user_id, r: v as DeptRole })} options={ROLES.filter((r) => admin || r.value !== "manager").map((r) => ({ value: r.value, label: r.label }))} />
                  ) : <Badge tone={m.role === "manager" ? "info" : "neutral"}>{ROLES.find((r) => r.value === m.role)?.label}</Badge>}
                </Td>
                {canManage && <Td>{(admin || m.role !== "manager") && <Button variant="ghost" size="iconSm" aria-label={`Remove ${m.display_name}`} disabled={remove.isPending} onClick={() => {if(window.confirm("Remove "+m.display_name+" from "+d.name+"? This changes their access to this department."))remove.mutate(m.user_id)}}><X className="h-4 w-4" /></Button>}</Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      <p className="mt-3 text-[12.5px] text-muted-fg">{ROLES.map((r) => `${r.label}: ${r.hint.toLowerCase()}`).join(". ")}. Change what each role may do in Rights.</p>
      {adding && <AddMembersDialog tid={tid} d={d} admin={admin} onClose={() => setAdding(false)} />}
    </>
  );
}

function AddMembersDialog({ tid, d, admin, onClose }: { tid: string; d: Department; admin: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ["users", tid], queryFn: () => api<Page<WebUser>>(`/tenants/${tid}/users`) });
  const [sel, setSel] = useState<string[]>([]);
  const [role, setRole] = useState<DeptRole>("member");
  const save = useMutation({
    mutationFn: () => post(`/tenants/${tid}/departments/${d.id}/members`, { user_ids: sel, role }),
    onSuccess: () => { toast.success(`${sel.length} added`); qc.invalidateQueries({ queryKey: ["department", tid, d.id] }); qc.invalidateQueries({ queryKey: ["departments", tid] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={`Add people to ${d.name}`} description="People can be in more than one department."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} disabled={!sel.length} loading={save.isPending}>Add {sel.length || ""}</Button></>}>
      <div className="space-y-4">
        <Field label="As"><Select value={role} onValueChange={(v) => setRole(v as DeptRole)} options={ROLES.filter((r) => admin || r.value !== "manager").map((r) => ({ value: r.value, label: `${r.label}: ${r.hint}` }))} /></Field>
        <UserPicker users={users.data?.items ?? []} value={sel} onChange={setSel} exclude={(d.members ?? []).map((m) => m.user_id)} />
      </div>
    </Dialog>
  );
}

function DestPicker({ label, value, onChange, allowOperator = true, allowNone, noneLabel, error, extensions }: {
  label: string; value: Dest | null; onChange: (d: Dest | null) => void; allowOperator?: boolean; allowNone?: boolean; noneLabel?: string; error?: string; extensions: Extension[];
}) {
  const types = (Object.keys(DEST_LABEL) as Dest["type"][]).filter((t) => allowOperator || t !== "operator");
  const t = value?.type ?? "none";
  return (
    <Field label={label} error={error}>
      <div className="flex gap-2">
        <div className="w-64 shrink-0">
          <Select value={t} onValueChange={(v) => onChange(v === "none" ? null : { type: v as Dest["type"], value: ["operator", "hangup"].includes(v) ? undefined : value?.value ?? "" })}
            options={[...(allowNone ? [{ value: "none", label: noneLabel ?? "Default" }] : []), ...types.map((x) => ({ value: x, label: DEST_LABEL[x] }))]} />
        </div>
        {value && (value.type === "extension" || value.type === "voicemail") && (
          <div className="flex-1"><Select value={value.value || ""} placeholder="Pick an extension" onValueChange={(v) => onChange({ ...value, value: v })} options={extensions.map((e) => ({ value: e.extension, label: `${e.extension} ${e.user_name ?? e.display_name ?? ""}` }))} /></div>
        )}
        {value && (value.type === "ring_group" || value.type === "queue" || value.type === "external") && (
          <Input className="flex-1 font-mono" value={value.value ?? ""} onChange={(e) => onChange({ ...value, value: e.target.value.trim() })} placeholder={value.type === "queue" ? "8001" : value.type === "ring_group" ? "6200" : "+966501234567"} />
        )}
      </div>
    </Field>
  );
}

function HoursTab({ tid, d, canEdit }: { tid: string; d: Department; canEdit: boolean }) {
  const schedules = useSchedules(tid);
  const exts = useExtensions(tid);
  const [f, setF] = useState({ hours_mode: d.hours_mode, schedule_id: d.schedule_id ?? "", operator_extension: d.operator_extension ?? "", closed_dest: d.closed_dest, holiday_dest: d.holiday_dest });
  const save = useSaveDept(tid, d.id);
  const err = save.error;
  const extensions = exts.data?.items ?? [];
  return (
    <Card className="space-y-5 p-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Office hours" error={fe(err, "hours_mode")}>
          <Select value={f.hours_mode} onValueChange={(v) => setF({ ...f, hours_mode: v as Department["hours_mode"] })} options={[
            { value: "always", label: "Always open" }, { value: "schedule", label: "Follow business hours…" }, ...(d.parent_id ? [{ value: "parent", label: `Same as ${d.parent_name}` }] : []),
          ]} />
        </Field>
        {f.hours_mode === "schedule" && (
          <Field label="Business hours" hint={schedules.isError ? "Business hours are not available right now." : "Weekly hours, holidays and the open/closed switch live on the Business hours page."} error={fe(err, "schedule_id")}>
            <Select value={f.schedule_id} placeholder="Pick business hours" onValueChange={(v) => setF({ ...f, schedule_id: v })} options={(schedules.data?.items ?? []).map((s) => ({ value: s.id, label: `${s.name} (${s.timezone})` }))} />
          </Field>
        )}
      </div>
      <Field label="Receptionist" hint="Members dial 0 to reach this extension. It's also the 'receptionist' destination below." error={fe(err, "operator_extension")}>
        <div className="max-w-sm"><Select value={f.operator_extension || "none"} onValueChange={(v) => setF({ ...f, operator_extension: v === "none" ? "" : v })} options={[{ value: "none", label: "None" }, ...extensions.map((e) => ({ value: e.extension, label: `${e.extension} ${e.user_name ?? e.display_name ?? ""}` }))]} /></div>
      </Field>
      <div className="rounded-lg border border-border p-4">
        <p className="mb-3 text-[13px] font-medium">When the department is closed, its ring groups send callers to</p>
        <div className="space-y-4">
          <DestPicker label="Outside office hours" value={f.closed_dest} onChange={(v) => setF({ ...f, closed_dest: v })} allowNone noneLabel="Receptionist's voicemail, else hang up" extensions={extensions} error={fe(err, "closed_dest.value") ?? fe(err, "closed_dest")} />
          <DestPicker label="On holidays" value={f.holiday_dest} onChange={(v) => setF({ ...f, holiday_dest: v })} allowNone noneLabel="Same as outside office hours" extensions={extensions} error={fe(err, "holiday_dest.value") ?? fe(err, "holiday_dest")} />
        </div>
        <p className="mt-3 text-[12px] text-muted-fg">A ring group can override these with its own rules.</p>
      </div>
      {canEdit && <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate({
        hours_mode: f.hours_mode, schedule_id: f.hours_mode === "schedule" ? f.schedule_id || null : null, operator_extension: f.operator_extension || null,
        closed_dest: f.closed_dest, holiday_dest: f.holiday_dest,
      })}>Save</Button></div>}
    </Card>
  );
}

function RightsTab({ tid, d, canEdit }: { tid: string; d: Department; canEdit: boolean }) {
  const [r, setR] = useState<Record<DeptRole, Right[]>>(d.rights);
  const save = useSaveDept(tid, d.id);
  const toggle = (role: DeptRole, right: Right) => setR((p) => ({ ...p, [role]: p[role].includes(right) ? p[role].filter((x) => x !== right) : [...p[role], right] }));
  return (
    <Card className="overflow-hidden">
      <Table>
        <thead><tr><Th>What they may do in {d.name}</Th>{ROLES.map((x) => <Th key={x.value} className="text-center">{x.label}</Th>)}</tr></thead>
        <tbody>
          {RIGHTS.map((right) => (
            <tr key={right.id}>
              <Td>{right.label}</Td>
              {ROLES.map((x) => (
                <Td key={x.value} className="text-center">
                  <input type="checkbox" aria-label={`${x.label}: ${right.label}`} disabled={!canEdit} checked={r[x.value].includes(right.id)} onChange={() => toggle(x.value, right.id)} className="h-4 w-4 accent-[hsl(var(--primary))]" />
                </Td>
              ))}
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="flex items-center justify-between border-t border-border p-4">
        <p className="text-[12.5px] text-muted-fg">Company admins can always do everything. Only company admins change rights, rename departments and appoint managers.</p>
        {canEdit && <Button loading={save.isPending} onClick={() => save.mutate({ rights: r })}>Save rights</Button>}
      </div>
    </Card>
  );
}

function OptionsTab({ tid, d, canEdit, admin }: { tid: string; d: Department; canEdit: boolean; admin: boolean }) {
  const all = useQuery({ queryKey: ["departments", tid], queryFn: () => api<Page<Department>>(`/tenants/${tid}/departments`) });
  const [f, setF] = useState({
    name: d.name, description: d.description ?? "", parent_id: d.parent_id ?? "", color: d.color ?? COLORS[0]!, language: d.language ?? "",
    pickup_enabled: d.pickup_enabled, publish_presence: d.publish_presence, record_calls: d.record_calls, caller_id_e164: d.caller_id_e164 ?? "",
  });
  const save = useSaveDept(tid, d.id);
  const err = save.error;
  const body = () => ({
    ...(admin ? { name: f.name, parent_id: f.parent_id || null } : {}),
    description: f.description || null, color: f.color, language: f.language || null, pickup_enabled: f.pickup_enabled,
    publish_presence: f.publish_presence, record_calls: f.record_calls, caller_id_e164: f.caller_id_e164 || null,
  });
  return (
    <Card className="space-y-5 p-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" error={fe(err, "name")}><Input value={f.name} disabled={!admin} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Part of" error={fe(err, "parent_id")}>
          <Select value={f.parent_id || "none"} onValueChange={(v) => admin && setF({ ...f, parent_id: v === "none" ? "" : v })} options={[{ value: "none", label: "Top level" }, ...(all.data?.items ?? []).filter((x) => x.id !== d.id).map((x) => ({ value: x.id, label: x.name }))]} />
        </Field>
      </div>
      <Field label="Description"><Textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Colour"><ColorPicker value={f.color} onChange={(c) => setF({ ...f, color: c })} /></Field>
        <Field label="Language for callers" hint="Prompts played to this department's callers. Empty = the company's." error={fe(err, "language")}>
          <Select value={f.language || "default"} onValueChange={(v) => setF({ ...f, language: v === "default" ? "" : v })} options={[{ value: "default", label: "Company default" }, { value: "en", label: "English" }, { value: "ar", label: "Arabic" }]} />
        </Field>
      </div>
      <Field label="Department caller ID" hint="Shown on outside calls by members who have no number of their own (E.164)." error={fe(err, "caller_id_e164")}>
        <Input className="max-w-xs font-mono" value={f.caller_id_e164} onChange={(e) => setF({ ...f, caller_id_e164: e.target.value.trim() })} placeholder="+966112345678" />
      </Field>
      <div className="space-y-3 rounded-lg border border-border p-4">
        {([
          ["pickup_enabled", "Group call pickup (*8)", "Members can answer a call ringing a colleague's phone by dialling *8."],
          ["publish_presence", "Members see each other's status", "Even when the company hides status from everyone else."],
          ["record_calls", "Record every call of its members", "Recordings appear in Call history under the usual retention."],
        ] as const).map(([k, label, hint]) => (
          <label key={k} className="flex items-start justify-between gap-4">
            <span><span className="block text-[13px] font-medium">{label}</span><span className="block text-[12px] text-muted-fg">{hint}</span></span>
            <Switch checked={f[k]} onCheckedChange={(v) => setF({ ...f, [k]: v })} />
          </label>
        ))}
      </div>
      {canEdit && <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate(body())}>Save</Button></div>}
    </Card>
  );
}

function DeptGroupsTab({ tid, d, canEdit }: { tid: string; d: Department; canEdit: boolean }) {
  return (
    <div className="space-y-6">
      <RingGroupsTab tid={tid} canAdd={canEdit} departmentId={d.id} />
      <PagingTab tid={tid} canAdd={canEdit} departmentId={d.id} />
    </div>
  );
}

// ============================================================================ ring groups
function RowMenu({ label, onEdit, onDelete }: { label: string; onEdit: () => void; onDelete: () => void }) {
  return (
    <Menu>
      <MenuTrigger asChild><Button variant="ghost" size="iconSm" aria-label={`Actions for ${label}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
      <MenuContent>
        <MenuItem icon={<Pencil />} onSelect={onEdit}>Edit</MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 />} danger onSelect={onDelete}>Delete</MenuItem>
      </MenuContent>
    </Menu>
  );
}

function RingGroupsTab({ tid, canAdd, departmentId }: { tid: string; canAdd: boolean; departmentId?: string }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["ring-groups", tid, departmentId ?? "all"], queryFn: () => api<Page<RingGroup>>(`/tenants/${tid}/ring-groups${departmentId ? `?department_id=${departmentId}` : ""}`) });
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [deleting, setDeleting] = useState<RingGroup | null>(null);
  const remove = useMutation({
    mutationFn: (g: RingGroup) => del(`/tenants/${tid}/ring-groups/${g.id}`),
    onSuccess: () => { toast.success("Ring group deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["ring-groups", tid] }); qc.invalidateQueries({ queryKey: ["department", tid] }); qc.invalidateQueries({ queryKey: ["departments",tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const [term,search]=useState("");
  const items=(list.data?.items??[]).filter(g=>[g.name,g.number,g.department_name,g.member_list].join(" ").toLowerCase().includes(term.trim().toLowerCase()));
  if(list.isError)return <ListError retry={()=>void list.refetch()}/>;
  return (
    <>
      <ListSearch value={term} onChange={search} label="Search groups by name, number or department"/>
      <TableCard loading={list.isLoading}
        toolbar={<><span className="text-[13px] font-medium">Ring groups</span><span className="text-[13px] text-muted-fg">{items.length}</span>{canAdd && <Button className="ml-auto" size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New ring group</Button>}</>}
        empty={term&&!items.length?<EmptyState title="No matching groups"/>: items.length === 0 ? <EmptyState icon={<Phone />} title="No ring groups" description="A ring group is a number that rings several people: all at once, in order, or taking turns. Point a phone number or IVR option at it." action={canAdd && <Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New ring group</Button>} /> : null}>
        <Table>
          <thead><tr><Th>Ring group</Th><Th>Number</Th>{!departmentId && <Th>Department</Th>}<Th>How it rings</Th><Th>Members</Th><Th>Now</Th><Th>No answer</Th><Th className="w-12" /></tr></thead>
          <tbody>
            {items.map((g) => (
              <tr key={g.id} className={cn("hover:bg-subtle/60", !g.enabled && "opacity-60")}>
                <Td className="font-medium">{g.name}{!g.enabled && <Badge className="ml-2">Off</Badge>}</Td>
                <Td className="font-mono">{g.number}</Td>
                {!departmentId && <Td className="text-[12.5px]">{g.department_name ?? <span className="text-muted-fg">–</span>}</Td>}
                <Td className="text-[12.5px] text-muted-fg">{STRATEGIES.find((s) => s.value === g.strategy)?.label} · {g.ring_seconds}s</Td>
                <Td className="font-mono text-[12px]">{g.member_list ?? <span className="font-sans text-muted-fg">Nobody</span>}</Td>
                <Td>{hoursBadge(g.hours_now)}</Td>
                <Td className="text-[12.5px] text-muted-fg">{destText(g.no_answer_dest)}</Td>
                <Td><RowMenu label={g.name} onEdit={() => setEditing(g.id)} onDelete={() => setDeleting(g)} /></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {editing && <RingGroupDialog tid={tid} id={editing === "new" ? null : editing} departmentId={departmentId} onClose={() => setEditing(null)} />}
      <ConfirmDelete open={!!deleting} title={`Delete ring group ${deleting?.number}?`} description="Callers to this number get 'not found'. Phone numbers and IVR options that point here need a new target."
        onCancel={() => setDeleting(null)} onConfirm={() => deleting && remove.mutate(deleting)} busy={remove.isPending} />
    </>
  );
}

function RingGroupDialog({ tid, id, departmentId, onClose }: { tid: string; id: string | null; departmentId?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const existing = useQuery({ queryKey: ["ring-group", tid, id], enabled: !!id, queryFn: () => api<RingGroup>(`/tenants/${tid}/ring-groups/${id}`) });
  if (id && !existing.data) return null;
  return <RingGroupForm tid={tid} g={existing.data ?? null} departmentId={departmentId} onClose={onClose} onSaved={() => { qc.invalidateQueries({ queryKey: ["ring-groups", tid] }); qc.invalidateQueries({ queryKey: ["ring-group", tid] }); qc.invalidateQueries({ queryKey: ["department", tid] }); qc.invalidateQueries({ queryKey: ["departments", tid] }); }} />;
}

function RingGroupForm({ tid, g, departmentId, onClose, onSaved }: { tid: string; g: RingGroup | null; departmentId?: string; onClose: () => void; onSaved: () => void }) {
  const depts = useQuery({ queryKey: ["departments", tid], queryFn: () => api<Page<Department>>(`/tenants/${tid}/departments`) });
  const schedules = useSchedules(tid);
  const exts = useExtensions(tid);
  const extensions = exts.data?.items ?? [];
  const [f, setF] = useState(() => ({
    name: g?.name ?? "", number: g?.number ?? "", department_id: g?.department_id ?? departmentId ?? "", strategy: g?.strategy ?? "ring_all",
    ring_seconds: g?.ring_seconds ?? 20, rounds: g?.rounds ?? 1, caller_id_prefix: g?.caller_id_prefix ?? "", ringback: g?.ringback ?? "ring",
    hours_mode: g?.hours_mode ?? (departmentId ? "department" : "always"), schedule_id: g?.schedule_id ?? "",
    no_answer_dest: g?.no_answer_dest ?? null, closed_dest: g?.closed_dest ?? null, holiday_dest: g?.holiday_dest ?? null, enabled: g?.enabled ?? true,
    members: (g?.members ?? []).map((m) => (m.extension_id ? { extension_id: m.extension_id } : { external_number: m.external_number ?? "" })) as Array<{ extension_id?: string; external_number?: string }>,
  }));
  const [outside, setOutside] = useState("");
  const [at, setAt] = useState("");
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));
  const numberCheck = useQuery({
    queryKey: ["group-number", tid, f.number, g?.id], enabled: /^[0-9]{3,6}$/.test(f.number) && f.number !== g?.number,
    queryFn: () => api<{ free: boolean; problem: string | null }>(`/tenants/${tid}/group-numbers/check?number=${f.number}${g ? `&ring_group_id=${g.id}` : ""}`),
  });
  const preview = useQuery({
    queryKey: ["ring-group-preview", tid, g?.id, at, g?.version], enabled: !!g,
    queryFn: () => api<{ hours: HoursState; steps: string[]; destination: Dest; action: string }>(`/tenants/${tid}/ring-groups/${g!.id}/preview${at ? `?at=${encodeURIComponent(new Date(at).toISOString())}` : ""}`),
  });
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, department_id: f.department_id || null, caller_id_prefix: f.caller_id_prefix || null, schedule_id: f.hours_mode === "schedule" ? f.schedule_id || null : null };
      return g ? patch<RingGroup>(`/tenants/${tid}/ring-groups/${g.id}`, body) : post<RingGroup>(`/tenants/${tid}/ring-groups`, body);
    },
    onSuccess: () => { toast.success(g ? "Ring group saved" : "Ring group created"); onSaved(); onClose(); },
  });
  const err = save.error;
  const label = (m: { extension_id?: string; external_number?: string }) => {
    if (m.external_number) return { main: m.external_number, sub: "Outside number" };
    const e = extensions.find((x) => x.id === m.extension_id);
    return { main: e?.extension ?? "…", sub: e?.user_name ?? e?.display_name ?? "" };
  };
  const move = (i: number, by: number) => { const m = [...f.members]; const [x] = m.splice(i, 1); m.splice(i + by, 0, x!); set("members", m); };
  const unused = extensions.filter((e) => !f.members.some((m) => m.extension_id === e.id));
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={g ? `Edit ring group ${g.number}` : "New ring group"} description="Changes apply to the next call."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="rg-form" type="submit" loading={save.isPending}>{g ? "Save" : "Create ring group"}</Button></>}>
      <form id="rg-form" className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Sales line" required autoFocus /></Field>
          <Field label="Number" hint={numberCheck.data && !numberCheck.data.free ? undefined : "3 to 6 digits, e.g. 6200"} error={fe(err, "number") ?? (numberCheck.data?.free === false ? numberCheck.data.problem ?? "In use" : undefined)}>
            <Input value={f.number} onChange={(e) => set("number", e.target.value.replace(/\D/g, "").slice(0, 6))} className="font-mono" placeholder="6200" required />
          </Field>
          <Field label="Department" error={fe(err, "department_id")}>
            <Select value={f.department_id || "none"} onValueChange={(v) => set("department_id", v === "none" ? "" : v)} options={[{ value: "none", label: "No department" }, ...(depts.data?.items ?? []).map((d) => ({ value: d.id, label: d.name }))]} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="How it rings"><Select value={f.strategy} onValueChange={(v) => set("strategy", v as RingGroup["strategy"])} options={STRATEGIES} /></Field>
          <Field label={f.strategy === "ring_all" ? "Ring for (seconds)" : "Ring each for (seconds)"} error={fe(err, "ring_seconds")}><Input type="number" min={1} max={300} value={f.ring_seconds} onChange={(e) => set("ring_seconds", Number(e.target.value))} /></Field>
          {f.strategy !== "ring_all" && <Field label="Times through the list" error={fe(err, "rounds")}><Select value={String(f.rounds)} onValueChange={(v) => set("rounds", Number(v))} options={[1, 2, 3].map((n) => ({ value: String(n), label: String(n) }))} /></Field>}
        </div>
        <Field label={`Members (${f.members.length})`} hint={f.strategy === "ring_all" ? "Everyone rings together." : "Rings top to bottom. Use the arrows to change the order."} error={fe(err, "members")}>
          <div className="space-y-1.5">
            {f.members.map((m, i) => {
              const l = label(m);
              return (
                <div key={`${m.extension_id ?? m.external_number}`} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5">
                  {f.strategy !== "ring_all" && <span className="w-5 text-center text-[12px] text-muted-fg">{i + 1}</span>}
                  <span className="font-mono text-[13px]">{l.main}</span><span className="truncate text-[12px] text-muted-fg">{l.sub}</span>
                  <span className="ml-auto flex gap-0.5">
                    {f.strategy !== "ring_all" && <><Button type="button" variant="ghost" size="iconSm" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp className="h-3.5 w-3.5" /></Button>
                    <Button type="button" variant="ghost" size="iconSm" aria-label="Move down" disabled={i === f.members.length - 1} onClick={() => move(i, 1)}><ArrowDown className="h-3.5 w-3.5" /></Button></>}
                    <Button type="button" variant="ghost" size="iconSm" aria-label={`Remove ${l.main}`} onClick={() => set("members", f.members.filter((_, j) => j !== i))}><X className="h-3.5 w-3.5" /></Button>
                  </span>
                </div>
              );
            })}
            <div className="flex flex-wrap gap-2 pt-1">
              <div className="w-64"><Select value="" placeholder="Add an extension…" onValueChange={(v) => set("members", [...f.members, { extension_id: v }])} options={unused.map((e) => ({ value: e.id, label: `${e.extension} ${e.user_name ?? e.display_name ?? ""}` }))} /></div>
              <div className="flex gap-1.5">
                <Input value={outside} onChange={(e) => setOutside(e.target.value.trim())} placeholder="or an outside number" className="w-48 font-mono" />
                <Button type="button" variant="secondary" size="sm" disabled={!/^\+?[0-9]{3,15}$/.test(outside)} onClick={() => { set("members", [...f.members, { external_number: outside }]); setOutside(""); }}>Add</Button>
              </div>
            </div>
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Office hours" error={fe(err, "hours_mode")}>
            <Select value={f.hours_mode} onValueChange={(v) => set("hours_mode", v as RingGroup["hours_mode"])} options={[{ value: "always", label: "Always open" }, { value: "department", label: "The department's hours" }, { value: "schedule", label: "Its own business hours…" }]} />
          </Field>
          {f.hours_mode === "schedule" && <Field label="Business hours" error={fe(err, "schedule_id")}><Select value={f.schedule_id} placeholder="Pick business hours" onValueChange={(v) => set("schedule_id", v)} options={(schedules.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))} /></Field>}
        </div>
        <div className="space-y-4 rounded-lg border border-border p-4">
          <DestPicker label="If nobody answers" value={f.no_answer_dest} onChange={(v) => set("no_answer_dest", v)} allowNone noneLabel="Play 'not available' and hang up" extensions={extensions} error={fe(err, "no_answer_dest.value") ?? fe(err, "no_answer_dest")} />
          {f.hours_mode !== "always" && <>
            <DestPicker label="When closed" value={f.closed_dest} onChange={(v) => set("closed_dest", v)} allowNone noneLabel="The department's rule" extensions={extensions} error={fe(err, "closed_dest.value") ?? fe(err, "closed_dest")} />
            <DestPicker label="On holidays" value={f.holiday_dest} onChange={(v) => set("holiday_dest", v)} allowNone noneLabel="Same as when closed" extensions={extensions} error={fe(err, "holiday_dest.value") ?? fe(err, "holiday_dest")} />
          </>}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name prefix on members' phones" hint="So they know it's a group call, e.g. 'Sales: '" error={fe(err, "caller_id_prefix")}><Input value={f.caller_id_prefix} maxLength={20} onChange={(e) => set("caller_id_prefix", e.target.value)} placeholder="Sales: " /></Field>
          <Field label="Caller hears"><Select value={f.ringback} onValueChange={(v) => set("ringback", v as RingGroup["ringback"])} options={[{ value: "ring", label: "Ringing" }, { value: "music", label: "Music on hold" }]} /></Field>
        </div>
        <label className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
          <span><span className="block text-[13px] font-medium">Taking calls</span><span className="block text-[12px] text-muted-fg">Off = callers hear 'not available'.</span></span>
          <Switch checked={f.enabled} onCheckedChange={(v) => set("enabled", v)} />
        </label>
        {g && (
          <div className="rounded-lg bg-muted/60 p-4">
            <div className="mb-2 flex items-center gap-3"><span className="text-[13px] font-medium">Test the routing (saved settings)</span>
              <Input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className="ml-auto w-56" aria-label="At" /></div>
            {preview.data && <ol className="list-decimal space-y-0.5 pl-5 text-[13px]">{preview.data.steps.map((s, i) => <li key={i}>{fromServer(s)}</li>)}<li>{destText(preview.data.destination)}</li></ol>}
          </div>
        )}
      </form>
    </Dialog>
  );
}

// ============================================================================ paging
function PagingTab({ tid, canAdd, departmentId }: { tid: string; canAdd: boolean; departmentId?: string }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["paging-groups", tid, departmentId ?? "all"], queryFn: () => api<Page<PagingGroup>>(`/tenants/${tid}/paging-groups${departmentId ? `?department_id=${departmentId}` : ""}`) });
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [deleting, setDeleting] = useState<PagingGroup | null>(null);
  const remove = useMutation({
    mutationFn: (g: PagingGroup) => del(`/tenants/${tid}/paging-groups/${g.id}`),
    onSuccess: () => { toast.success("Paging group deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["paging-groups", tid] }); qc.invalidateQueries({ queryKey: ["department", tid] }); qc.invalidateQueries({ queryKey: ["departments",tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const [term,search]=useState("");
  const items=(list.data?.items??[]).filter(g=>[g.name,g.number,g.department_name,g.member_list].join(" ").toLowerCase().includes(term.trim().toLowerCase()));
  if(list.isError)return <ListError retry={()=>void list.refetch()}/>;
  return (
    <>
      <ListSearch value={term} onChange={search} label="Search groups by name, number or department"/>
      <TableCard loading={list.isLoading}
        toolbar={<><span className="text-[13px] font-medium">Paging and intercom</span><span className="text-[13px] text-muted-fg">{items.length}</span>{canAdd && <Button className="ml-auto" size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New paging group</Button>}</>}
        empty={term&&!items.length?<EmptyState title="No matching groups"/>: items.length === 0 ? <EmptyState icon={<Megaphone />} title="No paging groups" description="Dial one number to speak through the speakers of several desk phones at once (page), or have them answer hands-free so people can talk back (intercom)." action={canAdd && <Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New paging group</Button>} /> : null}>
        <Table>
          <thead><tr><Th>Paging group</Th><Th>Number</Th>{!departmentId && <Th>Department</Th>}<Th>Type</Th><Th>Phones</Th><Th>Who can call it</Th><Th className="w-12" /></tr></thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id} className={cn("hover:bg-subtle/60", !p.enabled && "opacity-60")}>
                <Td className="font-medium">{p.name}</Td>
                <Td className="font-mono">{p.number}</Td>
                {!departmentId && <Td className="text-[12.5px]">{p.department_name ?? <span className="text-muted-fg">–</span>}</Td>}
                <Td>{p.mode === "page" ? <Badge>One-way page</Badge> : <Badge tone="info">Two-way intercom</Badge>}</Td>
                <Td className="font-mono text-[12px]">{p.member_list ?? "–"}</Td>
                <Td className="text-[12.5px] text-muted-fg">{{ anyone: "Anyone", department: "The department", members: "Only its members" }[p.allowed_callers]}</Td>
                <Td><RowMenu label={p.name} onEdit={() => setEditing(p.id)} onDelete={() => setDeleting(p)} /></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {editing && <PagingDialog tid={tid} id={editing === "new" ? null : editing} departmentId={departmentId} onClose={() => setEditing(null)} />}
      <ConfirmDelete open={!!deleting} title={`Delete paging group ${deleting?.number}?`} description="Dialling this number will no longer reach the phones."
        onCancel={() => setDeleting(null)} onConfirm={() => deleting && remove.mutate(deleting)} busy={remove.isPending} />
    </>
  );
}

function PagingDialog({ tid, id, departmentId, onClose }: { tid: string; id: string | null; departmentId?: string; onClose: () => void }) {
  const existing = useQuery({ queryKey: ["paging-group", tid, id], enabled: !!id, queryFn: () => api<PagingGroup>(`/tenants/${tid}/paging-groups/${id}`) });
  if (id && !existing.data) return null;
  return <PagingForm tid={tid} p={existing.data ?? null} departmentId={departmentId} onClose={onClose} />;
}

function PagingForm({ tid, p, departmentId, onClose }: { tid: string; p: PagingGroup | null; departmentId?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const depts = useQuery({ queryKey: ["departments", tid], queryFn: () => api<Page<Department>>(`/tenants/${tid}/departments`) });
  const exts = useExtensions(tid);
  const [f, setF] = useState(() => ({
    name: p?.name ?? "", number: p?.number ?? "", department_id: p?.department_id ?? departmentId ?? "", mode: p?.mode ?? "page",
    allowed_callers: p?.allowed_callers ?? "anyone", max_seconds: p?.max_seconds ?? 120, enabled: p?.enabled ?? true,
    members: (p?.members ?? []).map((m) => m.extension_id),
  }));
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, department_id: f.department_id || null };
      return p ? patch(`/tenants/${tid}/paging-groups/${p.id}`, body) : post(`/tenants/${tid}/paging-groups`, body);
    },
    onSuccess: () => { toast.success(p ? "Paging group saved" : "Paging group created"); qc.invalidateQueries({ queryKey: ["paging-groups", tid] }); qc.invalidateQueries({ queryKey: ["paging-group", tid] }); qc.invalidateQueries({ queryKey: ["department", tid] }); qc.invalidateQueries({ queryKey: ["departments", tid] }); onClose(); },
  });
  const err = save.error;
  const extensions = exts.data?.items ?? [];
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={p ? `Edit paging group ${p.number}` : "New paging group"} description="Desk phones must support auto-answer (Call-Info answer-after=0). Most Yealink, Poly and Cisco phones do."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="pg-form" type="submit" loading={save.isPending}>{p ? "Save" : "Create paging group"}</Button></>}>
      <form id="pg-form" className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Name" error={fe(err, "name")}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Warehouse floor" required autoFocus /></Field>
          <Field label="Number" error={fe(err, "number")}><Input value={f.number} onChange={(e) => setF({ ...f, number: e.target.value.replace(/\D/g, "").slice(0, 6) })} className="font-mono" placeholder="6300" required /></Field>
          <Field label="Department" error={fe(err, "department_id")}><Select value={f.department_id || "none"} onValueChange={(v) => setF({ ...f, department_id: v === "none" ? "" : v })} options={[{ value: "none", label: "No department" }, ...(depts.data?.items ?? []).map((d) => ({ value: d.id, label: d.name }))]} /></Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Type"><Select value={f.mode} onValueChange={(v) => setF({ ...f, mode: v as PagingGroup["mode"] })} options={[{ value: "page", label: "One-way page (announcement)" }, { value: "intercom", label: "Two-way intercom" }]} /></Field>
          <Field label="Who can call it" error={fe(err, "allowed_callers")}><Select value={f.allowed_callers} onValueChange={(v) => setF({ ...f, allowed_callers: v as PagingGroup["allowed_callers"] })} options={[{ value: "anyone", label: "Anyone in the company" }, { value: "department", label: "Members of the department" }, { value: "members", label: "Only the phones in the group" }]} /></Field>
          <Field label="Longest page (seconds)" error={fe(err, "max_seconds")}><Input type="number" min={10} max={900} value={f.max_seconds} onChange={(e) => setF({ ...f, max_seconds: Number(e.target.value) })} /></Field>
        </div>
        <Field label={`Phones (${f.members.length})`} error={fe(err, "members")}>
          <div className="grid max-h-52 gap-1 overflow-y-auto rounded-lg border border-border p-2 sm:grid-cols-3 scroll-thin">
            {extensions.map((e) => {
              const on = f.members.includes(e.id);
              return (
                <label key={e.id} className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px]", on ? "bg-primary/5" : "hover:bg-muted")}>
                  <input type="checkbox" checked={on} onChange={() => setF({ ...f, members: on ? f.members.filter((x) => x !== e.id) : [...f.members, e.id] })} className="accent-[hsl(var(--primary))]" />
                  <span className="font-mono">{e.extension}</span><span className="truncate text-muted-fg">{e.user_name ?? e.display_name}</span>
                </label>
              );
            })}
          </div>
        </Field>
        <label className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
          <span><span className="block text-[13px] font-medium">On</span><span className="block text-[12px] text-muted-fg">Off = callers hear 'not available'.</span></span>
          <Switch checked={f.enabled} onCheckedChange={(v) => setF({ ...f, enabled: v })} />
        </label>
      </form>
    </Dialog>
  );
}
