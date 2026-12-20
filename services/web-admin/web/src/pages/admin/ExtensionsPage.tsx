import { recordingLabel, useRecordingPolicy } from "@/lib/recording-policy";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { KeyRound, MoreHorizontal, Pencil, Phone, Plus, Search, Trash2 } from "lucide-react";
import { api, ApiError, del, errorText, patch, post } from "@/lib/api";
import { tenantPath, rolesIn, useMe, useTenantId } from "@/lib/session";
import { MIN_PASSWORD, type Extension, type Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, PasswordInput } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Avatar, CopyField, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";

type Creds = { title: string; extension: string; domain: string; sip_password?: string; signin_password?: string; kind: "sip" | "signin" };

export function ExtensionsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const policy = useRecordingPolicy(tid);
  const canEdit = rolesIn(me).has("tenant_admin");
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(params.get("new") === "1");
  const [editing, setEditing] = useState<Extension | null>(null);
  const [deleting, setDeleting] = useState<Extension | null>(null);
  const [creds, setCreds] = useState<Creds | null>(null);
  const [resetting, setResetting] = useState<Extension | null>(null);

  useEffect(() => {
    if (params.get("new")) setParams({}, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const { data, isLoading } = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const items = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (data?.items ?? []).filter((e) => !s || e.extension.includes(s) || (e.display_name ?? "").toLowerCase().includes(s) || (e.user_name ?? "").toLowerCase().includes(s));
  }, [data, q]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["extensions", tid] });

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Extensions"
        description="Phone numbers inside your organisation. Each extension can register a desk phone, softphone or the web phone."
        actions={canEdit && <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New extension</Button>}
      />
      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by number or name" className="pl-9" aria-label="Search extensions" />
          </div>
          <Link className="text-sm text-primary hover:underline" to={tenantPath(tid, "recording")}>Recording policy</Link>
          <span className="ml-auto text-[12.5px] text-muted-fg">{data ? `${items.length} of ${data.items.length}` : ""}</span>
        </div>
        <p className="border-b border-border px-5 py-3 text-xs text-muted-fg">Recording shows what each extension selects. A queue or another participant can also select a call. Caller opt-out and storage limits still apply.</p>
        {isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Phone />}
            title={q ? "No extensions match your search" : "No extensions yet"}
            description={q ? "Try another number or name." : "Create the first extension, then register a phone with the SIP password shown once."}
            action={!q && canEdit && <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New extension</Button>}
          />
        ) : (
          <Table>
            <thead>
              <tr><Th>Extension</Th><Th>Name</Th><Th>Assigned to</Th><Th>Recording</Th><Th>Created</Th>{canEdit && <Th className="w-12" />}</tr>
            </thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id} className="group hover:bg-subtle/60">
                  <Td>
                    <span className="inline-flex items-center gap-2 font-mono text-[13.5px] font-semibold">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><Phone className="h-3.5 w-3.5" /></span>
                      {e.extension}
                    </span>
                  </Td>
                  <Td className="font-medium">{e.display_name ?? <span className="text-muted-fg">No name</span>}</Td>
                  <Td>
                    {e.user_name ? (
                      <span className="inline-flex items-center gap-2"><Avatar name={e.user_name} size={22} /><span>{e.user_name}</span></span>
                    ) : (
                      <span className="text-muted-fg">Unassigned</span>
                    )}
                  </Td>
                  <Td><div className="flex flex-wrap gap-1">
                    <Badge data-testid="policy-recording">{policy.isLoading ? "Checking…" : recordingLabel(policy.isError ? undefined : policy.data, e.extension)}</Badge>
                    {e.record_calls && <Badge tone="warning">Legacy recording on</Badge>}
                  </div></Td>
                  <Td className="text-muted-fg">{relative(e.created_at)}</Td>
                  {canEdit && (
                    <Td>
                      <Menu>
                        <MenuTrigger asChild>
                          <Button variant="ghost" size="iconSm" aria-label={`Actions for ${e.extension}`}><MoreHorizontal className="h-4 w-4" /></Button>
                        </MenuTrigger>
                        <MenuContent>
                          <MenuItem icon={<Pencil />} onSelect={() => setEditing(e)}>Edit</MenuItem>
                          <MenuItem icon={<KeyRound />} onSelect={() => setResetting(e)}>Reset password</MenuItem>
                          <MenuSeparator />
                          <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(e)}>Delete</MenuItem>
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

      <ExtensionDialog
        open={creating || !!editing}
        ext={editing}
        tid={tid}
        existing={data?.items.map((e) => e.extension) ?? []}
        onClose={() => { setCreating(false); setEditing(null); }}
        onSaved={(r) => {
          refresh();
          if (r.sip_password || r.custom_password) setCreds({ kind: "sip", extension: r.extension, domain: r.domain, sip_password: r.sip_password, title: `Extension ${r.extension} is ready` });
          else toast.success(`Extension ${r.extension} saved`);
        }}
      />

      <Dialog
        open={!!deleting}
        onOpenChange={(v) => !v && setDeleting(null)}
        title={`Delete extension ${deleting?.extension}?`}
        description="Phones registered with it stop working, and any user linked to it is unlinked. Call history is kept."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await del(`/tenants/${tid}/extensions/${deleting!.id}`);
                  toast.success(`Extension ${deleting!.extension} deleted`);
                  refresh();
                } catch (e) {
                  toast.error(errorText(e));
                }
                setDeleting(null);
              }}
            >
              Delete extension
            </Button>
          </>
        }
      />

      <ResetPasswordDialog ext={resetting} tid={tid} onClose={() => setResetting(null)} onDone={setCreds} />

      <Dialog
        open={!!creds}
        onOpenChange={(v) => !v && setCreds(null)}
        title={creds?.title ?? ""}
        description={
          creds?.sip_password || creds?.signin_password
            ? "Copy the password now. It is shown only once and is not stored anywhere in readable form. Use the eye button to see it."
            : "The password you typed is saved. It is not stored anywhere in readable form, so keep a copy if you need one."
        }
        footer={<Button onClick={() => setCreds(null)}>{creds?.sip_password || creds?.signin_password ? "I have saved it" : "Done"}</Button>}
      >
        {creds?.kind === "sip" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <CopyField label="Username" value={creds.extension} />
            <CopyField label="Domain / realm" value={creds.domain} />
            {creds.sip_password && <div className="sm:col-span-2"><CopyField label="SIP password" value={creds.sip_password} secret /></div>}
            <p className="text-[12.5px] text-muted-fg sm:col-span-2">
              Point the phone's proxy at the appliance address on port 5060 (UDP or TCP) or 5061 (TLS). The domain is the tenant domain, not the IP address.
            </p>
          </div>
        )}
        {creds?.kind === "signin" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <CopyField label="Extension" value={creds.extension} />
            <CopyField label="Company" value={creds.domain} />
            {creds.signin_password && <div className="sm:col-span-2"><CopyField label="Sign-in password" value={creds.signin_password} secret /></div>}
            <p className="text-[12.5px] text-muted-fg sm:col-span-2">
              They sign in to the console and apps with their company and extension, or their e-mail, and this password. It is not the phone's SIP password.
            </p>
          </div>
        )}
      </Dialog>
    </div>
  );
}

