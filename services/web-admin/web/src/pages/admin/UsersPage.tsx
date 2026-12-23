import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { Check, Download, KeyRound, LockOpen, LogOut, MoreHorizontal, Pencil, Plus, QrCode, RotateCcw, Search, ShieldCheck, Smartphone, Trash2, Upload, UserX, Users } from "lucide-react";
import { api, ApiError, del, errorText, patch, post } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { MIN_PASSWORD, ROLE_LABEL, type Extension, type Page, type Role, type WebUser } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, PasswordInput } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Avatar, CopyField, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { BulkUsersDialog } from "@/components/BulkUsersDialog";
import { SetupSheetsDialog } from "@/components/MobileSetup";
import { SetPasswordDialog } from "@/components/SetPasswordDialog";
import { relative } from "@/lib/format";

const ROLE_INFO: Array<{ role: Role; text: string }> = [
  { role: "agent", text: "Takes calls in the agent desktop" },
  { role: "supervisor", text: "Live wallboard, call transcripts and reports" },
  { role: "tenant_admin", text: "Manages extensions, users and settings" },
  { role: "developer", text: "API keys, webhooks and flow drafts" },
  { role: "quality", text: "Scores calls, scorecards, coaching and recordings; nothing live" },
  { role: "integration_admin", text: "Integrations, API keys and webhooks only" },
  { role: "auditor", text: "Reads the audit log, sign-in settings and who can do what; changes nothing" },
];
const ROLE_TONE: Record<Role, "primary" | "info" | "warning" | "neutral" | "success"> = {
  platform_admin: "warning", tenant_admin: "primary", supervisor: "info", agent: "success", developer: "neutral",
  quality: "info", integration_admin: "neutral", auditor: "neutral",
};

