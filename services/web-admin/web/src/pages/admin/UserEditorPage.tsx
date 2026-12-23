import {MailUser} from "./EmailPage";
import { recordingLabel, useRecordingPolicy } from "@/lib/recording-policy";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { ArrowLeft, Copy, KeyRound, PhoneForwarded, QrCode, Save } from "lucide-react";
import { api, ApiError, errorText, patch } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { COMPANY_ROLES, ROLE_LABEL, type Extension, type Page, type Role, type WebUser } from "@/lib/types";
import { svc, useServiceAvailable } from "@/lib/svc";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { Tabs } from "@/components/admin";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Avatar, CopyField, EmptyState, Skeleton } from "@/components/ui/misc";
import { VoicemailGreetings } from "@/components/VoicemailGreetings";
import { CallCenterTab } from "@/components/CallCenterTab";
import { CopySettingsDialog } from "@/components/CopySettingsDialog";
import { UserPhoneQr } from "@/components/UserPhoneQr";
import { MobileAppTab } from "@/components/MobileSetup";
import { SetPasswordDialog } from "@/components/SetPasswordDialog";
import { OfficeHoursCard, TestRulesCard, type HoursSettings } from "@/components/CallRulesExtras";

// ------------------------------------------------------------------ types (server: routes/extension-settings.ts)

export const STATUSES = ["available", "away", "dnd", "out_of_office", "lunch", "business_trip"] as const;
export type Status = (typeof STATUSES)[number];
/** 063: without a rule of their own, lunch follows available and business trip follows out of office. */
export const STATUS_BASE = { lunch: "available", business_trip: "out_of_office" } as const;
type ExtraStatus = keyof typeof STATUS_BASE;
const isExtra = (x: Status): x is ExtraStatus => x in STATUS_BASE;
const CASES = ["no_answer", "busy", "offline"] as const;
type Case = (typeof CASES)[number];
export type DestType = "voicemail" | "extension" | "mobile" | "external" | "queue" | "ivr" | "busy";
export interface Dest { type: DestType; value?: string; internal?: Dest | null }
export interface StatusRule { ring: boolean; no_answer: Dest; busy: Dest; offline: Dest; log_out_queues: boolean; ring_groups: boolean }
export interface ExtSettings extends HoursSettings {
  extension_id: string; extension: string; user_id: string | null; has_mobile: boolean;
  ring_seconds: number; call_waiting: boolean; manual_status: "auto" | Status; status_until: string | null;
  forwarding: Record<Status, StatusRule>;
  /** Lunch / business trip with a rule of their own (false: same as available / out of office). */
  forwarding_own?: Partial<Record<ExtraStatus, boolean>>;
  voicemail_enabled: boolean; voicemail_email: "off" | "notify" | "attach" | "attach_delete"; voicemail_play_caller_id: boolean;
  apps_allowed: boolean; external_calls: boolean; missed_call_email: boolean; hidden: boolean;
  version: number; updated_at: string | null; has_vm_pin: boolean; greetings_version: number;
  /** Write-only: sent when the admin types a new PIN; null removes it. */
  vm_pin?: string | null;
}

export const STATUS_LABEL: Record<"auto" | Status, string> = {
  auto: "Automatic (follows team chat status)", available: "Available", away: "Away", dnd: "Do not disturb", out_of_office: "Out of office",
  lunch: "Lunch", business_trip: "Business trip",
};
const CASE_LABEL: Record<Case, { title: string; hint: string }> = {
  no_answer: { title: "No answer", hint: "Nobody picks up before the ring time ends" },
  busy: { title: "Busy", hint: "Already on a call (and call waiting is off) or the call is declined" },
  offline: { title: "Not signed in", hint: "No phone or app is signed in with this extension" },
};
export const DEST_LABEL: Record<DestType, string> = {
  voicemail: "Voicemail", extension: "Another extension", mobile: "User's mobile", external: "Outside number", queue: "Queue", ivr: "IVR / auto attendant", busy: "End call (busy tone)",
};
const NEEDS_VALUE: Partial<Record<DestType, string>> = { extension: "Extension number", external: "+966501234567", queue: "Queue number", ivr: "IVR" };

const LANGUAGES = [
  { value: "", label: "Company default" }, { value: "en", label: "English" }, { value: "ar", label: "Arabic" }, { value: "ur", label: "Urdu" },
  { value: "hi", label: "Hindi" }, { value: "fr", label: "French" }, { value: "de", label: "German" }, { value: "es", label: "Spanish" }, { value: "tr", label: "Turkish" },
];
const TENANT_ROLES: Role[] = COMPANY_ROLES;