function ExtensionDialog({ open, ext, tid, existing, onClose, onSaved }: {
  open: boolean;
  ext: Extension | null;
  tid: string;
  existing: string[];
  onClose: () => void;
  onSaved: (r: Extension) => void;
}) {
  const [number, setNumber] = useState("");
  const [name, setName] = useState("");
  const [record, setRecord] = useState(false);
  const [sipPw, setSipPw] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    if (ext) {
      setNumber(ext.extension);
      setName(ext.display_name ?? "");
      setRecord(ext.record_calls);
    } else {
      // Suggest the next free number after the highest existing 4-digit extension.
      const nums = existing.map(Number).filter((n) => n >= 1000 && n <= 9999);
      let n = nums.length ? Math.max(...nums) + 1 : 1001;
      while (existing.includes(String(n))) n++;
      setNumber(String(n));
      setName("");
      setRecord(false);
    }
    setSipPw("");
  }, [open, ext]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = ext
        ? await patch<Extension>(`/tenants/${tid}/extensions/${ext.id}`, { display_name: name, ...(record !== ext.record_calls ? { record_calls: record } : {}) })
        : await post<Extension>(`/tenants/${tid}/extensions`, { extension: number, display_name: name, record_calls: record, ...(sipPw ? { sip_password: sipPw } : {}) });
      onSaved(r);
      onClose();
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title={ext ? `Edit extension ${ext.extension}` : "New extension"}
      description={ext ? undefined : "Type a SIP password, or leave it empty and a random one is generated and shown once."}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="ext-form" loading={busy} disabled={!name || !number || (!ext && sipPw.length > 0 && sipPw.length < MIN_PASSWORD)}>{ext ? "Save changes" : "Create extension"}</Button>
        </>
      }
    >
      <form id="ext-form" onSubmit={submit} className="space-y-4">
        {err && !err.errors.length && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{err.code === "sip_subscribers_username_domain_exists" ? `Extension ${number} already exists.` : (err.detail ?? err.title)}</p>}
        <div className="grid gap-4 sm:grid-cols-[140px_1fr]">
          <Field label="Number" htmlFor="ext-num" error={err?.fieldError("extension")} hint={ext ? "Cannot be changed" : "3 to 6 digits"}>
            <Input id="ext-num" value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, "").slice(0, 6))} disabled={!!ext} className="font-mono" inputMode="numeric" aria-invalid={!!err?.fieldError("extension")} />
          </Field>
          <Field label="Display name" htmlFor="ext-name" error={err?.fieldError("display_name")} hint="Shown as caller ID inside the company">
            <Input id="ext-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Reception" autoFocus aria-invalid={!!err?.fieldError("display_name")} />
          </Field>
        </div>
        {!ext && (
          <Field label="SIP password (optional)" htmlFor="ext-pw" error={err?.fieldError("sip_password")} hint={`Leave empty to generate a strong one. At least ${MIN_PASSWORD} characters, no spaces.`}>
            <PasswordInput id="ext-pw" autoComplete="new-password" value={sipPw} onChange={(e) => setSipPw(e.target.value)} className="font-mono" aria-invalid={!!err?.fieldError("sip_password")} />
          </Field>
        )}
        <label htmlFor="ext-rec" className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border p-3.5">
          <span>
            <span className="block text-[13.5px] font-medium">Legacy dialplan recording</span>
            <span className="block text-[12.5px] text-muted-fg">This separate option bypasses central recording rules and storage checks. Leave off when using the company recording policy.</span>
          </span>
          <Switch id="ext-rec" checked={record} onCheckedChange={setRecord} />
        </label>
      </form>
    </Dialog>
  );
}

