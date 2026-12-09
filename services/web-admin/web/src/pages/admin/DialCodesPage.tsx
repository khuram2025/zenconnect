import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { api, ApiError, del, errorText, patch, post, type FieldError } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";

// Feature codes (048/049/056), conference rooms (056) and the voicemail policy (057).
// API: /tenants/{tid}/feature-codes, /conference-rooms, /voicemail-policy (services/web-admin/server/src/routes).

interface Feature { key: string; kind: string; label: string; code: string | null; defaults: { zenconnect: string | null; "3cx": string | null }; overridden: boolean }
interface FeatureCodes {
  profile: "zenconnect" | "3cx"; version: number; operator_extension: string | null; overrides: Record<string, string | null>;
  status_map: Record<string, string>; features: Feature[]; hotdesk_sessions: Array<{ desk: string; extension: string; started_at: string }>;
}
interface Room { id: string; room: string; name: string; has_participant_pin: boolean; max_members: number; end_with_organizer: boolean; enabled: boolean; version: number }
interface Rooms { access_code: string | null; items: Room[] }
interface Run { id: string; started_at: string; mode: "report" | "purge"; retention_days: number; mailboxes: number; messages: number; messages_due: number; deleted: number; errors: number }
interface VmPolicy {
  configured: boolean; version: number; operator_transfer: boolean; mailbox_limit_mb: number; retention_days: number;
  purge_enabled: boolean; purge_enabled_at: string | null; min_message_seconds: number; operator_extension: string | null;
  operator_active: boolean; purge_confirmation: string; recent_runs: Run[];
}

const fieldErrors = (e: unknown): FieldError[] => (e instanceof ApiError ? e.errors : []);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");

/** Dial codes, conference rooms and voicemail rules for the company. */
export function DialCodesPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const admin = rolesIn(me).has("tenant_admin");
  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <PageHeader
        title="Dial codes, conferences and voicemail"
        description="The codes people dial on their phones, the conference rooms behind the conference number, and how voicemail is kept. Companies moving from 3CX can switch to the 3CX codes their staff already know."
      />
      <div className="space-y-6">
        <CodesCard tid={tid} admin={admin} />
        <RoomsCard tid={tid} admin={admin} />
        <VoicemailCard tid={tid} admin={admin} />
      </div>
    </div>
  );
}

// Status digits after the status code (048 default; 063 adds lunch and business trip).
const STATUS_DIGIT_DEFAULT: Record<string, string> = { "0": "available", "1": "away", "2": "dnd", "3": "away", "4": "out_of_office", "9": "auto" };
const STATUS_CHOICES = [
  { value: "", label: "Not used" }, { value: "available", label: "Available" }, { value: "away", label: "Away" },
  { value: "dnd", label: "Do not disturb" }, { value: "out_of_office", label: "Out of office" },
  { value: "lunch", label: "Lunch" }, { value: "business_trip", label: "Business trip" },
  { value: "auto", label: "Automatic (team chat and office hours)" },
];

function CodesCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["feature-codes", tid], queryFn: () => api<FeatureCodes>(`/tenants/${tid}/feature-codes`) });
  const [profile, setProfile] = useState<"zenconnect" | "3cx">("zenconnect");
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [operator, setOperator] = useState("");
  const [smap, setSmap] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<FieldError[]>([]);
  useEffect(() => {
    if (!q.data) return;
    setProfile(q.data.profile);
    setCodes(Object.fromEntries(q.data.features.map((f) => [f.key, f.code ?? ""])));
    setOperator(q.data.operator_extension ?? "");
    setSmap({ ...q.data.status_map });
    setErrors([]);
  }, [q.data]);
  const body = () => {
    const overrides: Record<string, string | null> = {};
    for (const f of q.data?.features ?? []) {
      const want = (codes[f.key] ?? "").trim();
      const def = f.defaults[profile] ?? "";
      if (want !== def) overrides[f.key] = want === "" ? null : want;
    }
    // only digits that differ from the default map are stored (a default digit cannot be removed)
    const status_map = Object.fromEntries(Object.entries(smap).filter(([d, v]) => v && v !== STATUS_DIGIT_DEFAULT[d]));
    return { profile, codes: overrides, operator_extension: operator.trim() || null, status_map, version: q.data?.version };
  };
  const save = useMutation({
    mutationFn: () => api<FeatureCodes>(`/tenants/${tid}/feature-codes`, { method: "PUT", body: body() }),
    onSuccess: () => { toast.success("Dial codes saved. Phones use them within a few seconds."); qc.invalidateQueries({ queryKey: ["feature-codes", tid] }); qc.invalidateQueries({ queryKey: ["conference-rooms", tid] }); },
    onError: (e) => { setErrors(fieldErrors(e)); toast.error(errorText(e)); },
  });
  if (q.isLoading || !q.data) return <Skeleton className="h-96" />;
  const switchProfile = (p: string) => {
    const next = p as "zenconnect" | "3cx";
    setProfile(next);
    setCodes(Object.fromEntries(q.data!.features.map((f) => [f.key, f.defaults[next] ?? ""])));
    setErrors([]);
  };
  const err = (key: string) => errors.find((e) => e.field === `codes.${key}`)?.message;

  return (
    <Card>
      <CardHeader title="Dial codes" description="Leave a code empty to turn the feature off. The phone system refuses codes that overlap, numbers already in use, emergency numbers and its own numbers." />
      <fieldset disabled={!admin} className="space-y-5 px-5 pb-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Code set">
            <Select value={profile} onValueChange={switchProfile} options={[{ value: "zenconnect", label: "ZenConnect" }, { value: "3cx", label: "3CX compatible" }]} />
          </Field>
          <Field label="Company operator" hint="Extension or ring group for the operator code and for voicemail callers who ask for the operator." error={errors.find((e) => e.field === "operator_extension")?.message}>
            <Input value={operator} onChange={(e) => setOperator(e.target.value)} placeholder="1000" inputMode="numeric" />
          </Field>
        </div>
        <Table>
          <thead><tr><Th>Feature</Th><Th className="w-40">Code</Th></tr></thead>
          <tbody>
            {q.data.features.map((f) => (
              <tr key={f.key}>
                <Td>
                  <div className="text-[13px]">{f.label}</div>
                  {err(f.key) && <div className="text-[12px] text-danger">{err(f.key)}</div>}
                </Td>
                <Td>
                  <Input aria-label={f.label} value={codes[f.key] ?? ""} onChange={(e) => setCodes({ ...codes, [f.key]: e.target.value })} placeholder="off" className="font-mono" />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
        {(codes.status ?? "").trim() !== "" && (
          <div>
            <div className="text-[13px] font-medium">Status digits</div>
            <p className="mb-2 text-[12.5px] text-muted-fg">
              {`Dial ${codes.status.trim()} and a digit to change your status, e.g. ${codes.status.trim()}3. For 3CX phones and habits, set 3 to Lunch and 4 to Business trip. Lunch rings like Available and Business trip goes to voicemail like Out of office until a user gets rules of their own.`}
            </p>
            {errors.find((e) => e.field.startsWith("status_map")) && <p className="mb-2 text-[12px] text-danger">{errors.find((e) => e.field.startsWith("status_map"))!.message}</p>}
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              {Array.from({ length: 10 }, (_, i) => String(i)).map((d) => (
                <Field key={d} label={`${codes.status.trim()}${d}`}>
                  <Select aria-label={`Status for digit ${d}`} value={smap[d] ?? ""} onValueChange={(v) => setSmap({ ...smap, [d]: v })}
                    options={STATUS_CHOICES.filter((c) => c.value !== "" || !(d in STATUS_DIGIT_DEFAULT))} />
                </Field>
              ))}
            </div>
          </div>
        )}
        {q.data.hotdesk_sessions.length > 0 && (
          <p className="text-[12.5px] text-muted-fg">Hot desks in use: {q.data.hotdesk_sessions.map((s) => `${s.extension} on ${s.desk}`).join(", ")}.</p>
        )}
        {admin ? (
          <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Save dial codes</Button></div>
        ) : <p className="text-[12.5px] text-muted-fg">Only admins can change dial codes.</p>}
      </fieldset>
    </Card>
  );
}

const emptyRoom = { room: "", name: "", organizer_pin: "", participant_pin: "", max_members: 25, end_with_organizer: false };

function RoomsCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["conference-rooms", tid], queryFn: () => api<Rooms>(`/tenants/${tid}/conference-rooms`) });
  const [form, setForm] = useState(emptyRoom);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const refresh = () => qc.invalidateQueries({ queryKey: ["conference-rooms", tid] });
  const create = useMutation({
    mutationFn: () => post<Room>(`/tenants/${tid}/conference-rooms`, { ...form, participant_pin: form.participant_pin.trim() || null }),
    onSuccess: () => { toast.success("Room added."); setForm(emptyRoom); setErrors([]); refresh(); },
    onError: (e) => { setErrors(fieldErrors(e)); toast.error(errorText(e)); },
  });
  const toggle = useMutation({
    mutationFn: (r: Room) => patch<Room>(`/tenants/${tid}/conference-rooms/${r.id}`, { enabled: !r.enabled, version: r.version }),
    onSuccess: refresh, onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (r: Room) => del(`/tenants/${tid}/conference-rooms/${r.id}`),
    onSuccess: () => { toast.success("Room deleted."); refresh(); }, onError: (e) => toast.error(errorText(e)),
  });
  if (q.isLoading || !q.data) return <Skeleton className="h-64" />;
  const code = q.data.access_code;
  const err = (f: string) => errors.find((e) => e.field === f)?.message;

  return (
    <Card>
      <CardHeader
        title="Conference rooms"
        description={code
          ? `Callers dial ${code}, then the room number and #, then the PIN and #. The organizer PIN starts the room; everyone else waits until the organizer joins. Rooms never call out.`
          : "Turn on the conference number in Dial codes (3CX uses 7000) to let callers reach these rooms."}
      />
      <div className="space-y-5 px-5 pb-5">
        {q.data.items.length > 0 ? (
          <Table>
            <thead><tr><Th>Room</Th><Th>Name</Th><Th>Participants</Th><Th>Size</Th><Th>On</Th><Th /></tr></thead>
            <tbody>
              {q.data.items.map((r) => (
                <tr key={r.id}>
                  <Td className="font-mono">{r.room}</Td>
                  <Td>{r.name}</Td>
                  <Td className="text-[12.5px] text-muted-fg">{r.has_participant_pin ? "PIN" : "No PIN (# alone)"}{r.end_with_organizer ? ", ends with organizer" : ""}</Td>
                  <Td>{r.max_members}</Td>
                  <Td><Switch checked={r.enabled} disabled={!admin} onCheckedChange={() => toggle.mutate(r)} /></Td>
                  <Td>{admin && <Button variant="ghost" size="iconSm" aria-label={`Delete room ${r.room}`} onClick={() => remove.mutate(r)}><Trash2 className="h-4 w-4" /></Button>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p className="text-[12.5px] text-muted-fg">No rooms yet.</p>}
        {admin && (
          <div className="space-y-3 rounded-lg border border-border p-4">
            <div className="text-[13px] font-medium">Add a room</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Room number" hint="3 to 8 digits" error={err("room")}><Input value={form.room} onChange={(e) => setForm({ ...form, room: e.target.value })} inputMode="numeric" /></Field>
              <Field label="Name" error={err("name")}><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
              <Field label="Organizer PIN" hint="Required, 6 to 10 digits. Shown only now." error={err("organizer_pin")}>
                <Input type="password" autoComplete="new-password" value={form.organizer_pin} onChange={(e) => setForm({ ...form, organizer_pin: e.target.value })} inputMode="numeric" />
              </Field>
              <Field label="Participant PIN" hint="Optional, 4 to 10 digits. Empty: participants press # alone." error={err("participant_pin")}>
                <Input type="password" autoComplete="new-password" value={form.participant_pin} onChange={(e) => setForm({ ...form, participant_pin: e.target.value })} inputMode="numeric" />
              </Field>
              <Field label="Most people at once" error={err("max_members")}>
                <div><Input type="number" min={2} max={100} value={form.max_members} onChange={(e) => setForm({ ...form, max_members: Math.max(2, Math.min(100, Number(e.target.value) || 2)) })} className="w-28" /></div>
              </Field>
              <label className="flex items-center justify-between gap-3 self-end rounded-lg border border-border px-3 py-2 text-[13px]">
                End the call for everyone when the organizer leaves
                <Switch checked={form.end_with_organizer} onCheckedChange={(v) => setForm({ ...form, end_with_organizer: v })} />
              </label>
            </div>
            <div className="flex justify-end"><Button loading={create.isPending} onClick={() => create.mutate()}><Plus className="h-3.5 w-3.5" />Add room</Button></div>
          </div>
        )}
      </div>
    </Card>
  );
}

function VoicemailCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["voicemail-policy", tid], queryFn: () => api<VmPolicy>(`/tenants/${tid}/voicemail-policy`) });
  const [p, setP] = useState<VmPolicy | null>(null);
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<FieldError[]>([]);
  useEffect(() => { if (q.data) { setP(q.data); setConfirm(""); setErrors([]); } }, [q.data]);
  const save = useMutation({
    mutationFn: () => api<VmPolicy>(`/tenants/${tid}/voicemail-policy`, {
      method: "PUT",
      body: { operator_transfer: p!.operator_transfer, mailbox_limit_mb: p!.mailbox_limit_mb, retention_days: p!.retention_days,
        purge_enabled: p!.purge_enabled, confirm_purge: confirm || undefined, version: q.data!.version },
    }),
    onSuccess: () => { toast.success("Voicemail policy saved."); qc.invalidateQueries({ queryKey: ["voicemail-policy", tid] }); },
    onError: (e) => { setErrors(fieldErrors(e)); toast.error(errorText(e)); },
  });
  const run = useMutation({
    mutationFn: () => post<Run>(`/tenants/${tid}/voicemail-policy/run`),
    onSuccess: (r) => { toast.success(r.mode === "purge" ? `Deleted ${r.deleted} old message(s).` : `${r.messages_due} message(s) are past the retention time. Nothing was deleted.`); qc.invalidateQueries({ queryKey: ["voicemail-policy", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isLoading || !p) return <Skeleton className="h-80" />;
  const turningOn = p.purge_enabled && !q.data!.purge_enabled;
  const gb = Math.round((p.mailbox_limit_mb / 1024) * 10) / 10;

  return (
    <Card>
      <CardHeader title="Voicemail" description={`Messages shorter than ${p.min_message_seconds} seconds are not kept (set for the whole phone system). Without a saved policy, mailboxes have no limit and nothing is ever deleted.`} />
      <fieldset disabled={!admin} className="space-y-5 px-5 pb-5">
        <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-[13px]">
          <span>
            Callers can ask for the operator: 9 while leaving a message, *9 in the mailbox menu
            <span className="block text-[12px] text-muted-fg">{p.operator_extension ? `Goes to ${p.operator_extension} (the company operator in Dial codes).` : "Set the company operator in Dial codes first."}</span>
          </span>
          <Switch checked={p.operator_transfer} onCheckedChange={(v) => setP({ ...p, operator_transfer: v })} />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mailbox size limit (GB)" hint="A full mailbox takes no new messages. Counted as 8 kHz audio, about 93 hours for 5 GB." error={errors.find((e) => e.field === "mailbox_limit_mb")?.message}>
            <div><Input type="number" min={0.1} max={100} step={0.5} value={gb} onChange={(e) => setP({ ...p, mailbox_limit_mb: Math.round(Math.max(0.01, Number(e.target.value) || 0) * 1024) })} className="w-32" /></div>
          </Field>
          <Field label="Keep messages for (days)" error={errors.find((e) => e.field === "retention_days")?.message}>
            <div><Input type="number" min={1} max={3650} value={p.retention_days} onChange={(e) => setP({ ...p, retention_days: Math.max(1, Math.min(3650, Number(e.target.value) || 1)) })} className="w-32" /></div>
          </Field>
        </div>
        <div className="space-y-3 rounded-lg border border-border p-3">
          <label className="flex items-center justify-between gap-3 text-[13px]">
            <span>
              Delete messages older than {p.retention_days} days
              <span className="block text-[12px] text-muted-fg">
                {q.data!.purge_enabled ? `On since ${when(q.data!.purge_enabled_at)}. Checked once a day.` : "Off. The phone system only reports how many messages are past the time."}
              </span>
            </span>
            <Switch checked={p.purge_enabled} onCheckedChange={(v) => setP({ ...p, purge_enabled: v })} />
          </label>
          {turningOn && (
            <Field label={`Type ${p.purge_confirmation} to turn deletion on`} hint="Deleted messages cannot be recovered." error={errors.find((e) => e.field === "confirm_purge")?.message}>
              <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </Field>
          )}
        </div>
        {q.data!.recent_runs.length > 0 && (
          <Table>
            <thead><tr><Th>Checked</Th><Th>Mode</Th><Th>Messages</Th><Th>Past the time</Th><Th>Deleted</Th></tr></thead>
            <tbody>
              {q.data!.recent_runs.map((r) => (
                <tr key={r.id}><Td>{when(r.started_at)}</Td><Td>{r.mode === "purge" ? "Delete" : "Report only"}</Td><Td>{r.messages}</Td><Td>{r.messages_due}</Td><Td>{r.deleted}</Td></tr>
              ))}
            </tbody>
          </Table>
        )}
        {admin ? (
          <div className="flex justify-end gap-2">
            {q.data!.configured && <Button variant="secondary" loading={run.isPending} onClick={() => run.mutate()}>Check now</Button>}
            <Button loading={save.isPending} variant={turningOn ? "danger" : "primary"} onClick={() => save.mutate()}>{turningOn ? "Save and turn deletion on" : "Save voicemail policy"}</Button>
          </div>
        ) : <p className="text-[12.5px] text-muted-fg">Only admins can change the voicemail policy.</p>}
      </fieldset>
    </Card>
  );
}