type Tab = "general" | "calls" | "voicemail" | "callcenter" | "phones" | "mobile" | "options";

/** One page for everything about a person and their extension (replaces the small edit dialog). */
export function UserEditorPage() {
  const tid = useTenantId();
  const { userId = "" } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const [tab, setTab] = useState<Tab>(() => (new URLSearchParams(window.location.search).get("tab") === "mobile" ? "mobile" : "general"));

  const user = useQuery({ queryKey: ["user", tid, userId], queryFn: () => api<WebUser>(`/tenants/${tid}/users/${userId}`) });
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const extId = user.data?.sip_subscriber_id ?? null;
  const [pairing, setPairing] = useState<string|null>(null);
  const [copying, setCopying] = useState(false);
  const settings = useQuery({
    queryKey: ["ext-settings", tid, extId],
    queryFn: () => api<ExtSettings>(`/tenants/${tid}/extensions/${extId}/settings`),
    enabled: !!extId,
  });
  const extension = exts.data?.items.find((e) => e.id === extId) ?? null;

  // Working copies; saved together with one button.
  const [u, setU] = useState<WebUser | null>(null);
  const [settingPw, setSettingPw] = useState(false);
  const [s, setS] = useState<ExtSettings | null>(null);
  const [record, setRecord] = useState<boolean | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (user.data) setU(user.data); }, [user.data]);
  useEffect(() => { setS(settings.data ?? null); }, [settings.data]);
  useEffect(() => { setRecord(extension ? extension.record_calls : null); }, [extension]);

  const userDirty = useMemo(() => !!u && !!user.data && JSON.stringify(userPatch(user.data, u)) !== "{}", [u, user.data]);
  const settingsDirty = !!s && !!settings.data && JSON.stringify(s) !== JSON.stringify(settings.data);
  const recordDirty = !!extension && record !== null && record !== extension.record_calls;
  const dirty = userDirty || settingsDirty || recordDirty;

  async function save() {
    if (!u || !user.data) return;
    setBusy(true);
    setErr(null);
    try {
      const body = userPatch(user.data, u);
      if (Object.keys(body).length) await patch(`/tenants/${tid}/users/${userId}`, body);
      // A changed extension link saves first, so call settings go to the extension shown.
      if (s && settingsDirty && s.extension_id === (body.sip_subscriber_id ?? extId)) {
        await api(`/tenants/${tid}/extensions/${s.extension_id}/settings`, { method: "PUT", body: settingsBody(s) });
      }
      if (recordDirty && extension) await patch(`/tenants/${tid}/extensions/${extension.id}`, { record_calls: record });
      toast.success(`${u.display_name} saved`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["user", tid, userId] }),
        qc.invalidateQueries({ queryKey: ["users", tid] }),
        qc.invalidateQueries({ queryKey: ["extensions", tid] }),
        qc.invalidateQueries({ queryKey: ["ext-settings", tid] }),
      ]);
    } catch (e) {
      setErr(e instanceof ApiError ? e : null);
      toast.error(errorText(e));
    }
    setBusy(false);
  }

  if (user.isLoading || !u || u.id!==userId || !user.data) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 px-6 py-8">
        {user.isError ? <EmptyState title="User not found" description="They may have been deleted." action={<Button onClick={() => nav(tenantPath(tid, "users"))}>Back to users</Button>} /> : <><Skeleton className="h-16" /><Skeleton className="h-96" /></>}
      </div>
    );
  }

  const tabs: Array<{ id: Tab; label: ReactNode }> = [
    { id: "general", label: "General" },
    { id: "calls", label: "Call handling" },
    { id: "voicemail", label: "Voicemail" },
    { id: "callcenter", label: "Contact center" },
    { id: "phones", label: "Phones" },
    { id: "mobile", label: "Mobile app" },
    { id: "options", label: "Options" },
  ];
  const fieldErr = (f: string) => err?.fieldError(f);
  const line=user.data.extension;
  const reason=dirty||busy ? "Save changes before pairing." :
    u.disabled ? "Enable sign-in before pairing." :
    !line||!extId ? "Link an extension on the General tab first." :
    !u.roles.some(r=>r==="agent"||r==="supervisor"||r==="tenant_admin") ? "Assign a calling role before pairing." :
    settings.isLoading ? "Checking app access…" :
    settings.data?.apps_allowed===false ? "Enable app access on the Options tab first." : "";
  const pairButton=(label:string)=><Button type="button" variant="secondary" disabled={!!reason} title={reason||"Connect the selected user's web phone"}
    onClick={()=>setPairing(userId)}><QrCode size={16}/>{label}</Button>;

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <Link to={tenantPath(tid, "users")} className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-muted-fg hover:text-fg"><ArrowLeft className="h-4 w-4" />Users</Link>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <Avatar name={u.display_name} size={52} />
        <div className="min-w-0 flex-[1_1_240px]">
          <h1 className="truncate text-xl font-semibold tracking-tight">{u.display_name}</h1>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[13px] text-muted-fg">
            <span>{u.email}</span>
            {user.data?.extension && <Badge tone="primary">Ext {user.data.extension}</Badge>}
            {u.roles.map((r) => <Badge key={r}>{ROLE_LABEL[r]}</Badge>)}
            {u.disabled && <Badge tone="warning">Sign-in disabled</Badge>}
            <span>Last sign-in {relative(u.last_login_at)}</span>
          </div>
        </div>
        {canEdit && pairButton("PWA QR")}
        {canEdit && extId && (
          <Button variant="secondary" onClick={() => setCopying(true)} disabled={dirty} title={dirty ? "Save changes first" : undefined}>
            <Copy className="h-4 w-4" />Copy to others
          </Button>
        )}
        {canEdit && <MailUser tid={tid} uid={userId} email={u.email} disabled={dirty||u.disabled}/>}
        {canEdit && <Button variant="secondary" onClick={() => setSettingPw(true)}><KeyRound className="h-4 w-4" />Set password</Button>}
        {canEdit && <Button onClick={save} disabled={!dirty || busy}><Save className="h-4 w-4" />{busy ? "Saving…" : dirty ? "Save changes" : "Saved"}</Button>}
      </div>
      {canEdit && pairing===userId && line && !reason && <UserPhoneQr key={tid+userId+line} tid={tid} uid={userId} extension={line}
        name={u.display_name} close={()=>setPairing(null)}/>}
      {canEdit && <SetPasswordDialog user={settingPw ? { ...u, extension: user.data?.extension ?? null } : null} tid={tid} onClose={() => setSettingPw(false)} />}
      {canEdit && extId && (
        <CopySettingsDialog tid={tid} fromId={extId} fromLabel={`${u.display_name} (${user.data?.extension ?? ""})`}
          extensions={exts.data?.items ?? []} open={copying} onClose={() => setCopying(false)} />
      )}

      <Tabs value={tab} onChange={setTab} tabs={tabs} />

      <fieldset disabled={!canEdit} className="space-y-4">
        {tab === "general" && (
          <GeneralTab u={u} setU={setU} exts={exts.data?.items ?? []} selfId={me?.user.id} fieldErr={fieldErr} tid={tid} />
        )}
        {tab === "mobile" && (
          <>
          {canEdit && <section className="flex flex-wrap items-center gap-4 rounded-2xl border border-border bg-card p-5">
            <img src="/phone/app/192.png" className="h-12 w-12 rounded-xl" alt=""/>
            <div className="min-w-0 flex-[1_1_240px]">
              <h2 className="font-semibold">Web phone (PWA)</h2>
              <p className="mt-1 text-[13px] text-muted-fg">{reason||`Pair extension ${line} on Android or iPhone with a single-use QR code. No APK required.`}</p>
            </div>
            {pairButton("Show PWA QR")}
          </section>}
          <MobileAppTab key={userId} tid={tid} userId={userId} name={u.display_name} extension={user.data?.extension ?? null} appsAllowed={s?.apps_allowed ?? null}
            canEdit={canEdit} company={me?.tenants.find((t) => t.id === tid)?.name ?? ""} />
          </>
        )}
        {tab !== "general" && tab !== "mobile" && !extId && (
          <Card><EmptyState icon={<PhoneForwarded />} title="No extension yet" description="Give this user an extension on the General tab to set call handling, voicemail and phones." action={<Button variant="secondary" onClick={() => setTab("general")}>Go to General</Button>} /></Card>
        )}
        {tab !== "general" && tab !== "mobile" && extId && (!s ? <Skeleton className="h-96" /> : (
          <>
            {tab === "calls" && <CallsTab s={s} setS={setS} fieldErr={fieldErr} tid={tid} />}
            {tab === "voicemail" && <VoicemailTab s={s} setS={setS} tid={tid} canEdit={canEdit} fieldErr={fieldErr} />}
            {tab === "callcenter" && <CallCenterTab tid={tid} extension={s.extension} displayName={u.display_name} canEdit={canEdit} />}
            {tab === "phones" && <PhonesTab tid={tid} ext={s.extension} domain={extension?.domain ?? ""} />}
            {tab === "options" && <OptionsTab s={s} setS={setS} record={record ?? false} setRecord={setRecord} />}
          </>
        ))}
      </fieldset>
    </div>
  );
}