/**
 * Reset an extension's phone (SIP) password, or the sign-in password of the user linked to it.
 * The admin types a custom password (hidden until they press the eye) or lets one be generated.
 */
function ResetPasswordDialog({ ext, tid, onClose, onDone }: {
  ext: Extension | null;
  tid: string;
  onClose: () => void;
  onDone: (c: Creds) => void;
}) {
  const [which, setWhich] = useState<"sip" | "signin">("sip");
  const [mode, setMode] = useState<"custom" | "generate">("custom");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!ext) return;
    setWhich("sip");
    setMode("custom");
    setPw("");
    setErr(null);
  }, [ext]);

  if (!ext) return null;
  const field = which === "sip" ? "sip_password" : "password";
  const tooShort = mode === "custom" && pw.length < MIN_PASSWORD;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ext || tooShort) return;
    setBusy(true);
    setErr(null);
    const typed = mode === "custom" ? pw : undefined;
    try {
      if (which === "sip") {
        const r = await post<{ extension: string; domain: string; sip_password?: string }>(
          `/tenants/${tid}/extensions/${ext.id}/reset_password`,
          typed ? { sip_password: typed } : {},
        );
        onDone({ kind: "sip", extension: r.extension, domain: r.domain, sip_password: r.sip_password, title: `New SIP password for ${r.extension}` });
      } else {
        const r = await post<{ initial_password?: string }>(`/tenants/${tid}/users/${ext.user_id}/reset_password`, typed ? { password: typed } : {});
        onDone({ kind: "signin", extension: ext.extension, domain: ext.domain, signin_password: r.initial_password, title: `New sign-in password for ${ext.user_name ?? ext.extension}` });
      }
      toast.success(which === "sip" ? `SIP password for ${ext.extension} changed` : "Sign-in password changed");
      onClose();
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
      else toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const choice = (active: boolean) =>
    cn(
      "flex-1 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors",
      active ? "border-primary bg-primary/5 font-medium text-fg" : "border-border text-muted-fg hover:bg-muted",
    );

  return (
    <Dialog
      open={!!ext}
      onOpenChange={(v) => !v && onClose()}
      title={`Reset password for ${ext.extension}`}
      description={ext.display_name ?? undefined}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="reset-form" loading={busy} disabled={tooShort}>Reset password</Button>
        </>
      }
    >
      <form id="reset-form" onSubmit={submit} className="space-y-4">
        {ext.user_id && (
          <div className="space-y-1.5">
            <div className="text-[13px] font-medium">Which password</div>
            <div className="flex gap-2" role="radiogroup" aria-label="Which password">
              <button type="button" role="radio" aria-checked={which === "sip"} className={choice(which === "sip")} onClick={() => { setWhich("sip"); setErr(null); }}>
                Phone (SIP)
                <span className="block text-[12px] font-normal text-muted-fg">Desk phone, softphone, web phone</span>
              </button>
              <button type="button" role="radio" aria-checked={which === "signin"} className={choice(which === "signin")} onClick={() => { setWhich("signin"); setErr(null); }}>
                Sign-in
                <span className="block text-[12px] font-normal text-muted-fg">{ext.user_name ?? "Linked user"}: console and apps</span>
              </button>
            </div>
          </div>
        )}
        <div className="space-y-1.5">
          <div className="text-[13px] font-medium">New password</div>
          <div className="flex gap-2" role="radiogroup" aria-label="New password">
            <button type="button" role="radio" aria-checked={mode === "custom"} className={choice(mode === "custom")} onClick={() => setMode("custom")}>Type my own</button>
            <button type="button" role="radio" aria-checked={mode === "generate"} className={choice(mode === "generate")} onClick={() => setMode("generate")}>Generate a strong one</button>
          </div>
        </div>
        {mode === "custom" ? (
          <Field
            label={which === "sip" ? "SIP password" : "Sign-in password"}
            htmlFor="reset-pw"
            error={err?.fieldError(field)}
            hint={which === "sip" ? `At least ${MIN_PASSWORD} characters, no spaces.` : `At least ${MIN_PASSWORD} characters.`}
          >
            <PasswordInput id="reset-pw" autoComplete="new-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} className="font-mono" aria-invalid={!!err?.fieldError(field)} />
          </Field>
        ) : (
          <p className="text-[12.5px] text-muted-fg">A random password is made and shown once, hidden until you press the eye button.</p>
        )}
        {which === "sip" && <p className="text-[12.5px] text-muted-fg">Phones using the old password stop registering until you enter the new one on them.</p>}
        {err && !err.errors.length && <p className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
      </form>
    </Dialog>
  );
}
