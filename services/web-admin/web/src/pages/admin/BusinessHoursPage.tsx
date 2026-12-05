import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarClock, CalendarPlus, Globe, MoreHorizontal, Pencil, Plus, Power, Trash2, X } from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import {
  browserTimezone, DAY_LABEL, DAYS, ivr, nextChangeText, sourceText, STATE_LOOK, timezones,
  type Holiday, type HolidayPack, type ScheduleRecord, type ScheduleState, type ScheduleStateName, type ScheduleWindow, type TimeRange,
} from "@/lib/ivr";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";

/**
 * Shared business hours: weekly opening times, holidays (with half days) and the
 * "closed now" switch. Receptionists and IVR flows point at a schedule, so one change
 * here applies to every number that uses it, on the next call.
 */
export function BusinessHoursPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin");
  const canSwitch = canEdit || roles.has("supervisor");
  const [editing, setEditing] = useState<{ s?: ScheduleRecord } | null>(null);
  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <PageHeader
        title="Business hours"
        description="Opening hours and holidays that your receptionists and IVR flows follow. Changes apply to the next call; the switch closes (or opens) everything that uses a schedule right away."
        actions={canEdit ? <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />New schedule</Button> : undefined}
      />
      <ServiceGate service="ivr-studio">
        <ScheduleList tid={tid} canEdit={canEdit} canSwitch={canSwitch} onEdit={(s) => setEditing({ s })} onNew={() => setEditing({})} />
      </ServiceGate>
      {editing && <ScheduleDialog tid={tid} schedule={editing.s} onClose={() => setEditing(null)} />}
    </div>
  );
}

