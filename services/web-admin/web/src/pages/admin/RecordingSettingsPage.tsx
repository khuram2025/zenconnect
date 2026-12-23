import { useRecordingPolicy } from "@/lib/recording-policy";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { svc, ServiceGate, useServiceAvailable } from "@/lib/svc";
import type { InsightSettings, RecordingPolicy, Tracker } from "@/lib/quality";
import { EncryptionCard, ScreenPolicyCard } from "@/components/ScreenSettings";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { PageHeader, Skeleton } from "@/components/ui/misc";

const csv = (v: string) => v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

/** Which calls are recorded, how long recordings are kept, and what is done with them afterwards. */
export function RecordingSettingsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const admin = rolesIn(me).has("tenant_admin");
  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <PageHeader
        title="Recording and AI"
        description="Which calls are recorded, how long recordings are kept, and how they are transcribed and analysed. Check the recording and consent rules where you and your callers are before recording calls; your greeting should tell callers when calls are recorded."
      />
      <div className="space-y-6">
        <ServiceGate service="recordings">
          {admin && <RecordingStorage tid={tid} />}
          <PolicyCard tid={tid} admin={admin} />
          <ScreenPolicyCard tid={tid} admin={admin} />
          {admin && <EncryptionCard tid={tid} />}
        </ServiceGate>
        <ServiceGate service="conv-intel"><AnalysisCard tid={tid} admin={admin} /></ServiceGate>
      </div>
    </div>
  );
}

type StorageInfo = {
  status: "ready" | "disabled" | "quota_reached" | "low_space";
  used_bytes: number;
  quota_bytes: number;
  available_bytes: number;
  reserve_bytes: number;
};

function storageSize(bytes: number) {
  const unit = bytes >= 1e9 ? "GB" : bytes >= 1e6 ? "MB" : bytes >= 1e3 ? "kB" : "B";
  const divisor = { GB: 1e9, MB: 1e6, kB: 1e3, B: 1 }[unit];
  return `${(bytes / divisor).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`;
}

function RecordingStorage({ tid }: { tid: string }) {
  const { data, isError, isLoading } = useQuery({
    queryKey: ["recording-storage", tid],
    queryFn: () => svc<StorageInfo>("recordings", `tenants/${tid}/recording-storage`),
    refetchInterval: 30_000,
    retry: 1,
  });
  if (isLoading) return <Skeleton className="h-28" />;
  if (isError || !data) return <Card><p role="alert" className="p-5 text-sm">Recording storage could not be checked. Verify the recording volume before taking calls.</p></Card>;
  if (data.status === "disabled") return null;
  const space = Math.max(0, data.available_bytes - data.reserve_bytes);
  const remaining = data.quota_bytes ? Math.max(0, data.quota_bytes - data.used_bytes) : Infinity;
  const blocked = data.status !== "ready";
  const message = blocked
    ? (data.status === "low_space" ? "Free space has reached the reserve." : "The recording quota has been reached.") + " New recordings are blocked. Calls and existing recordings continue."
    : space < remaining && data.quota_bytes > 0
      ? "The disk has less free space than the remaining quota. Add storage to make the full quota available."
      : "New recordings can start. Usage refreshes every 30 seconds.";
  return (
    <Card>
      <CardHeader title="Recording storage" description="The space available for new recordings is limited by both the company quota and free disk space above the reserve." />
      <dl className="grid grid-cols-2 gap-4 px-5 sm:grid-cols-4">
        {[["Company usage", storageSize(data.used_bytes)], ["Quota", data.quota_bytes ? storageSize(data.quota_bytes) : "Unlimited"],
          ["Disk reserve", storageSize(data.reserve_bytes)], ["Available for recording", storageSize(Math.min(space, remaining))]].map(([label, value]) => (
          <div key={label}><dt className="text-xs text-muted-fg">{label}</dt><dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd></div>
        ))}
      </dl>
      <p role={blocked ? "alert" : "status"} className={cn("px-5 py-4 text-sm", blocked ? "font-semibold text-red-600" : "text-muted-fg")}>{message}</p>
    </Card>
  );
}

function PolicyCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useRecordingPolicy(tid);
  const acdUp = useServiceAvailable("acd");
  const queues = useQuery({
    queryKey: ["acd", tid, "queues"],
    enabled: acdUp,
    queryFn: () => svc<{ items: Array<{ id: string; display_name: string; name: string }> }>("acd", `tenants/${tid}/queues?limit=200`),
  });
  const [p, setP] = useState<RecordingPolicy | null>(null);
  const [exts, setExts] = useState("");
  const [internal, setInternal] = useState<string | null>(null);
  const [excl, setExcl] = useState("");
  useEffect(() => {
    if (q.data) {
      setP(q.data);
      setExts((q.data.extensions ?? []).join(", "));
      setInternal(q.data.internal_extensions?.join(", ") ?? null);
      setExcl((q.data.exclude_extensions ?? []).join(", "));
    }
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => svc<{ policy: RecordingPolicy }>("recordings", `tenants/${tid}/recording-policy`, { method: "PUT", body: { ...p, extensions: csv(exts), internal_extensions: internal === null ? null : csv(internal), exclude_extensions: csv(excl) } }),
    onSuccess: () => { toast.success("Recording policy saved. It applies to calls answered from now on."); qc.invalidateQueries({ queryKey: ["rec-policy", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isError) return <Card><p className="p-5 text-sm" role="alert">The full recording policy could not be loaded. Check your access and the recording service.</p></Card>;
  if (q.isLoading || !p) return <Skeleton className="h-80" />;
  const set = (patch: Partial<RecordingPolicy>) => setP({ ...p, ...patch });
  const queueIds = p.queue_ids ?? [];

  return (
    <Card>
      <CardHeader title="Call recording" description="Recording starts when a person answers: an agent from a queue, or an extension for direct and outgoing calls. Calls handled only by the IVR, voicemail or the AI agent are not recorded." />
      <fieldset disabled={!admin} className="space-y-5 px-5 pb-5">
        <Field label="Record">
          <Select
            value={p.mode}
            onValueChange={(v) => set({ mode: v as RecordingPolicy["mode"] })}
            options={[
              { value: "always", label: "Every answered call" },
              { value: "selected", label: "Only the queues and extensions below" },
              { value: "on_demand", label: "Only when an agent starts it" },
              { value: "off", label: "Nothing" },
            ]}
          />
        </Field>
        {p.mode !== "off" && (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              {(["inbound", "outbound", "internal"] as const).map((d) => (
                <label key={d} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-[13px]">
                  {d === "inbound" ? "Incoming calls" : d === "outbound" ? "Outgoing calls" : "Calls between extensions"}
                  <Switch checked={p.directions[d]} onCheckedChange={(v) => set({ directions: { ...p.directions, [d]: v } })} />
                </label>
              ))}
            </div>
            {p.mode === "selected" && (
              <>
                <Field label="Queues" hint="Calls answered from these queues are recorded.">
                  {queues.data?.items.length ? (
                    <div className="flex flex-wrap gap-2">
                      {queues.data.items.map((qq) => {
                        const on = queueIds.includes(qq.id);
                        return (
                          <button
                            key={qq.id}
                            type="button"
                            onClick={() => set({ queue_ids: on ? queueIds.filter((x) => x !== qq.id) : [...queueIds, qq.id] })}
                            className={cn("rounded-full border px-3 py-1 text-[12.5px]", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:bg-muted")}
                          >
                            {qq.display_name || qq.name}
                          </button>
                        );
                      })}
                    </div>
                  ) : <p className="text-[12.5px] text-muted-fg">No queues yet.</p>}
                </Field>
                <Field label="Extensions" hint="Calls these extensions answer or make are recorded. Separate with commas.">
                  <Input value={exts} onChange={(e) => setExts(e.target.value)} placeholder="1001, 1002" />
                </Field>
                {p.directions.internal && (
                  <Field label="Limit internal recording" hint="When enabled, only internal calls involving one of the listed extensions are recorded, including queue calls. An empty list disables automatic internal recording.">
                    <Switch checked={internal !== null} onCheckedChange={(v) => setInternal(v ? "" : null)} />
                    {internal !== null && <Input aria-label="Internal extensions" value={internal} onChange={(e) => setInternal(e.target.value)} placeholder="Choose from the extensions above" />}
                  </Field>
                )}
              </>
            )}
            {p.mode === "always" && <Field label="Exclude extensions from automatic recording" hint="A call is excluded when all participating extensions are on this list.">
              <Input value={excl} onChange={(e) => setExcl(e.target.value)} placeholder="1050" />
            </Field>}
            <div>
              <div className="mb-2 text-[13px] font-medium">Agents may</div>
              <div className="grid gap-3 sm:grid-cols-3">
                {(["start", "pause", "stop"] as const).map((k) => (
                  <label key={k} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-[13px]">
                    {k === "start" ? "Start recording" : k === "pause" ? "Pause and resume" : "Stop recording"}
                    <Switch checked={p.agent_controls[k]} onCheckedChange={(v) => set({ agent_controls: { ...p.agent_controls, [k]: v } })} />
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-[12px] text-muted-fg">Pause stops the recordings only. For card details agents press "Take a payment" on their desktop, which also hides the call from live transcription, AI and supervisors. Each user also needs permission to control recordings.</p>
            </div>
          </>
        )}
        <Field label="Keep recordings for (days)" hint="Recordings older than this are deleted automatically, unless on legal hold. 0 keeps them until deleted.">
          <div><Input type="number" min={0} max={3650} value={p.retention_days} onChange={(e) => set({ retention_days: Math.max(0, Math.min(3650, Number(e.target.value) || 0)) })} className="w-32" /></div>
        </Field>
        {admin ? (
          <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Save recording policy</Button></div>
        ) : <p className="text-[12.5px] text-muted-fg">Only admins can change the recording policy.</p>}
      </fieldset>
    </Card>
  );
}

const KINDS = [["topic", "Topic"], ["risk", "Risk"], ["competitor", "Competitor"], ["compliance", "Agent compliance"], ["sales", "Sales signal"]] as const;

function AnalysisCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["ci-settings", tid], queryFn: () => svc<InsightSettings>("conv-intel", `tenants/${tid}/settings`) });
  const [s, setS] = useState<InsightSettings | null>(null);
  const [phrases, setPhrases] = useState<string[]>([]);
  useEffect(() => {
    if (q.data) {
      setS(q.data);
      setPhrases((q.data.trackers ?? []).map((t) => t.phrases.join(", ")));
    }
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => {
      const trackers = (s!.trackers ?? []).map((t, i) => ({ ...t, phrases: (phrases[i] ?? "").split(",").map((x) => x.trim()).filter(Boolean) }));
      return svc<InsightSettings>("conv-intel", `tenants/${tid}/settings`, { method: "PUT", body: { ...s, trackers } });
    },
    onSuccess: () => { toast.success("Transcription settings saved."); qc.invalidateQueries({ queryKey: ["ci-settings", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isLoading || !s) return <Skeleton className="h-80" />;
  const trackers = s.trackers ?? [];
  const setTracker = (i: number, patch: Partial<Tracker>) => setS({ ...s, trackers: trackers.map((t, j) => (j === i ? { ...t, ...patch } : t)) });

  return (
    <Card>
      <CardHeader title="Transcripts, summaries and scoring" description="Recorded calls are transcribed with customer and agent on separate channels, then summarised, scored against your scorecard and analysed for topics and follow-ups." />
      <fieldset disabled={!admin} className="space-y-5 px-5 pb-5">
        <Field label="Analyse calls" hint="Live also gives agents a live transcript and suggestions during the call.">
          <Select
            value={s.mode}
            onValueChange={(v) => setS({ ...s, mode: v as InsightSettings["mode"] })}
            options={[{ value: "live", label: "Live and after the call" }, { value: "post_call", label: "Only after the call, from the recording" }, { value: "off", label: "Off" }]}
          />
        </Field>
        {s.mode === "live" && (
          <Field label="Transcript after the call" hint="Live audio has both voices on one track, so live lines are not split by speaker.">
            <Select
              value={s.recording_transcripts ?? "replace_mono"}
              onValueChange={(v) => setS({ ...s, recording_transcripts: v as InsightSettings["recording_transcripts"] })}
              options={[
                { value: "replace_mono", label: "Re-transcribe the recording when live lines have no speaker (recommended)" },
                { value: "always", label: "Always re-transcribe the recording" },
                { value: "never", label: "Keep the live transcript" },
              ]}
            />
          </Field>
        )}
        <div>
          <div className="mb-1 text-[13px] font-medium">Trackers</div>
          <p className="mb-3 text-[12px] text-muted-fg">Phrases counted on every call, in any language you list them in. They show on each call and in Quality, under Why customers call.</p>
          <div className="space-y-2">
            {trackers.map((t, i) => (
              <div key={i} className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-[1fr_150px_140px_auto]">
                <Input value={t.name} onChange={(e) => setTracker(i, { name: e.target.value })} placeholder="Name" aria-label="Tracker name" />
                <Select value={t.kind} onValueChange={(v) => setTracker(i, { kind: v })} options={KINDS.map(([v, l]) => ({ value: v, label: l }))} />
                <Select value={t.speaker ?? "any"} onValueChange={(v) => setTracker(i, { speaker: v as Tracker["speaker"] })} options={[{ value: "any", label: "Anyone" }, { value: "customer", label: "Customer" }, { value: "agent", label: "Agent" }]} />
                <Button variant="ghost" size="iconSm" aria-label="Remove tracker" onClick={() => { setS({ ...s, trackers: trackers.filter((_, j) => j !== i) }); setPhrases(phrases.filter((_, j) => j !== i)); }}><Trash2 className="h-4 w-4" /></Button>
                <Input className="sm:col-span-4" value={phrases[i] ?? ""} onChange={(e) => setPhrases(phrases.map((p, j) => (j === i ? e.target.value : p)))} placeholder="Phrases, separated by commas" aria-label="Tracker phrases" dir="auto" />
              </div>
            ))}
          </div>
          {trackers.length < 50 && (
            <Button
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => {
                const id = `t${Date.now().toString(36)}`;
                setS({ ...s, trackers: [...trackers, { id, name: "", kind: "topic", speaker: "any", phrases: [] }] });
                setPhrases([...phrases, ""]);
              }}
            >
              <Plus className="h-3.5 w-3.5" />Add tracker
            </Button>
          )}
        </div>
        {admin ? (
          <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></div>
        ) : <p className="text-[12.5px] text-muted-fg">Only admins can change these settings.</p>}
      </fieldset>
    </Card>
  );
}
