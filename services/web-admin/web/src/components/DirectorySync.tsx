// Directory sync over SCIM 2.0 (build plan P6-05, migration 117, ADR 0035 s13). Server: routes/directory.ts and
// public/scim.ts. Microsoft Entra ID or Okta create, change and disable people; their groups can set roles.
import { displayZone } from "@/lib/zone";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, X } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CopyField, Skeleton } from "@/components/ui/misc";
import { COMPANY_ROLES, ROLE_LABEL, type Role } from "@/lib/types";

type Rule = { group: string; roles: Role[] };
export interface DirectorySync {
  manage_roles: boolean;
  role_map: Rule[];
  default_roles: Role[];
  updated_at: string | null;
  people: number;
  people_disabled: number;
  groups: { display_name: string; external_id: string | null; members: number }[];
  last_change_at: string | null;
  scim_path: string;
  scope: string;
  keys_with_scope: number;
}

const toggle = (list: Role[], r: Role) => (list.includes(r) ? list.filter((x) => x !== r) : [...list, r]);

export function DirectorySyncCard({ tid, readOnly = false }: { tid: string; readOnly?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["directory-sync", tid], queryFn: () => api<DirectorySync>(`/tenants/${tid}/directory-sync`) });
  const [manage, setManage] = useState(false);
  const [map, setMap] = useState<Rule[]>([]);
  const [defaults, setDefaults] = useState<Role[]>(["agent"]);
  const [busy, setBusy] = useState(false);
  const reset = (d: DirectorySync) => {
    setManage(d.manage_roles);
    setMap(d.role_map.length ? d.role_map : [{ group: "", roles: ["agent"] }]);
    setDefaults(d.default_roles);
  };
  useEffect(() => { if (q.data) reset(q.data); }, [q.data]);
  const d = q.data;
  const url = `${window.location.origin}${d?.scim_path ?? "/api/public/scim/v2"}`;

  async function save() {
    setBusy(true);
    try {
      const r = await api<DirectorySync>(`/tenants/${tid}/directory-sync`, {
        method: "PUT",
        body: { manage_roles: manage, role_map: map.filter((m) => m.group.trim() && m.roles.length).map((m) => ({ group: m.group.trim(), roles: m.roles })), default_roles: defaults },
      });
      qc.setQueryData(["directory-sync", tid], r);
      await qc.invalidateQueries({ queryKey: ["access-report", tid] });
      toast.success(manage ? "Saved. People the directory manages now have the roles of their groups." : "Saved.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-5" data-testid="directory-sync">
      <CardHeader title="Directory sync" description="Let Microsoft Entra ID, Okta or another SCIM 2.0 directory add, change and disable people here." />
      <CardBody>
        {!d ? <Skeleton className="h-32" /> : (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <fieldset disabled={readOnly} className="min-w-0 space-y-5">
              <div className="space-y-2 text-[13px]">
                <p>
                  In the directory's provisioning settings, use this address as the tenant URL, and an API key with the
                  scope <span className="font-mono">{d.scope}</span> as the secret token (Developers &gt; API keys).
                </p>
                <CopyField value={url} label="Tenant URL" />
                <p className={d.keys_with_scope ? "text-muted-fg" : "text-danger"}>
                  {d.keys_with_scope ? `${d.keys_with_scope} active API key${d.keys_with_scope === 1 ? "" : "s"} can sync.` : "No API key can sync yet."}
                  {" "}The directory manages {d.people} {d.people === 1 ? "person" : "people"}{d.people_disabled ? ` (${d.people_disabled} disabled)` : ""} and {d.groups.length} group{d.groups.length === 1 ? "" : "s"}
                  {d.last_change_at ? `; last change ${new Date(d.last_change_at).toLocaleString(undefined, { timeZone: displayZone() })}` : ""}.
                </p>
              </div>

              <label className="flex items-start gap-2 text-[13.5px]">
                <input type="checkbox" checked={manage} onChange={(e) => setManage(e.target.checked)} className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" />
                <span>
                  <span className="font-medium">Groups set roles</span>
                  <span className="block text-[12.5px] text-muted-fg">
                    People the directory manages get the roles of their groups, now and at every change; roles set here are replaced.
                    The company's last administrator always keeps that role.
                  </span>
                </span>
              </label>

              {manage && (
                <>
                  <fieldset className="space-y-2">
                    <legend className="text-[13px] font-medium">Groups and roles</legend>
                    <p className="text-[12.5px] text-muted-fg">The group's name as the directory sends it, or its ID (Entra ID object ID).</p>
                    {map.map((m, i) => (
                      <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2">
                        <Input aria-label={`Directory group ${i + 1}`} value={m.group} onChange={(e) => setMap(map.map((x, j) => (j === i ? { ...x, group: e.target.value } : x)))} placeholder="Group name or ID" className="min-w-0 flex-1 basis-48" />
                        {COMPANY_ROLES.map((r) => (
                          <label key={r} className="flex items-center gap-1.5 text-[12.5px]">
                            <input type="checkbox" checked={m.roles.includes(r)} onChange={() => setMap(map.map((x, j) => (j === i ? { ...x, roles: toggle(x.roles, r) } : x)))} className="h-4 w-4 accent-[hsl(var(--primary))]" />{ROLE_LABEL[r]}
                          </label>
                        ))}
                        <Button type="button" variant="ghost" size="iconSm" aria-label={`Remove directory group ${i + 1}`} onClick={() => setMap(map.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                      </div>
                    ))}
                    <Button type="button" variant="secondary" size="sm" onClick={() => setMap([...map, { group: "", roles: ["agent"] }])}><Plus className="h-4 w-4" />Add a group</Button>
                  </fieldset>
                  <fieldset>
                    <legend className="text-[13px] font-medium">Roles for people in none of these groups</legend>
                    <div className="mt-2 flex flex-wrap gap-3">
                      {COMPANY_ROLES.map((r) => (
                        <label key={r} className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" checked={defaults.includes(r)} onChange={() => setDefaults(toggle(defaults, r))} className="h-4 w-4 accent-[hsl(var(--primary))]" />{ROLE_LABEL[r]}</label>
                      ))}
                    </div>
                  </fieldset>
                </>
              )}

              {!readOnly && (
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="submit" loading={busy} disabled={defaults.length === 0}>Save</Button>
                  <Button type="button" variant="ghost" onClick={() => reset(d)}>Undo</Button>
                </div>
              )}

              {d.groups.length > 0 && (
                <div className="border-t border-border pt-4">
                  <div className="text-[13.5px] font-semibold">Groups from the directory</div>
                  <ul className="mt-2 divide-y divide-border">
                    {d.groups.map((g) => (
                      <li key={g.display_name} className="py-2">
                        <div className="font-medium break-words">{g.display_name}</div>
                        <div className="break-words text-[12.5px] text-muted-fg">{g.members} member{g.members === 1 ? "" : "s"}{g.external_id ? ` · ID ${g.external_id}` : ""}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </fieldset>
          </form>
        )}
      </CardBody>
    </Card>
  );
}