function ScheduleList({ tid, canEdit, canSwitch, onEdit, onNew }: { tid: string; canEdit: boolean; canSwitch: boolean; onEdit: (s: ScheduleRecord) => void; onNew: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["ivr", tid, "schedules"], queryFn: () => ivr<{ items: ScheduleRecord[] }>(tid, "schedules"), refetchInterval: 60_000 });
  const [deleting, setDeleting] = useState<ScheduleRecord | null>(null);
  const [switching, setSwitching] = useState<ScheduleRecord | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["ivr", tid, "schedules"] });
  const remove = useMutation({
    mutationFn: (s: ScheduleRecord) => ivr(tid, `schedules/${s.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Schedule deleted"); setDeleting(null); refresh(); },
    onError: (e) => { toast.error(errorText(e)); setDeleting(null); },
  });
  const clear = useMutation({
    mutationFn: (s: ScheduleRecord) => ivr<ScheduleRecord>(tid, `schedules/${s.id}/override`, { method: "DELETE" }),
    onSuccess: (s) => { toast.success(`${s.name} is back on normal hours (${STATE_LOOK[s.current.state].label.toLowerCase()} now)`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (list.isLoading) return <Skeleton className="h-48" />;
  const items = list.data?.items ?? [];
  if (!items.length)
    return (
      <Card>
        <EmptyState
          icon={<CalendarClock />}
          title="No shared hours yet"
          description="Create one schedule for the office, and every receptionist can use it. You can also set hours in the receptionist chat; say &quot;use the office hours&quot; to share them."
          action={canEdit ? <Button onClick={onNew}><Plus className="h-4 w-4" />New schedule</Button> : undefined}
        />
      </Card>
    );
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {items.map((s) => (
          <Card key={s.id} className="flex flex-col">
            <CardHeader
              title={s.name}
              description={<span className="inline-flex items-center gap-1"><Globe className="h-3 w-3" />{s.timezone}{s.description ? ` · ${s.description}` : ""}</span>}
              action={
                canEdit ? (
                  <Menu>
                    <MenuTrigger className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label={`More for ${s.name}`}><MoreHorizontal className="h-4 w-4" /></MenuTrigger>
                    <MenuContent>
                      <MenuItem icon={<Pencil />} onSelect={() => onEdit(s)}>Edit hours and holidays</MenuItem>
                      <MenuSeparator />
                      <MenuItem danger icon={<Trash2 />} onSelect={() => setDeleting(s)}>Delete</MenuItem>
                    </MenuContent>
                  </Menu>
                ) : undefined
              }
            />
            <CardBody className="flex flex-1 flex-col gap-3">
              <StateLine state={s.current} timezone={s.timezone} />
              {s.override && (
                <div className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
                  Switched to {STATE_LOOK[s.override.mode].label.toLowerCase()} by hand{s.override.until ? ` until ${new Intl.DateTimeFormat(undefined, { timeZone: s.timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(s.override.until))}` : " until someone switches it back"}
                  {s.override.reason ? `: ${s.override.reason}` : ""}.
                </div>
              )}
              <WeekSummary weekly={s.weekly} />
              <UpcomingHolidays holidays={s.holidays} today={s.current.local_date} />
              {canSwitch && (
                <div className="mt-auto flex flex-wrap gap-2 pt-1">
                  {s.override ? (
                    <Button size="sm" variant="secondary" loading={clear.isPending} onClick={() => clear.mutate(s)}><Power className="h-4 w-4" />Back to normal hours</Button>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => setSwitching(s)}><Power className="h-4 w-4" />{s.current.state === "open" ? "Close now" : "Switch now"}</Button>
                  )}
                  {canEdit && <Button size="sm" variant="ghost" onClick={() => onEdit(s)}><Pencil className="h-4 w-4" />Edit</Button>}
                </div>
              )}
            </CardBody>
          </Card>
        ))}
      </div>
      {switching && <SwitchDialog tid={tid} s={switching} onClose={() => setSwitching(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""}?`}
        description="Only possible when no receptionist or flow uses it."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

function StateLine({ state, timezone }: { state: ScheduleState; timezone: string }) {
  const look = STATE_LOOK[state.state];
  const next = nextChangeText(state, timezone);
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]">
      <Badge tone={look.tone}><span className={cn("h-1.5 w-1.5 rounded-full", look.dot)} />{look.label} now</Badge>
      <span className="text-muted-fg">{sourceText(state)}{next ? ` · ${next}` : ""}</span>
      <span className="ml-auto font-mono text-[12px] text-muted-fg">{state.local_time} local</span>
    </div>
  );
}

function WeekSummary({ weekly }: { weekly: ScheduleWindow[] }) {
  const byDay = toDays(weekly);
  return (
    <div className="grid grid-cols-7 gap-1 text-center text-[11.5px]">
      {DAYS.map((d) => (
        <div key={d} className={cn("rounded-md px-1 py-1.5", byDay[d].length ? "bg-success/10 text-fg" : "bg-muted text-muted-fg")}>
          <div className="font-medium">{DAY_LABEL[d]!.slice(0, 3)}</div>
          <div className="mt-0.5 leading-tight tabular">{byDay[d].length ? byDay[d].map((r) => <div key={r.open}>{r.open}–{r.close}</div>) : "Closed"}</div>
        </div>
      ))}
    </div>
  );
}

function UpcomingHolidays({ holidays, today }: { holidays: Holiday[]; today: string }) {
  const year = Number(today.slice(0, 4));
  const next = holidays
    .map((h) => {
      if (h.recurring !== "yearly") return { h, at: h.date };
      const md = h.date.slice(5);
      return { h, at: `${today.slice(5) <= md ? year : year + 1}-${md}` };
    })
    .filter((x) => (x.h.end_date && x.h.recurring !== "yearly" ? x.h.end_date : x.at) >= today)
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, 3);
  if (!holidays.length) return <p className="text-[12.5px] text-muted-fg">No holidays set.</p>;
  return (
    <div className="text-[12.5px]">
      <span className="text-muted-fg">Next holidays: </span>
      {next.length ? next.map((x, i) => <span key={i}>{i ? ", " : ""}{x.h.name} ({x.at}{x.h.hours?.length ? ", half day" : ""})</span>) : "none coming up"}
      <span className="text-muted-fg"> · {holidays.length} in total</span>
    </div>
  );
}

// ---- the "closed now" switch ----

