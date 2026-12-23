import { fromServer } from "@/i18n";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FlaskConical, Plus, Trash2 } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { ivr, type ScheduleRecord } from "@/lib/ivr";
import { useServiceAvailable } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const DAYS: Day[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABEL: Record<Day, string> = { sun: "Sun", mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat" };
export interface HoursWindow { days: Day[]; open: string; close: string }
export interface HoursSettings {
  hours_mode: "none" | "company" | "own"; schedule_id: string | null; own_hours: HoursWindow[]; own_timezone: string | null;
  after_hours_status: "away" | "dnd" | "out_of_office"; block_outbound_after_hours: boolean;
}

/** Office hours for the extension: none, the company's business hours, or its own. */
export function OfficeHoursCard<T extends HoursSettings>({ tid, s, setS, fieldErr }: { tid: string; s: T; setS: (s: T) => void; fieldErr: (f: string) => string | undefined }) {
  const hasIvr = useServiceAvailable("ivr-studio");
  const schedules = useQuery({ queryKey: ["ivr", tid, "schedules"], queryFn: () => ivr<{ items: ScheduleRecord[] }>(tid, "schedules"), enabled: hasIvr });
  const set = (p: Partial<HoursSettings>) => setS({ ...s, ...p });
  const windows = s.own_hours;
  const setWin = (i: number, w: Partial<HoursWindow>) => set({ own_hours: windows.map((x, j) => (j === i ? { ...x, ...w } : x)) });
  return (
    <Card>
      <CardHeader title="Office hours" description="Outside these hours calls follow the status you pick below, unless a status set by hand or in team chat says otherwise." />
      <CardBody className="space-y-4">
        <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Office hours">
          {([["none", "Always available"], ["company", "Company business hours"], ["own", "Own working hours"]] as const).map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={s.hours_mode === k} onClick={() => set({ hours_mode: k, ...(k === "own" && !windows.length ? { own_hours: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }] } : {}) })}
              className={cn("rounded-md px-3 py-1.5 text-[13px] font-medium", s.hours_mode === k ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
              {label}
            </button>
          ))}
        </div>

        {s.hours_mode === "company" && (
          <Field label="Business hours" htmlFor="h-sched" error={fieldErr("schedule_id")} hint="Holidays and the open/closed switch on Business hours apply too">
            {schedules.data?.items.length ? (
              <Select id="h-sched" value={s.schedule_id ?? ""} placeholder="Pick business hours" onValueChange={(v) => set({ schedule_id: v })}
                options={schedules.data.items.map((x) => ({ value: x.id, label: `${x.name} · ${x.timezone}` }))} />
            ) : <p className="text-[13px] text-muted-fg">{hasIvr ? "No business hours yet. Create them under Business hours." : "Business hours are not available on this system."}</p>}
          </Field>
        )}

        {s.hours_mode === "own" && (
          <div className="space-y-3">
            {windows.map((w, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <div className="flex gap-1">
                  {DAYS.map((d) => {
                    const on = w.days.includes(d);
                    return (
                      <button key={d} type="button" aria-pressed={on} onClick={() => setWin(i, { days: on ? w.days.filter((x) => x !== d) : [...w.days, d] })}
                        className={cn("h-8 w-11 rounded-md border text-[12.5px] font-medium", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg")}>
                        {DAY_LABEL[d]}
                      </button>
                    );
                  })}
                </div>
                <Input type="time" className="w-32" value={w.open} onChange={(e) => setWin(i, { open: e.target.value })} aria-label="Opens" />
                <span className="text-muted-fg">to</span>
                <Input type="time" className="w-32" value={w.close} onChange={(e) => setWin(i, { close: e.target.value })} aria-label="Closes" />
                <Button variant="ghost" size="iconSm" aria-label="Remove hours" onClick={() => set({ own_hours: windows.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <Button variant="secondary" size="sm" onClick={() => set({ own_hours: [...windows, { days: ["sun", "mon", "tue", "wed", "thu"], open: "13:00", close: "17:00" }] })}><Plus className="h-3.5 w-3.5" />Add hours (e.g. after a lunch break)</Button>
            {fieldErr("own_hours") && <p className="text-[12.5px] text-danger">{fieldErr("own_hours")}</p>}
            <Field label="Time zone" htmlFor="h-tz" error={fieldErr("own_timezone")} hint="Empty = the user's time zone">
              <Input id="h-tz" className="max-w-xs" value={s.own_timezone ?? ""} placeholder="Asia/Riyadh" onChange={(e) => set({ own_timezone: e.target.value || null })} />
            </Field>
          </div>
        )}

        {s.hours_mode !== "none" && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Status outside office hours" htmlFor="h-after">
              <Select id="h-after" value={s.after_hours_status} onValueChange={(v) => set({ after_hours_status: v as HoursSettings["after_hours_status"] })}
                options={[{ value: "out_of_office", label: "Out of office" }, { value: "away", label: "Away" }, { value: "dnd", label: "Do not disturb" }]} />
            </Field>
            <label className="flex items-start justify-between gap-4 pt-6">
              <span><span className="block text-[13.5px] font-medium">Block outside calls after hours</span><span className="block text-[12.5px] text-muted-fg">Internal and emergency calls still work.</span></span>
              <Switch checked={s.block_outbound_after_hours} onCheckedChange={(v) => set({ block_outbound_after_hours: v })} />
            </label>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

interface Preview { status: string; reason: string; rings: boolean; ring_seconds: number; destination: { type: string; value?: string }; steps: string[]; office_hours: string | null }
const DEST: Record<string, string> = {
  voicemail: "Voicemail", extension: "Extension", mobile: "Their mobile", external: "Outside number", queue: "Queue", ivr: "IVR", busy: "Busy tone, call ends",
};

/** "Test my rules": pick who calls, when, and what happens; see where the call ends up. Uses unsaved changes. */
export function TestRulesCard({ tid, extId, draft }: { tid: string; extId: string; draft: Record<string, unknown> }) {
  const local = () => { const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };
  const [when, setWhen] = useState(local());
  const [caller, setCaller] = useState<"external" | "internal">("external");
  const [outcome, setOutcome] = useState<"no_answer" | "busy" | "offline">("no_answer");
  const [res, setRes] = useState<Preview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    setErr(null);
    try {
      setRes(await api<Preview>(`/tenants/${tid}/extensions/${extId}/settings/preview`, {
        method: "POST", body: { at: new Date(when).toISOString(), caller, outcome, settings: draft },
      }));
    } catch (e) {
      setErr(errorText(e));
    }
    setBusy(false);
  }
  return (
    <Card>
      <CardHeader title="Test the rules" description="Check where a call would go before you save. Nothing is called." />
      <CardBody className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="When" htmlFor="t-when"><Input id="t-when" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
          <Field label="Caller" htmlFor="t-caller"><Select id="t-caller" value={caller} onValueChange={(v) => setCaller(v as typeof caller)} options={[{ value: "external", label: "Outside caller" }, { value: "internal", label: "Colleague" }]} /></Field>
          <Field label="If phones ring and" htmlFor="t-out"><Select id="t-out" value={outcome} onValueChange={(v) => setOutcome(v as typeof outcome)} options={[{ value: "no_answer", label: "Nobody answers" }, { value: "busy", label: "They're on a call" }, { value: "offline", label: "Nothing signed in" }]} /></Field>
          <div className="flex items-end"><Button variant="secondary" onClick={run} loading={busy} className="w-full"><FlaskConical className="h-4 w-4" />Test</Button></div>
        </div>
        {err && <p className="text-[12.5px] text-danger">{err}</p>}
        {res && (
          <div className="rounded-xl border border-border bg-subtle/50 p-4">
            <ol className="space-y-1.5 text-[13px]">
              {res.steps.map((x, i) => <li key={i} className="flex gap-2"><span className="tabular text-muted-fg">{i + 1}.</span>{fromServer(x)}</li>)}
            </ol>
            <div className="mt-3 flex items-center gap-2 text-[13.5px] font-medium">Ends at <Badge tone="primary">{DEST[res.destination.type] ?? res.destination.type}{res.destination.value ? ` ${res.destination.value}` : ""}</Badge></div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
