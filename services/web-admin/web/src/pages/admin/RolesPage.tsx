import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { Check, Headphones, Pencil, Plus, Search, ShieldCheck, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { api, del, errorText, patch, post } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { COMPANY_ROLES, ROLE_LABEL, type Role } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/misc";
import { cn } from "@/lib/cn";

type Grants = { roles: Role[]; playback: boolean; controls: boolean; deletion: boolean };
type Profile = Grants & { id: string; name: string; description: string; revision: number };
type Person = Grants & { id: string; display_name: string; extension: string|null; disabled: boolean; role_id: string|null; revision: number };
type Data = { profiles: Profile[]; people: Person[]; capabilities: {key:string; label:string; roles:Role[]}[] };
type Draft = { person?: Person; profile?: Profile; members: string[]; remove?: boolean; data: Data };
const hints: Partial<Record<Role,string>> = {
  tenant_admin: "Manage users, security, telephony and company settings",
  supervisor: "Monitor live queues, review calls and coach agents",
  agent: "Make calls, answer queues and handle conversations",
  quality: "Review calls, scorecards and coaching",
  developer: "Use phone tools, API keys and flow drafts",
  auditor: "Read access settings, audit history and users",
  integration_admin: "Manage connections, API keys and webhooks",
};
const baseGrants = (g?: Grants): Grants => ({
  roles: g?.roles ?? ["agent"], playback: g?.playback ?? false, controls: g?.controls ?? false,
  deletion: !!(g?.deletion && g.playback && g.roles.includes("tenant_admin")),
});
const selectStyle = "h-10 max-w-full rounded-lg border border-border bg-card px-3 text-sm text-fg";
const groups = (g: Grants) => g.roles.map(r => ROLE_LABEL[r]).join(", ");
const recording = (g: Grants) => [g.playback && "Playback", g.controls && "Live controls", g.deletion && g.playback && g.roles.includes("tenant_admin") && "Delete"].filter(Boolean).join(" · ") || "No recording access";
const personName = (u: Person) => u.display_name + (u.extension ? " · " + u.extension : "");

export function RolesPage() {
  const tid = useTenantId();
  const {data:me} = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const base = "/tenants/"+tid+"/company-roles";
  const [params,setParams] = useSearchParams();
  const [search,setSearch] = useState("");
  const [filter,setFilter] = useState("");
  const [draft,setDraft] = useState<Draft|null>(null);
  const qc = useQueryClient();
  const q = useQuery({queryKey:["company-roles",tid], queryFn:()=>api<Data>(base), enabled:canEdit});
  const data = q.data;
  if (!canEdit) return <div className="p-8">Only a company administrator can manage permissions.</div>;
  if (!data) return <div className="p-8">{q.error ? errorText(q.error) : "Loading permissions…"}</div>;
  const {people,profiles} = data;
  const selected = people.find(u=>u.id===params.get("user"));
  const matching = people.filter(u=>(!filter || (filter==="direct" ? !u.role_id : filter===u.role_id)) &&
    personName(u).toLowerCase().includes(search.trim().toLowerCase()));
  const openRole = (profile?:Profile,remove=false) => setDraft({data,profile,remove,members:people.filter(u=>u.role_id===profile?.id).map(u=>u.id)});
  function close(){
    setDraft(null);
    if(params.has("user")) setParams({}, {replace:true});
  }
  async function refresh(){
    close();
    await Promise.all(["company-roles","users","user","access-report","me","rec-library","rec-library-summary","rec-library-one"].map(k=>
      qc.invalidateQueries({queryKey:k==="me"?[k]:[k,tid]})));
  }
  return <main className="mx-auto max-w-7xl space-y-5 px-4 py-7 sm:px-6">
    <PageHeader title="Roles & permissions" description="Assign a shared role or manage access for one person."
      actions={<Button onClick={()=>openRole()}><Plus size={16}/>Create role</Button>}/>
    <section aria-label="Custom roles">
      <div className="mb-3 flex items-center gap-2"><ShieldCheck size={17} className="text-primary"/><h2 className="text-sm font-semibold">Custom roles</h2><Badge>{profiles.length}</Badge></div>
      {profiles.length === 0 ? <Card className="flex flex-wrap items-center justify-between gap-3 p-5">
        <div><p className="text-sm font-medium">Set up a role for your team</p>
        <p className="mt-1 text-sm text-muted-fg">Combine permission groups and choose who can play, control or delete recordings. Changes apply to every member.</p></div>
        <Button variant="secondary" onClick={()=>openRole()}>Create first role</Button></Card> :
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{profiles.map(p=>{
          const count = people.filter(u=>u.role_id===p.id).length;
          return <Card key={p.id} className="min-w-0 space-y-2 p-4">
            <div className="flex items-center justify-between gap-3"><h3 className="break-words text-sm font-semibold">{p.name}</h3>
              <button className="shrink-0 text-xs font-medium text-primary hover:underline" onClick={()=>{setFilter(p.id);setSearch("")}}>{count} {count===1?"member":"members"}</button></div>
            {p.description && <p className="break-words text-xs text-muted-fg">{p.description}</p>}
            <p className="text-sm">{groups(p)}</p><p className="text-xs text-muted-fg">{recording(p)}</p>
            <div className="flex gap-2 border-t border-border pt-3">
              <Button size="sm" variant="secondary" onClick={()=>openRole(p)}><Pencil size={14}/>Edit role</Button>
              <Button size="sm" variant="ghost" disabled={!!count} title={count?"Reassign members first":"Delete this role"} onClick={()=>openRole(p,true)}><Trash2 size={14}/>Delete</Button>
            </div>
          </Card>})}</div>}
    </section>
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4">
        <div className="flex items-center gap-2"><Users size={17} className="text-primary"/><h2 className="text-sm font-semibold">User access</h2><Badge>{matching.length} of {people.length}</Badge></div>
        <div className="flex flex-wrap gap-2">
          <div className="relative"><Search size={16} className="absolute left-3 top-3 text-muted-fg"/>
            <Input className="h-10 pl-9" placeholder="Name or extension" aria-label="Find user" value={search} onChange={e=>setSearch(e.target.value)}/></div>
          <select className={selectStyle} aria-label="Filter by assignment" value={filter} onChange={e=>setFilter(e.target.value)}>
            <option value="">All assignments</option><option value="direct">Individual access</option>
            {profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
      </div>
      {params.has("user") && !selected && <p className="p-4 text-sm text-danger">That user is unavailable.</p>}
      {matching.length===0 && <p className="p-6 text-sm text-muted-fg">No matching users. Try another name or assignment.</p>}
      {matching.map(u=><div key={u.id} className="grid items-center gap-3 border-b border-border px-5 py-4 text-[13px] last:border-0 md:grid-cols-[1fr_1fr_1fr_auto]">
        <div className="min-w-0"><div className="break-words font-medium">{u.display_name} {me?.user.id===u.id && <Badge>You</Badge>} {u.disabled && <Badge tone="warning">Disabled</Badge>}</div>
          <p className="mt-1 text-xs text-muted-fg">{u.extension?"Ext. "+u.extension:"No extension"}</p></div>
        <div><span className={u.role_id?"font-medium text-primary":"font-medium"}>{profiles.find(p=>p.id===u.role_id)?.name ?? "Individual access"}</span>
          <p className="mt-1 text-xs text-muted-fg">{groups(u)}</p></div>
        <div className="flex flex-wrap gap-1"><Badge tone={u.playback?"success":"neutral"}><Headphones size={12} className="mr-1"/>Playback {u.playback?"on":"off"}</Badge>
          {u.controls && <Badge tone="info">Live controls</Badge>}
          {u.deletion && u.playback && u.roles.includes("tenant_admin") && <Badge tone="warning">Delete</Badge>}</div>
        <Button size="sm" variant="secondary" aria-label={"Manage access for "+personName(u)} onClick={()=>setDraft({data,person:u,members:[]})}>Manage access</Button>
      </div>)}
    </Card>
    {(draft || selected) && <Editor key={tid} base={base} draft={draft ?? {data,person:selected,members:[]}} self={me?.user.id} close={close} refresh={refresh}/>}
  </main>;
}

function Editor({draft,base,self,close,refresh}:{draft:Draft;base:string;self?:string;close:()=>void;refresh:()=>Promise<void>}) {
  const [snapshot] = useState(draft);
  const {profile:p,person:u,remove,members,data} = snapshot;
  const [name,setName] = useState(p?.name ?? "");
  const [description,setDescription] = useState(p?.description ?? "");
  const [assigned,setAssigned] = useState(u?.role_id ?? "");
  const [individual,setIndividual] = useState(()=>baseGrants(u ?? p));
  const [review,setReview] = useState(!!remove);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const role = data.profiles.find(x=>x.id===assigned);
  const g = role ?? individual;
  const own = !!self && (self===u?.id || members.includes(self));
  const admin = g.roles.includes("tenant_admin");
  const playable = g.roles.some(r=>["tenant_admin","agent","supervisor","quality"].includes(r));
  const live = g.roles.some(r=>["tenant_admin","agent","supervisor"].includes(r));
  const caps = data.capabilities.filter(c=>c.roles.some(r=>g.roles.includes(r)));
  const title = remove ? "Delete role" : review ? "Confirm permissions" : u ? "Manage access" : p ? "Edit role" : "Create role";
  function toggle(r:Role){
    const roles = g.roles.includes(r) ? g.roles.filter(x=>x!==r) : [...g.roles,r];
    const controls = g.controls && roles.some(x=>["tenant_admin","agent","supervisor"].includes(x));
    const playback = g.playback && roles.some(x=>["tenant_admin","agent","supervisor","quality"].includes(x));
    setIndividual({roles,controls,playback,deletion:g.deletion && playback && roles.includes("tenant_admin")});
  }
  async function save(){
    setBusy(true);setError("");
    try {
      if(remove && p) await del(base+"/"+p.id+"?revision="+p.revision);
      else if(u) await api(base+"/users/"+u.id,{method:"PUT",body:role?
        {mode:"role",revision:u.revision,role_id:role.id,role_revision:role.revision} :
        {mode:"individual",revision:u.revision,...individual}});
      else if(p) await patch(base+"/"+p.id,{name,description,...individual,revision:p.revision,members});
      else await post(base,{name,description,...individual});
      toast.success(remove?"Role deleted":u?"User permissions updated":p?"Role updated":"Role created");
      await refresh();
    } catch(e){setError(errorText(e));setBusy(false)}
  }
  return <Dialog open wide onOpenChange={v=>{if(!v&&!busy)close()}} title={title}
    description={u?personName(u):p?p.name:"Choose permission groups and recording privileges."}
    footer={<><Button variant="secondary" disabled={busy} onClick={()=>{if(review&&!remove){setReview(false);setError("")}else close()}}>{review&&!remove?"Back":"Cancel"}</Button>
      {review?<Button variant={remove?"danger":"primary"} loading={busy} onClick={save}>{remove?"Delete role":u?"Save access":p?"Update role":"Create role"}</Button>:
        <Button disabled={(!u&&!name.trim())||!g.roles.length||(own&&!admin)} onClick={()=>setReview(true)}>Review changes</Button>}</>}>
    <div className="space-y-4 text-sm">
      {remove?<p>Delete <strong>{p?.name}</strong> permanently? No users are assigned.</p>:<>
      {review?<div className="space-y-3">
        {(u||p) && <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-fg">Current access</p><p>{groups((u??p)!)}</p><p>{recording((u??p)!)}</p></div>}
        <div className="rounded-xl border border-primary/30 bg-primary/5 p-4"><h3 className="font-semibold">{u?role?.name??"Individual access":name}</h3>
          <p className="mt-2">{groups(g)}</p><p>{recording(g)}</p></div>
        {u && <p>This replaces the current permissions for {personName(u)}.{role && " Future role changes will apply automatically."}</p>}
        {!u && <p>{members.length ? "This change applies to "+members.length+" assigned users, including any disabled accounts." : "No users are assigned yet."}</p>}
        {admin && <p className="rounded-lg bg-warning/10 p-3">Admin access includes user management and company security settings.</p>}
        {g.deletion && <p className="font-medium text-danger">These permissions allow permanent deletion of recordings.</p>}
      </div>:<>
        {u?<label className="block font-medium">Assignment<select className={selectStyle+" mt-2 block w-full"} value={assigned} onChange={e=>setAssigned(e.target.value)}>
          <option value="">Individual access</option>{data.profiles.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
        </select></label>:<div className="grid gap-3 sm:grid-cols-2">
          <label className="font-medium">Role name<Input className="mt-2" placeholder="e.g. Quality team" value={name} onChange={e=>setName(e.target.value)} maxLength={64}/></label>
          <label className="font-medium">Description (optional)<Input className="mt-2" value={description} onChange={e=>setDescription(e.target.value)} maxLength={240}/></label>
        </div>}
        {role && <p className="text-muted-fg">This shared role controls the settings below. Select individual access to manage them separately.</p>}
        <fieldset disabled={!!role}><legend className="mb-2 font-semibold">Permission groups</legend>
          <div className="grid gap-2 sm:grid-cols-2">{COMPANY_ROLES.map(r=>{
            const on=g.roles.includes(r);
            return <label key={r} className={cn("flex items-start gap-2 rounded-lg border p-3",on?"border-primary/40 bg-primary/5":"border-border")}>
              <input type="checkbox" className="mt-1 accent-primary" checked={on} disabled={own&&r==="tenant_admin"} onChange={()=>toggle(r)}/>
              <span><strong className="font-medium">{ROLE_LABEL[r]}</strong><span className="mt-0.5 block text-xs text-muted-fg">{hints[r]}</span></span>
            </label>})}</div>
        </fieldset>
        <fieldset disabled={!!role}><legend className="mb-1 font-semibold">Recording permissions</legend>
          {([["playback","Playback, transcripts and summaries","Only calls within the user’s scope",!playable],
            ["controls","Control live recordings","Subject to queue and recording policy",!live],
            ["deletion","Delete recordings","Requires Admin and playback",!admin||!g.playback]] as const).map(([key,label,hint,locked])=>
              <label className="flex items-start gap-3 border-b border-border py-2 last:border-0" key={key}>
                <input type="checkbox" className="mt-1 accent-primary" disabled={locked} checked={g[key]} onChange={()=>setIndividual({...individual,[key]:!g[key],...(key==="playback"&&g.playback?{deletion:false}:{})})}/>
                <span className={locked?"text-muted-fg":""}>{label}<small className="block text-xs text-muted-fg">{hint}</small></span>
              </label>)}
        </fieldset>
        {own&&!admin && <p className="text-danger">You must keep admin access for your own account.</p>}
      </>}
      {!!caps.length && <details className="rounded-lg bg-muted/60 p-3"><summary className="cursor-pointer font-medium">Included capabilities ({caps.length})</summary>
        <ul className="mt-2 space-y-1">{caps.map(c=><li key={c.key} className="flex gap-2 text-xs"><Check size={14} className="text-primary"/>{c.label}</li>)}</ul></details>}
      </>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  </Dialog>;
}