function SwitchDialog({ tid, s, onClose }: { tid: string; s: ScheduleRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<ScheduleStateName>(s.current.state === "open" ? "closed" : "open");
  const [until, setUntil] = useState<"manual" | "1h" | "2h" | "today">("today");
  const [reason, setReason] = useState("");
  const go = useMutation({
    mutationFn: () => {
      let at: string | null = null;
      if (until === "1h" || until === "2h") at = new Date(Date.now() + (until === "1h" ? 1 : 2) * 3_600_000).toISOString();
      if (until === "today") {
        const [h, m] = s.current.local_time.split(":").map(Number);
        const left = 1440 - (h! * 60 + m!);
        at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + left * 60_000).toISOString();
      }
      return ivr<ScheduleRecord>(tid, `schedules/${s.id}/override`, { method: "PUT", body: { mode, until: at, reason: reason.trim() || undefined } });
    },
    onSuccess: (r) => {
      toast.success(`${r.name} is ${STATE_LOOK[r.current.state].label.toLowerCase()} now`);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "schedules"] });
      onClose();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title={`Switch ${s.name} by hand`}
      description="For a snow day, an emergency or a late night. Every receptionist and flow that uses these hours follows the switch, from the next call."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => go.mutate()} loading={go.isPending}>Switch now</Button></>}
    >
      <div className="space-y-4">
        <Field label="Treat as">
          <div className="grid grid-cols-3 gap-2">
            {(["closed", "open", "holiday"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
                className={cn("rounded-xl border p-2.5 text-[13px] font-medium", mode === m ? "border-primary bg-primary/5 text-primary ring-4 ring-primary/10" : "border-border hover:bg-subtle")}>
                {STATE_LOOK[m].label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Until" htmlFor="sw-until">
          <Select id="sw-until" value={until} onValueChange={(v) => setUntil(v as typeof until)} options={[
            { value: "1h", label: "One hour from now" },
            { value: "2h", label: "Two hours from now" },
            { value: "today", label: `End of today (${s.timezone})` },
            { value: "manual", label: "Until someone switches it back" },
          ]} />
        </Field>
        <Field label="Reason" htmlFor="sw-reason" hint="Optional; shown to supervisors">
          <Input id="sw-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="e.g. Office closed for a staff event" />
        </Field>
      </div>
    </Dialog>
  );
}

// ---- create / edit ----

type Days = Record<string, TimeRange[]>;

function toDays(weekly: ScheduleWindow[]): Days {
  const out: Days = Object.fromEntries(DAYS.map((d) => [d, [] as TimeRange[]]));
  for (const w of weekly) for (const d of w.days) out[d]?.push({ open: w.open, close: w.close });
  for (const d of DAYS) out[d]!.sort((a, b) => a.open.localeCompare(b.open));
  return out;
}

function toWeekly(days: Days): ScheduleWindow[] {
  const groups = new Map<string, string[]>();
  for (const d of DAYS) {
    if (!days[d]!.length) continue;
    const k = JSON.stringify(days[d]);
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  return [...groups.entries()].flatMap(([k, ds]) => (JSON.parse(k) as TimeRange[]).map((r) => ({ days: ds, open: r.open, close: r.close })));
}

const PRESETS: Array<{ label: string; days: string[] }> = [
  { label: "Mon–Fri", days: ["mon", "tue", "wed", "thu", "fri"] },
  { label: "Sun–Thu", days: ["sun", "mon", "tue", "wed", "thu"] },
  { label: "Mon–Sat", days: ["mon", "tue", "wed", "thu", "fri", "sat"] },
  { label: "Every day", days: [...DAYS] },
];

function ScheduleDialog({ tid, schedule, onClose }: { tid: string; schedule?: ScheduleRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const full = useQuery({ queryKey: ["ivr", tid, "schedules", schedule?.id], enabled: !!schedule, queryFn: () => ivr<ScheduleRecord>(tid, `schedules/${schedule!.id}`) });
  const [name, setName] = useState(schedule?.name ?? "Office hours");
  const [description, setDescription] = useState(schedule?.description ?? "");
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTimezone());
  const [days, setDays] = useState<Days>(() => toDays(schedule?.weekly ?? [{ days: ["mon", "tue", "wed", "thu", "fri"], open: "09:00", close: "18:00" }]));
  const [holidays, setHolidays] = useState<Holiday[]>(schedule?.holidays ?? []);
  const [importing, setImporting] = useState(false);
  const zones = useMemo(timezones, []);

  // "estimated" is a display hint from the holiday packs; the service refuses unknown fields.
  const draft = useMemo(() => ({ timezone, weekly: toWeekly(days), holidays: holidays.map(({ estimated: _e, ...h }) => h) }), [timezone, days, holidays]);
  const [debounced, setDebounced] = useState(draft);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(draft), 400);
    return () => clearTimeout(t);
  }, [draft]);
  const preview = useQuery({
    queryKey: ["ivr", tid, "schedule-preview", JSON.stringify(debounced)],
    queryFn: () => ivr<ScheduleState>(tid, "schedules/preview", { method: "POST", body: { schedule: debounced } }),
    retry: false,
  });

  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, ...draft };
      return schedule ? ivr<ScheduleRecord>(tid, `schedules/${schedule.id}`, { method: "PUT", body }) : ivr<ScheduleRecord>(tid, "schedules", { method: "POST", body });
    },
    onSuccess: (r) => {
      toast.success(`${r.name} saved`);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "schedules"] });
      onClose();
    },
  });

  const setDay = (d: string, ranges: TimeRange[]) => setDays((x) => ({ ...x, [d]: ranges }));
  const preset = (ds: string[], allDay = false) => {
    const sample = DAYS.map((d) => days[d]!).find((r) => r.length) ?? [{ open: "09:00", close: "18:00" }];
    const r = allDay ? [{ open: "00:00", close: "24:00" }] : sample;
    setDays(Object.fromEntries(DAYS.map((d) => [d, ds.includes(d) ? r.map((x) => ({ ...x })) : []])));
  };
  const usedBy = full.data?.used_by ?? [];
  const err = save.error;

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={schedule ? `Edit ${schedule.name}` : "New schedule"}
      description={usedBy.length ? `Used by ${usedBy.map((u) => u.name).join(", ")}. Changes apply to their next call.` : "Weekly hours in the schedule's own time zone, plus holidays and half days."}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim() || preview.isError}>Save</Button></>}
    >
      <div className="space-y-5">
        {err && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{err instanceof ApiError && err.code === "schedule_exists" ? "A schedule with that name exists already." : errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="s-name"><Input id="s-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></Field>
          <Field label="Time zone" htmlFor="s-tz">
            <Input id="s-tz" list="s-tz-list" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
            <datalist id="s-tz-list">{zones.map((z) => <option key={z} value={z} />)}</datalist>
          </Field>
        </div>
        <Field label="Note" htmlFor="s-desc" hint="Optional, e.g. Dubai office"><Input id="s-desc" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] font-medium">Opening hours</span>
            <div className="flex flex-wrap gap-1">
              {PRESETS.map((p) => <Button key={p.label} size="sm" variant="subtle" onClick={() => preset(p.days)}>{p.label}</Button>)}
              <Button size="sm" variant="subtle" onClick={() => preset([...DAYS], true)}>24/7</Button>
            </div>
          </div>
          <div className="divide-y divide-border rounded-xl border border-border">
            {DAYS.map((d) => (
              <DayRow key={d} day={d} ranges={days[d]!} onChange={(r) => setDay(d, r)} />
            ))}
          </div>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium">Holidays and half days</span>
            <div className="flex gap-1">
              <Button size="sm" variant="subtle" onClick={() => setImporting(true)}><CalendarPlus className="h-4 w-4" />Public holidays</Button>
              <Button size="sm" variant="subtle" onClick={() => setHolidays((h) => [...h, { name: "", date: preview.data?.local_date ?? new Date().toISOString().slice(0, 10) }])}><Plus className="h-4 w-4" />Add</Button>
            </div>
          </div>
          {holidays.length ? (
            <div className="space-y-2">
              {holidays.map((h, i) => (
                <HolidayRow key={i} h={h} onChange={(n) => setHolidays((x) => x.map((y, j) => (j === i ? n : y)))} onRemove={() => setHolidays((x) => x.filter((_, j) => j !== i))} />
              ))}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-border px-3 py-3 text-[13px] text-muted-fg">No holidays. Add your country's public holidays in one go with "Public holidays".</p>
          )}
        </div>

        <div className="rounded-lg bg-subtle px-3 py-2.5 text-[13px]">
          {preview.isError ? (
            <span className="text-danger">{errorText(preview.error)}</span>
          ) : preview.data ? (
            <StateLine state={preview.data} timezone={timezone} />
          ) : (
            <span className="text-muted-fg">Checking…</span>
          )}
        </div>
      </div>
      {importing && <ImportHolidays tid={tid} have={holidays} onClose={() => setImporting(false)} onAdd={(add, tz) => { setHolidays((h) => [...h, ...add]); if (!schedule && tz && timezone === browserTimezone()) setTimezone(tz); setImporting(false); }} />}
    </Dialog>
  );
}