/** Only the fields that changed, as the users API takes them. */
function userPatch(was: WebUser, now: WebUser): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const norm = (v: unknown) => (v === "" || v === undefined ? null : v);
  for (const k of ["display_name", "first_name", "last_name", "mobile", "language", "time_zone", "sip_subscriber_id"] as const) {
    if (norm(was[k]) !== norm(now[k])) out[k] = k === "display_name" ? now[k] : norm(typeof now[k] === "string" ? (now[k] as string).trim() || null : now[k]);
  }
  if (was.disabled !== now.disabled) out.disabled = now.disabled;
  if ([...was.roles].sort().join() !== [...now.roles].sort().join()) out.roles = now.roles;
  return out;
}

function settingsBody(s: ExtSettings) {
  const { extension_id, extension, user_id, has_mobile, version, updated_at, has_vm_pin, greetings_version, forwarding_own, ...rest } = s;
  void extension_id; void extension; void user_id; void has_mobile; void version; void updated_at; void has_vm_pin; void greetings_version;
  // "Same as available / out of office": an empty rule, so it keeps following that status.
  const forwarding = { ...rest.forwarding } as Record<string, unknown>;
  for (const x of Object.keys(STATUS_BASE) as ExtraStatus[]) {
    forwarding[x] = forwarding_own?.[x] ? { ...rest.forwarding[x], independent: true } : {};
  }
  return { ...rest, forwarding };
}