export function UsersPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const open = (u: WebUser) => navigate(tenantPath(tid, `users/${u.id}`));
  const [q, setQ] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | Role>("all");
  const [creating, setCreating] = useState(params.get("new") === "1");
  const [deleting, setDeleting] = useState<WebUser | null>(null);
  const [importing, setImporting] = useState(false);
  const [sheets, setSheets] = useState(false);
  const [secret, setSecret] = useState<{ email: string; extension?: string | null; password: string; title: string } | null>(null);
  const [settingPw, setSettingPw] = useState<WebUser | null>(null);

  useEffect(() => {
    if (params.get("new")) setParams({}, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const users = useQuery({ queryKey: ["users", tid], queryFn: () => api<Page<WebUser>>(`/tenants/${tid}/users`) });
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["users", tid] });
    qc.invalidateQueries({ queryKey: ["extensions", tid] });
  };

  const items = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (users.data?.items ?? []).filter(
      (u) => (roleFilter === "all" || u.roles.includes(roleFilter)) && (!s || u.display_name.toLowerCase().includes(s) || u.email.includes(s) || (u.extension ?? "").includes(s)),
    );
  }, [users.data, q, roleFilter]);

  // Two-step sign-in (P6-05): remove it for someone who lost their phone; recorded in the audit log.
  async function resetMfa(u: WebUser) {
    try {
      await post(`/tenants/${tid}/users/${u.id}/mfa/reset`);
      toast.success(`Two-step sign-in reset for ${u.display_name}`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  // Password and session rules (P6-05, migration 113): lift a lock left by wrong passwords; end every session.
  async function unlock(u: WebUser) {
    try {
      await post(`/tenants/${tid}/users/${u.id}/unlock`);
      toast.success(`${u.display_name} can sign in again`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  async function signOut(u: WebUser) {
    try {
      await post(`/tenants/${tid}/users/${u.id}/sign-out`);
      toast.success(`${u.display_name} is signed out on every browser and app`);
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  async function toggleDisabled(u: WebUser) {
    try {
      await patch(`/tenants/${tid}/users/${u.id}`, { disabled: !u.disabled });
      toast.success(u.disabled ? `${u.display_name} can sign in again` : `${u.display_name} can no longer sign in`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Users"
        description="People who sign in to ZenConnect, their roles, and the extension they answer calls on."
        actions={canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "users/roles"))}><ShieldCheck className="h-4 w-4" />Roles &amp; permissions</Button>
            <Button variant="secondary" onClick={() => window.location.assign(`/api/v1/tenants/${tid}/users/export.csv`)}><Download className="h-4 w-4" />Export</Button>
            <Button variant="secondary" onClick={() => setImporting(true)}><Upload className="h-4 w-4" />Import</Button>
            <Button variant="secondary" onClick={() => setSheets(true)}><Smartphone className="h-4 w-4" />Phone app sheets</Button>
            <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />Add user</Button>
          </div>
        )}
      />
      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, e-mail or extension" className="pl-9" aria-label="Search users" />
          </div>
          <div className="flex gap-1 rounded-lg bg-muted p-0.5" role="tablist" aria-label="Filter by role">
            {(["all", "agent", "supervisor", "tenant_admin"] as const).map((r) => (
              <button
                key={r}
                role="tab"
                aria-selected={roleFilter === r}
                onClick={() => setRoleFilter(r)}
                className={cn("rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors", roleFilter === r ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}
              >
                {r === "all" ? "All" : ROLE_LABEL[r] + "s"}
              </button>
            ))}
          </div>
          <span className="ml-auto text-[12.5px] text-muted-fg">{users.data ? `${items.length} of ${users.data.items.length}` : ""}</span>
        </div>
        {users.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-11" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Users />}
            title={q || roleFilter !== "all" ? "No users match" : "No users yet"}
            description={q || roleFilter !== "all" ? "Try another search or role." : "Add agents and supervisors so they can sign in."}
            action={!q && roleFilter === "all" && canEdit && <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />Add user</Button>}
          />
        ) : (
          <Table>
            <thead><tr><Th>Name</Th><Th>Roles</Th><Th>Extension</Th><Th>Status</Th><Th>Last sign-in</Th>{canEdit && <Th className="w-12" />}</tr></thead>
            <tbody>
              {items.map((u) => (
                <tr key={u.id} onClick={() => open(u)} className={cn("cursor-pointer hover:bg-subtle/60", u.disabled && "opacity-60")}>
                  <Td>
                    <div className="flex items-center gap-3">
                      <Avatar name={u.display_name} size={32} />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{u.display_name}{u.id === me?.user.id && <span className="ml-1.5 text-[12px] font-normal text-muted-fg">(you)</span>}{u.mfa_enabled && <ShieldCheck className="ml-1.5 inline h-3.5 w-3.5 text-success" aria-label="Two-step sign-in on" />}</div>
                        <div className="truncate text-[12.5px] text-muted-fg">{u.email}</div>
                      </div>
                    </div>
                  </Td>
                  <Td><div className="flex flex-wrap gap-1">{u.access_role_name && <Badge tone="primary">{u.access_role_name}</Badge>}{u.roles.map((r) => <Badge key={r} tone={ROLE_TONE[r]} className={ROLE_TONE[r] === "success" ? "dark:text-emerald-300" : undefined}>{ROLE_LABEL[r]}</Badge>)}</div></Td>
                  <Td>{u.extension ? <span className="font-mono font-medium">{u.extension}</span> : <span className="text-muted-fg">None</span>}</Td>
                  <Td>
                    {u.disabled ? <Badge tone="neutral">Disabled</Badge> : u.locked_until ? <Badge tone="warning">Locked</Badge> : <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-success"><span className="h-1.5 w-1.5 rounded-full bg-success" />Active</span>}
                  </Td>
                  <Td className="text-muted-fg">{relative(u.last_login_at)}</Td>
                  {canEdit && (
                    <Td onClick={(e) => e.stopPropagation()}>
                      <Menu>
                        <MenuTrigger asChild><Button variant="ghost" size="iconSm" aria-label={`Actions for ${u.display_name}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                        <MenuContent>
                          <MenuItem icon={<Pencil />} onSelect={() => open(u)}>Edit</MenuItem>
                          <MenuItem icon={<KeyRound />} onSelect={() => setSettingPw(u)}>Set password</MenuItem>
                          {!u.disabled && <MenuItem icon={<QrCode />} onSelect={() => navigate(`${tenantPath(tid, `users/${u.id}`)}?tab=mobile`)}>Set up phone app</MenuItem>}
                          {u.mfa_enabled && u.id !== me?.user.id && <MenuItem icon={<RotateCcw />} onSelect={() => resetMfa(u)}>Reset two-step sign-in</MenuItem>}
                          {u.locked_until && <MenuItem icon={<LockOpen />} onSelect={() => unlock(u)}>Unlock</MenuItem>}
                          {u.id !== me?.user.id && !u.disabled && <MenuItem icon={<LogOut />} onSelect={() => signOut(u)}>Sign out everywhere</MenuItem>}
                          {u.id !== me?.user.id && <MenuItem icon={u.disabled ? <Check /> : <UserX />} onSelect={() => toggleDisabled(u)}>{u.disabled ? "Enable sign-in" : "Disable sign-in"}</MenuItem>}
                          {u.id !== me?.user.id && (
                            <>
                              <MenuSeparator />
                              <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(u)}>Delete</MenuItem>
                            </>
                          )}
                        </MenuContent>
                      </Menu>
                    </Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <UserDialog
        open={creating}
        user={null}
        tid={tid}
        selfId={me?.user.id}
        extensions={exts.data?.items ?? []}
        onClose={() => setCreating(false)}
        onSaved={(u) => {
          refresh();
          if (u.initial_password) setSecret({ email: u.email, extension: u.extension, password: u.initial_password, title: `${u.display_name} can now sign in` });
          else toast.success(`${u.display_name} added. They sign in with their e-mail${u.extension ? ` or extension ${u.extension}` : ""} and the password you typed.`);
        }}
      />

      <Dialog
        open={!!deleting}
        onOpenChange={(v) => !v && setDeleting(null)}
        title={`Delete ${deleting?.display_name}?`}
        description="They will be signed out and cannot sign in again. Their extension stays. Disabling is reversible; deleting is not."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await del(`/tenants/${tid}/users/${deleting!.id}`);
                  toast.success(`${deleting!.display_name} deleted`);
                  refresh();
                } catch (e) {
                  toast.error(errorText(e));
                }
                setDeleting(null);
              }}
            >
              Delete user
            </Button>
          </>
        }
      />

      <SetPasswordDialog user={settingPw} tid={tid} onClose={() => setSettingPw(null)} />

      <BulkUsersDialog tid={tid} open={importing} onClose={() => setImporting(false)} onApplied={refresh} />
      <SetupSheetsDialog tid={tid} open={sheets} onClose={() => setSheets(false)} people={users.data?.items ?? []} company={me?.tenants.find((t) => t.id === tid)?.name ?? ""} />

      <Dialog
        open={!!secret}
        onOpenChange={(v) => !v && setSecret(null)}
        title={secret?.title ?? ""}
        description="Share these details securely. The password is shown only once; they can change it under Account after signing in."
        footer={<Button onClick={() => setSecret(null)}>Done</Button>}
      >
        {secret && (
          <div className="space-y-3">
            <CopyField label="Sign-in e-mail" value={secret.email} mono={false} />
            {secret.extension && <CopyField label="Or sign in with extension" value={secret.extension} />}
            <CopyField label="Temporary password" value={secret.password} secret />
          </div>
        )}
      </Dialog>
    </div>
  );
}

function UserDialog({ open, user, tid, selfId, extensions, onClose, onSaved }: {
  open: boolean;
  user: WebUser | null;
  tid: string;
  selfId?: string;
  extensions: Extension[];
  onClose: () => void;
  onSaved: (u: WebUser) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roles, setRoles] = useState<Role[]>(["agent"]);
  const [ext, setExt] = useState("none");
  const [disabled, setDisabled] = useState(false);
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    setName(user?.display_name ?? "");
    setEmail(user?.email ?? "");
    setRoles(user?.roles ?? ["agent"]);
    setExt(user?.sip_subscriber_id ?? "none");
    setDisabled(user?.disabled ?? false);
    setPassword("");
  }, [open, user]);

  const extOptions = [
    { value: "none", label: "No extension" },
    ...extensions
      .filter((e) => !e.user_id || e.user_id === user?.id)
      .map((e) => ({ value: e.id, label: `${e.extension} · ${e.display_name ?? ""}` })),
  ];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const sip = ext === "none" ? null : ext;
    try {
      const r = user
        ? await patch<WebUser>(`/tenants/${tid}/users/${user.id}`, { display_name: name, roles, sip_subscriber_id: sip, disabled })
        : await post<WebUser>(`/tenants/${tid}/users`, { display_name: name, email, roles, sip_subscriber_id: sip, ...(password ? { password } : {}) });
      onSaved(r);
      onClose();
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (r: Role) => setRoles((cur) => (cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]));

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title={user ? `Edit ${user.display_name}` : "Add user"}
      description={user ? undefined : "Type a password for them, or leave it empty and a temporary one is generated and shown once."}
      wide
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="user-form" loading={busy} disabled={!name || (!user && !email) || roles.length === 0 || (!user && password.length > 0 && password.length < MIN_PASSWORD)}>{user ? "Save changes" : "Add user"}</Button>
        </>
      }
    >
      <form id="user-form" onSubmit={submit} className="space-y-5">
        {err && !err.errors.length && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{err.code === "web_users_email_exists" ? "Someone already uses this e-mail address." : err.code === "web_users_subscriber_exists" ? "That extension is already linked to another user." : (err.detail ?? err.title)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Full name" htmlFor="u-name" error={err?.fieldError("display_name")}>
            <Input id="u-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-invalid={!!err?.fieldError("display_name")} />
          </Field>
          <Field label="Work e-mail" htmlFor="u-email" error={err?.fieldError("email")} hint={user ? "Cannot be changed" : "Used to sign in"}>
            <Input id="u-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={!!user} aria-invalid={!!err?.fieldError("email")} />
          </Field>
        </div>
        <div>
          <div className="mb-2 text-[13px] font-medium">Roles</div>
          <div className="grid gap-2 sm:grid-cols-2">
            {ROLE_INFO.map(({ role, text }) => {
              const on = roles.includes(role);
              const locked = user?.id === selfId && role === "tenant_admin";
              return (
                <button
                  type="button"
                  key={role}
                  disabled={locked}
                  onClick={() => toggle(role)}
                  aria-pressed={on}
                  className={cn("flex items-start gap-3 rounded-xl border p-3 text-left transition-colors disabled:cursor-not-allowed", on ? "border-primary bg-primary/[0.06] ring-1 ring-primary/30" : "border-border hover:bg-subtle")}
                >
                  <span className={cn("mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border", on ? "border-primary bg-primary text-primary-fg" : "border-input")}>{on && <Check className="h-3 w-3" />}</span>
                  <span>
                    <span className="block text-[13px] font-medium">{ROLE_LABEL[role]}</span>
                    <span className="block text-[12px] text-muted-fg">{locked ? "You cannot remove your own admin role" : text}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {err?.fieldError("roles") && <p className="mt-1.5 text-[12.5px] text-danger">{err.fieldError("roles")}</p>}
        </div>
        <Field label="Extension" htmlFor="u-ext" hint="Agents take calls on this extension in the agent desktop. They can also sign in with it.">
          <Select id="u-ext" value={ext} onValueChange={setExt} options={extOptions} />
        </Field>
        {!user && (
          <Field
            label="Password (optional)"
            htmlFor="u-pw"
            error={err?.fieldError("password")}
            hint={`Leave empty to generate one. At least ${MIN_PASSWORD} characters, or what your company's sign-in rules ask. They sign in with their e-mail or extension and this password.`}
          >
            <PasswordInput id="u-pw" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="font-mono" aria-invalid={!!err?.fieldError("password")} />
          </Field>
        )}
        {user && user.id !== selfId && (
          <label htmlFor="u-dis" className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border p-3.5">
            <span>
              <span className="block text-[13.5px] font-medium">Disable sign-in</span>
              <span className="block text-[12.5px] text-muted-fg">Signs them out everywhere. You can enable it again later.</span>
            </span>
            <Switch id="u-dis" checked={disabled} onCheckedChange={setDisabled} />
          </label>
        )}
      </form>
    </Dialog>
  );
}