function DayRow({ day, ranges, onChange }: { day: string; ranges: TimeRange[]; onChange: (r: TimeRange[]) => void }) {
  const open = ranges.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 py-2">
      <label className="flex w-36 items-center gap-2.5 text-[13px]">
        <Switch checked={open} onCheckedChange={(v) => onChange(v ? [{ open: "09:00", close: "18:00" }] : [])} />
        {DAY_LABEL[day]}
      </label>
      {open ? (
        <div className="flex flex-1 flex-wrap items-center gap-2">
          {ranges.map((r, i) => (
            <span key={i} className="inline-flex items-center gap-1">
              <TimeInput value={r.open} onChange={(v) => onChange(ranges.map((x, j) => (j === i ? { ...x, open: v } : x)))} label={`${DAY_LABEL[day]} opens`} />
              <span className="text-muted-fg">–</span>
              <TimeInput value={r.close} onChange={(v) => onChange(ranges.map((x, j) => (j === i ? { ...x, close: v } : x)))} label={`${DAY_LABEL[day]} closes`} />
              {ranges.length > 1 && <button className="rounded p-1 text-muted-fg hover:bg-muted" aria-label="Remove these hours" onClick={() => onChange(ranges.filter((_, j) => j !== i))}><X className="h-3.5 w-3.5" /></button>}
            </span>
          ))}
          {ranges.length < 4 && <button className="text-[12.5px] font-medium text-primary hover:underline" onClick={() => onChange([...ranges, { open: "14:00", close: "18:00" }])}>Add a break</button>}
        </div>
      ) : (
        <span className="text-[13px] text-muted-fg">Closed</span>
      )}
    </div>
  );
}