// ------------------------------------------------------------------ General

function GeneralTab({ u, setU, exts, selfId, fieldErr, tid }: {
  u: WebUser; setU: (u: WebUser) => void; exts: Extension[]; selfId?: string; fieldErr: (f: string) => string | undefined; tid: string;
}) {
  const { data: session } = useMe();
  const set = <K extends keyof WebUser>(k: K, v: WebUser[K]) => setU({ ...u, [k]: v });
  const zones = useMemo(() => {
    try { return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone"); } catch { return [] as string[]; }
  }, []);
  const extOptions = [
    { value: "none", label: "No extension" },
    ...exts.filter((e) => !e.user_id || e.user_id === u.id).map((e) => ({ value: e.id, label: `${e.extension} · ${e.display_name ?? ""}` })),
  ];
  const dids = useQuery({
    queryKey: ["dids", tid],
    queryFn: () => api<Page<{ id: string; e164: string; target_type: string; target_value: string; use_as_caller_id: boolean }>>(`/tenants/${tid}/dids`),
  });
  const ext = exts.find((e) => e.id === u.sip_subscriber_id);
  const myDids = (dids.data?.items ?? []).filter((d) => d.target_type === "extension" && ext && d.target_value === ext.extension);
  const callerId = myDids.find((d) => d.use_as_caller_id);
  const isSelf = u.id === selfId;

  return (
    <>
      <Card>
        <CardHeader title="Profile" description="How this person shows up in the directory, on phones and in e-mails." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="First name" htmlFor="u-first" error={fieldErr("first_name")}><Input id="u-first" value={u.first_name ?? ""} onChange={(e) => set("first_name", e.target.value)} /></Field>
          <Field label="Last name" htmlFor="u-last" error={fieldErr("last_name")}><Input id="u-last" value={u.last_name ?? ""} onChange={(e) => set("last_name", e.target.value)} /></Field>
          <Field label="Display name" htmlFor="u-name" error={fieldErr("display_name")} hint="Shown in the directory and on calls inside the company">
            <Input id="u-name" value={u.display_name} onChange={(e) => set("display_name", e.target.value)} />
          </Field>
          <Field label="E-mail (sign-in)" htmlFor="u-email" hint="Voicemail and missed-call e-mails go here"><Input id="u-email" value={u.email} disabled /></Field>
          <Field label="Mobile" htmlFor="u-mobile" error={fieldErr("mobile")} hint="International format. Used for “forward to my mobile”">
            <Input id="u-mobile" value={u.mobile ?? ""} placeholder="+966501234567" onChange={(e) => set("mobile", e.target.value.replace(/[\s()-]/g, ""))} />
          </Field>
          <Field label="Language" htmlFor="u-lang" error={fieldErr("language")} hint="Voicemail prompts and e-mails">
            <Select id="u-lang" value={u.language || "default"} onValueChange={(v) => set("language", v === "default" ? null : v)} options={LANGUAGES.map((l) => ({ ...l, value: l.value || "default" }))} />
          </Field>
          <Field label="Time zone" htmlFor="u-tz" error={fieldErr("time_zone")} hint="Empty = the company's time zone">
            <Input id="u-tz" list="u-tz-list" value={u.time_zone ?? ""} placeholder="Asia/Riyadh" onChange={(e) => set("time_zone", e.target.value)} />
            <datalist id="u-tz-list">{zones.map((z) => <option key={z} value={z} />)}</datalist>
          </Field>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Extension and numbers" description="The extension they answer calls on and the numbers callers see." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="Extension" htmlFor="u-ext" error={fieldErr("sip_subscriber_id")}>
            <Select id="u-ext" value={u.sip_subscriber_id ?? "none"} onValueChange={(v) => set("sip_subscriber_id", v === "none" ? null : v)} options={extOptions} />
          </Field>
          <Field label="Outgoing caller ID" hint={<>Set on <Link className="text-primary hover:underline" to={tenantPath(tid, "lines")}>Voice &amp; chat</Link>, under Numbers</>}>
            <Input value={callerId ? callerId.e164 : ext ? "Company default" : "No extension"} disabled />
          </Field>
          <div className="sm:col-span-2">
            <div className="mb-1.5 text-[13px] font-medium">Direct numbers</div>
            {myDids.length ? (
              <div className="flex flex-wrap gap-2">{myDids.map((d) => <Badge key={d.id} tone={d.use_as_caller_id ? "primary" : "neutral"} className="font-mono">{d.e164}{d.use_as_caller_id ? " · caller ID" : ""}</Badge>)}</div>
            ) : <p className="text-[13px] text-muted-fg">No outside number rings this extension directly.</p>}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Access" description="What they can do in ZenConnect." />
        <CardBody className="space-y-4">
          <div>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <strong className="text-sm">{u.access_role_name || "Individual access"}</strong>
              {rolesIn(session).has("tenant_admin") && <Link className="text-sm font-medium text-primary hover:underline" to={tenantPath(tid, "users/roles?user="+u.id)}>Manage roles &amp; permissions</Link>}
            </div>
            <div className="mb-3 flex flex-wrap gap-2">
              <Badge tone={u.recording_playback_allowed?"success":"neutral"}>Playback {u.recording_playback_allowed?"on":"off"}</Badge>
              <Badge tone={u.recording_controls_allowed?"success":"neutral"}>Recording controls {u.recording_controls_allowed?"on":"off"}</Badge>
              <Badge tone={u.recording_delete_allowed && u.recording_playback_allowed && u.roles.includes("tenant_admin")?"warning":"neutral"}>Deletion {u.recording_delete_allowed && u.recording_playback_allowed && u.roles.includes("tenant_admin")?"on":"off"}</Badge>
            </div>
            <div className="mb-2 text-[13px] font-medium">Permission groups</div>
            <div className="flex flex-wrap gap-2">
              {TENANT_ROLES.map((r) => {
                const on = u.roles.includes(r);
                const locked = !!u.access_role_name || (isSelf && r === "tenant_admin");
                return (
                  <button
                    key={r}
                    type="button"
                    disabled={locked}
                    onClick={() => set("roles", on ? u.roles.filter((x) => x !== r) : [...u.roles, r])}
                    className={cn("rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg", locked && "opacity-60")}
                    aria-pressed={on}
                  >
                    {ROLE_LABEL[r]}
                  </button>
                );
              })}
            </div>
            {fieldErr("roles") && <p className="mt-1.5 text-[12.5px] text-danger">{fieldErr("roles")}</p>}
          </div>
          {!isSelf && (
            <Toggle label="Can sign in" hint="Off blocks the web console and apps; the extension keeps working on desk phones." checked={!u.disabled} onChange={(v) => set("disabled", !v)} />
          )}
        </CardBody>
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ Call handling

function CallsTab({ s, setS, fieldErr, tid }: { s: ExtSettings; setS: (s: ExtSettings) => void; fieldErr: (f: string) => string | undefined; tid: string }) {
  const [status, setStatus] = useState<Status>("available");
  const follows = isExtra(status) && !s.forwarding_own?.[status] ? STATUS_BASE[status] : null;
  const rule = s.forwarding[follows ?? status];
  const setRule = (r: Partial<StatusRule>) => setS({ ...s, forwarding: { ...s.forwarding, [status]: { ...rule, ...r } } });
  const setOwn = (x: ExtraStatus, own: boolean) => setS({
    ...s, forwarding_own: { ...s.forwarding_own, [x]: own },
    // starting a rule of its own: from what it follows today
    forwarding: own ? { ...s.forwarding, [x]: { ...s.forwarding[STATUS_BASE[x]] } } : s.forwarding,
  });
  return (
    <>
      <Card>
        <CardHeader title="Ringing" />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="Ring for (seconds)" htmlFor="c-ring" error={fieldErr("ring_seconds")} hint="5 to 120. Then the “no answer” rule below applies">
            <Input id="c-ring" type="number" min={5} max={120} value={s.ring_seconds} onChange={(e) => setS({ ...s, ring_seconds: Number(e.target.value) })} />
          </Field>
          <Field label="Status right now" htmlFor="c-status" hint="Automatic follows what they pick in team chat; DND there also stops calls">
            <Select id="c-status" value={s.manual_status} onValueChange={(v) => setS({ ...s, manual_status: v as ExtSettings["manual_status"], status_until: v === "auto" ? null : s.status_until })} options={(["auto", ...STATUSES] as const).map((k) => ({ value: k, label: STATUS_LABEL[k] }))} />
          </Field>
          <div className="sm:col-span-2">
            <Toggle label="Call waiting" hint="Off: a second call while on a call follows the “busy” rule." checked={s.call_waiting} onChange={(v) => setS({ ...s, call_waiting: v })} />
          </div>
        </CardBody>
      </Card>

      <OfficeHoursCard tid={tid} s={s} setS={setS} fieldErr={fieldErr} />

      <Card>
        <CardHeader title="What happens to calls in each status" description="Pick a status, then where calls go. Internal callers can go somewhere else than outside callers." />
        <CardBody className="space-y-5">
          <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1" role="tablist" aria-label="Status">
            {STATUSES.map((k) => (
              <button key={k} type="button" role="tab" aria-selected={status === k} onClick={() => setStatus(k)}
                className={cn("rounded-md px-3 py-1.5 text-[13px] font-medium", status === k ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
                {STATUS_LABEL[k]}
              </button>
            ))}
          </div>
          {isExtra(status) && (
            <Toggle label={`Same as ${STATUS_LABEL[STATUS_BASE[status]]}`}
              hint={follows ? `Calls in ${STATUS_LABEL[status]} follow the ${STATUS_LABEL[STATUS_BASE[status]]} rules, also when those change. Turn off to give it its own.` : `${STATUS_LABEL[status]} has its own rules.`}
              checked={!!follows} onChange={(v) => setOwn(status, !v)} />
          )}
          {follows ? null : <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Toggle label="Ring my phones" hint="Off sends every call straight to the “no answer” destination." checked={rule.ring} onChange={(v) => setRule({ ring: v })} />
            <Toggle label="Take ring group calls" checked={rule.ring_groups} onChange={(v) => setRule({ ring_groups: v })} />
            <Toggle label="Log out of queues" hint="Entering this status logs the agent out after any current call. They must sign back in manually." checked={rule.log_out_queues} onChange={(v) => setRule({ log_out_queues: v })} />
          </div>
          <div className="divide-y divide-border rounded-xl border border-border">
            {CASES.filter((k) => rule.ring || k === "no_answer").map((k) => (
              <DestRow key={k} title={rule.ring ? CASE_LABEL[k].title : "All calls"} hint={rule.ring ? CASE_LABEL[k].hint : "Phones do not ring in this status"}
                dest={rule[k]} hasMobile={s.has_mobile} onChange={(d) => setRule({ [k]: d } as Partial<StatusRule>)}
                error={fieldErr(`forwarding.${status}.${k}`) ?? fieldErr(`forwarding.${status}.${k}.value`)} />
            ))}
          </div>
          </>}
          {fieldErr("forwarding") && <p className="text-[12.5px] text-danger">{fieldErr("forwarding")}</p>}
        </CardBody>
      </Card>

      <TestRulesCard tid={tid} extId={s.extension_id} draft={settingsBody(s) as Record<string, unknown>} />
    </>
  );
}

function DestPicker({ dest, onChange, hasMobile, allowInternal }: { dest: Dest; onChange: (d: Dest) => void; hasMobile: boolean; allowInternal?: boolean }) {
  const types = (Object.keys(DEST_LABEL) as DestType[]).filter((t) => t !== "mobile" || hasMobile || dest.type === "mobile");
  const placeholder = NEEDS_VALUE[dest.type];
  return (
    <div className="flex flex-wrap gap-2">
      <Select className="w-56" value={dest.type} onValueChange={(v) => onChange({ type: v as DestType, ...(allowInternal && dest.internal ? { internal: dest.internal } : {}) })} options={types.map((t) => ({ value: t, label: DEST_LABEL[t] }))} />
      {placeholder && <Input className="w-48" value={dest.value ?? ""} placeholder={placeholder} onChange={(e) => onChange({ ...dest, value: e.target.value.trim() })} />}
    </div>
  );
}

function DestRow({ title, hint, dest, onChange, hasMobile, error }: { title: string; hint: string; dest: Dest; onChange: (d: Dest) => void; hasMobile: boolean; error?: string }) {
  const split = !!dest.internal;
  return (
    <div className="grid gap-3 p-4 sm:grid-cols-[200px_1fr]">
      <div><div className="text-[13.5px] font-medium">{title}</div><div className="text-[12.5px] text-muted-fg">{hint}</div></div>
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-[12.5px] text-muted-fg">{split ? "Outside callers" : "All callers"}</div>
        <DestPicker dest={dest} hasMobile={hasMobile} allowInternal onChange={onChange} />
        {split && (
          <>
            <div className="pt-1 text-[12.5px] text-muted-fg">Internal callers</div>
            <DestPicker dest={dest.internal!} hasMobile={hasMobile} onChange={(d) => onChange({ ...dest, internal: d })} />
          </>
        )}
        <button type="button" className="text-[12.5px] font-medium text-primary hover:underline" onClick={() => onChange(split ? { type: dest.type, ...(dest.value ? { value: dest.value } : {}) } : { ...dest, internal: { type: "voicemail" } })}>
          {split ? "Same for internal callers" : "Send internal callers somewhere else"}
        </button>
        {error && <p className="text-[12.5px] text-danger">{error}</p>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Voicemail

function VoicemailTab({ s, setS, tid, canEdit, fieldErr }: { s: ExtSettings; setS: (s: ExtSettings) => void; tid: string; canEdit: boolean; fieldErr: (f: string) => string | undefined }) {
  return (
    <>
      <Card>
        <CardHeader title="Voicemail" description="Callers leave a message when the call handling rules send them to voicemail." />
        <CardBody className="space-y-4">
          <Toggle label="Voicemail on" hint="Off: calls that would go to voicemail end with a busy tone." checked={s.voicemail_enabled} onChange={(v) => setS({ ...s, voicemail_enabled: v })} />
          <Field label="E-mail new messages" htmlFor="vm-email">
            <Select id="vm-email" value={s.voicemail_email} onValueChange={(v) => setS({ ...s, voicemail_email: v as ExtSettings["voicemail_email"] })} options={[
              { value: "off", label: "Don't e-mail" },
              { value: "notify", label: "Notify only" },
              { value: "attach", label: "Attach the recording" },
              { value: "attach_delete", label: "Attach, then delete from the mailbox" },
            ]} />
          </Field>
          <Toggle label="Play caller number and time" hint="Read before each message when listening from a phone. Saved, but the phone system does not apply it yet." checked={s.voicemail_play_caller_id} onChange={(v) => setS({ ...s, voicemail_play_caller_id: v })} />
          <Field label="Mailbox PIN" htmlFor="vm-pin" error={fieldErr("vm_pin")}
            hint={s.vm_pin === null ? "PIN will be removed when you save" : s.has_vm_pin ? "A PIN is set. Type a new one to change it" : "4 to 10 digits, for listening to messages from a desk phone"}>
            <div className="flex gap-2">
              <Input id="vm-pin" className="w-48 font-mono" inputMode="numeric" autoComplete="off" placeholder={s.has_vm_pin && s.vm_pin !== null ? "••••" : "Not set"}
                value={s.vm_pin ?? ""} onChange={(e) => { const v = e.target.value.replace(/\D/g, "").slice(0, 10); const { vm_pin: _drop, ...rest } = s; void _drop; setS(v ? { ...rest, vm_pin: v } : rest as ExtSettings); }} />
              {s.has_vm_pin && s.vm_pin !== null && <Button variant="ghost" onClick={() => setS({ ...s, vm_pin: null })}>Remove PIN</Button>}
            </div>
          </Field>
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Greetings" description="What callers hear before the beep. Record one in the browser or upload any audio file; without one, callers hear the standard message." />
        <CardBody><VoicemailGreetings tid={tid} extId={s.extension_id} canEdit={canEdit} /></CardBody>
      </Card>
      <p className="text-[12.5px] text-muted-fg">Greetings are saved straight away; the other voicemail settings save with the Save button. Coming next: transcripts in Arabic and English.</p>
    </>
  );
}

// ------------------------------------------------------------------ Phones

interface DeviceRow { id: string; mac: string; model: string; label: string; state: string; lines: Array<{ extension: string }>; keys: Array<{ type: string }>; last_seen_at?: string }

function PhonesTab({ tid, ext, domain }: { tid: string; ext: string; domain: string }) {
  const available = useServiceAvailable("device-provisioning");
  const devices = useQuery({
    queryKey: ["dp", tid, "devices", ext],
    queryFn: () => svc<Page<DeviceRow>>("device-provisioning", `tenants/${tid}/devices?limit=200&q=${encodeURIComponent(ext)}`),
    enabled: available,
  });
  const mine = (devices.data?.items ?? []).filter((d) => d.lines.some((l) => l.extension === ext));
  return (
    <>
      <Card>
        <CardHeader title="Desk phones" description="Phones with this extension on a line." action={<Link to={tenantPath(tid, "phones")}><Button variant="secondary" size="sm">Manage phones</Button></Link>} />
        <CardBody>
          {!available ? <p className="text-[13px] text-muted-fg">Phone provisioning is not running on this system.</p>
            : devices.isLoading ? <Skeleton className="h-16" />
            : mine.length === 0 ? <p className="text-[13px] text-muted-fg">No desk phone has this extension yet. Add one under Phones and put extension {ext} on a line.</p>
            : (
              <div className="divide-y divide-border rounded-xl border border-border">
                {mine.map((d) => (
                  <div key={d.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{d.label || d.model}</div>
                      <div className="font-mono text-[12px] text-muted-fg">{d.mac} · {d.model}</div>
                    </div>
                    <Badge tone={d.state === "bound" ? "success" : d.state === "pending" ? "warning" : "neutral"}>{d.state === "bound" ? "Active" : d.state === "pending" ? "Waiting for phone" : "Disabled"}</Badge>
                    <span className="text-muted-fg">{d.keys.filter((k) => k.type !== "none").length} keys</span>
                    <span className="text-muted-fg">Seen {relative(d.last_seen_at ?? null)}</span>
                  </div>
                ))}
              </div>
            )}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Set up any SIP phone or app by hand" description="For phones ZenConnect does not provision. The password is set or reset on the Extensions page." />
        <CardBody className="grid gap-3 sm:grid-cols-2">
          <CopyField label="Username / auth ID" value={ext} />
          <CopyField label="Domain / server" value={domain} />
        </CardBody>
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ Options

function OptionsTab({ s, setS, record, setRecord }: { s: ExtSettings; setS: (s: ExtSettings) => void; record: boolean; setRecord: (v: boolean) => void }) {
  const tid = useTenantId();
  const policy = useRecordingPolicy(tid);
  return (
    <>
      <Card>
        <CardHeader title="Recording" />
        <CardBody className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>Company policy for {s.extension}</span>
            <Badge data-testid="policy-recording">{policy.isLoading ? "Checking…" : recordingLabel(policy.isError ? undefined : policy.data, s.extension)}</Badge>
            <Link className="text-primary hover:underline" to={tenantPath(tid, "recording")}>Recording policy</Link>
          </div>
          <p className="text-xs text-muted-fg">The queue or another participant can also select a call for recording. Caller opt-out and storage limits still apply.</p>
          <Toggle label="Legacy dialplan recording" hint="This separate option bypasses central recording rules and storage checks. Leave off when using the company recording policy." checked={record} onChange={setRecord} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Restrictions and notifications" />
        <CardBody className="space-y-4">
          <Toggle label="Outside calls allowed" hint="Off: only internal and emergency calls can be made." checked={s.external_calls} onChange={(v) => setS({ ...s, external_calls: v })} />
          <Toggle label="May use the apps" hint="Web phone, desktop, Chrome and mobile apps. Off leaves desk phones only." checked={s.apps_allowed} onChange={(v) => setS({ ...s, apps_allowed: v })} />
          <Toggle label="E-mail missed calls" hint="Sends an alert for unanswered calls to this extension when the server permits missed-call email and SMTP is configured." checked={s.missed_call_email} onChange={(v) => setS({ ...s, missed_call_email: v })} />
          <Toggle label="Hide from the company directory" hint="Still reachable by dialling the extension. Saved, but the phone system does not apply it yet." checked={s.hidden} onChange={(v) => setS({ ...s, hidden: v })} />
        </CardBody>
      </Card>
    </>
  );
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-start justify-between gap-4">
      <span><span className="block text-[13.5px] font-medium">{label}</span>{hint && <span className="block text-[12.5px] text-muted-fg">{hint}</span>}</span>
      <Switch checked={checked} onCheckedChange={onChange} />
    </label>
  );
}