/** "HH:MM", 24-hour; "24:00" is allowed as a closing time for "until midnight". */
function TimeInput({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return <Input value={value} onChange={(e) => onChange(e.target.value.replace(/[^\d:]/g, "").slice(0, 5))} className={cn("h-8 w-[70px] text-center font-mono", !/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(value) && "border-danger")} aria-label={label} placeholder="09:00" />;
}

function HolidayRow({ h, onChange, onRemove }: { h: Holiday; onChange: (h: Holiday) => void; onRemove: () => void }) {
  const half = !!h.hours?.length;
  return (
    <div className="rounded-lg border border-border p-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Input value={h.name} onChange={(e) => onChange({ ...h, name: e.target.value })} placeholder="Name, e.g. National Day" className="h-8 min-w-[160px] flex-1" aria-label="Holiday name" />
        <Input type="date" value={h.date} onChange={(e) => onChange({ ...h, date: e.target.value })} className="h-8 w-[150px]" aria-label="First day" />
        <span className="text-[12px] text-muted-fg">to</span>
        <Input type="date" value={h.end_date ?? ""} min={h.date} onChange={(e) => onChange({ ...h, end_date: e.target.value || undefined })} className="h-8 w-[150px]" aria-label="Last day (optional)" />
        <button className="rounded p-1.5 text-muted-fg hover:bg-muted" aria-label="Remove holiday" onClick={onRemove}><Trash2 className="h-4 w-4" /></button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-4 text-[12.5px]">
        <label className="flex items-center gap-2"><Switch checked={h.recurring === "yearly"} onCheckedChange={(v) => onChange({ ...h, recurring: v ? "yearly" : undefined })} />Same date every year</label>
        <label className="flex items-center gap-2"><Switch checked={half} onCheckedChange={(v) => onChange({ ...h, hours: v ? [{ open: "09:00", close: "13:00" }] : undefined })} />Open part of the day</label>
        {half && (
          <span className="inline-flex items-center gap-1">
            <TimeInput value={h.hours![0]!.open} onChange={(v) => onChange({ ...h, hours: [{ ...h.hours![0]!, open: v }] })} label="Opens" />
            <span className="text-muted-fg">–</span>
            <TimeInput value={h.hours![0]!.close} onChange={(v) => onChange({ ...h, hours: [{ ...h.hours![0]!, close: v }] })} label="Closes" />
          </span>
        )}
        {h.estimated && <Badge tone="warning">Estimated date, check when announced</Badge>}
      </div>
    </div>
  );
}

function ImportHolidays({ tid, have, onClose, onAdd }: { tid: string; have: Holiday[]; onClose: () => void; onAdd: (h: Holiday[], timezone?: string) => void }) {
  const packs = useQuery({ queryKey: ["ivr", "holiday-packs"], queryFn: () => ivr<{ items: HolidayPack[] }>(tid, "holiday-packs"), staleTime: Infinity });
  const thisYear = new Date().getFullYear();
  const [country, setCountry] = useState("");
  // From October on, next year's list is the useful one.
  const [year, setYear] = useState(String(new Date().getMonth() >= 9 ? thisYear + 1 : thisYear));
  const list = useQuery({
    queryKey: ["ivr", "holiday-packs", country, year],
    enabled: !!country,
    queryFn: () => ivr<{ items: Holiday[] }>(tid, `holiday-packs/${country}?year=${year}`),
  });
  const known = new Set(have.map((h) => `${h.date}|${h.name.toLowerCase()}`));
  const fresh = (list.data?.items ?? []).filter((h) => !known.has(`${h.date}|${h.name.toLowerCase()}`));
  const [skip, setSkip] = useState<Set<string>>(new Set());
  useEffect(() => {
    setSkip(new Set());
  }, [country, year]);
  const chosen = fresh.filter((h) => !skip.has(`${h.date}|${h.name}`));
  const pack = packs.data?.items.find((p) => p.country === country);
  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title="Add public holidays"
      description="Fixed dates are exact. Dates that follow the moon (Eid, Ramadan) are estimates: check them when they are announced."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={!chosen.length} onClick={() => onAdd(chosen, pack?.timezone)}>Add {chosen.length || ""}</Button></>}
    >
      <div className="space-y-4">
        <div className="grid grid-cols-[1fr_120px] gap-2">
          <Select value={country} onValueChange={setCountry} placeholder="Country" options={(packs.data?.items ?? []).map((p) => ({ value: p.country, label: p.name }))} />
          <Select value={year} onValueChange={setYear} options={[thisYear, thisYear + 1].map((y) => ({ value: String(y), label: String(y) }))} />
        </div>
        {list.isLoading && country && <Skeleton className="h-32" />}
        {list.data && (
          fresh.length ? (
            <ul className="max-h-80 space-y-1 overflow-y-auto scroll-thin">
              {fresh.map((h) => {
                const k = `${h.date}|${h.name}`;
                return (
                  <li key={k}>
                    <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-subtle">
                      <input type="checkbox" checked={!skip.has(k)} onChange={(e) => setSkip((s) => { const n = new Set(s); if (e.target.checked) n.delete(k); else n.add(k); return n; })} />
                      <span className="flex-1">{h.name}{h.estimated && <span className="ml-1.5 text-[11.5px] text-warning">estimated</span>}</span>
                      <span className="font-mono text-[12px] text-muted-fg">{h.date}{h.end_date && h.end_date !== h.date ? ` to ${h.end_date}` : ""}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-[13px] text-muted-fg">All of these are in the schedule already.</p>
          )
        )}
      </div>
    </Dialog>
  );
}


