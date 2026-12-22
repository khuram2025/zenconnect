import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fe } from "@/components/admin";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { errorText } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  ACTIVITY_LABEL, clock, dayLabel, daysFrom, hoursText, minutesBetween, minutesOf, plusMinutes, workforce,
  type Activity, type ActivityKind, type PlannedShift, type ShiftInput, type Template, type WorkforceAgent,
} from "@/lib/workforce";
import { ymd } from "@/lib/zone";

const KINDS = Object.entries(ACTIVITY_LABEL).map(([value, label]) => ({ value, label }));

export interface Times { start: string; end: string; activities: Activity[] }
export const timesOf = (t: { start: string; minutes: number; activities: Activity[] }): Times => ({ start: t.start, end: plusMinutes(t.start, t.minutes), activities: t.activities });
const inputOf = (t: Times): Omit<ShiftInput, "note"> => ({ start: t.start, minutes: minutesBetween(t.start, t.end), activities: [...t.activities].sort((a, b) => a.offset - b.offset) });
const ready = (t: Times) => /^\d\d:\d\d$/.test(t.start) && /^\d\d:\d\d$/.test(t.end) && t.start !== t.end;

/** Start, end and the breaks and meetings in between. Breaks move along when the start changes. */
export function ShiftTimes({ value, onChange, error }: { value: Times; onChange: (v: Times) => void; error?: unknown }) {
  const minutes = ready(value) ? minutesBetween(value.start, value.end) : 0;
  const put = (i: number, a: Partial<Activity>) => onChange({ ...value, activities: value.activities.map((x, j) => (j === i ? { ...x, ...a } : x)) });
  const last = value.activities.reduce((n, a) => Math.max(n, a.offset + a.minutes), 0);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Start" htmlFor="shift-start" error={fe(error, "start")}><Input id="shift-start" type="time" value={value.start} onChange={(e) => onChange({ ...value, start: e.target.value })} /></Field>
        <Field label="End" htmlFor="shift-end" error={fe(error, "minutes")}
          hint={minutes ? `${hoursText(minutes)}${value.end < value.start ? ", ends the next day" : ""}` : undefined}>
          <Input id="shift-end" type="time" value={value.end} onChange={(e) => onChange({ ...value, end: e.target.value })} />
        </Field>
      </div>
      <fieldset>
        <legend className="text-[13px] font-medium">Breaks and meetings</legend>
        {value.activities.length === 0 && <p className="mt-1 text-[12.5px] text-muted-fg">None. The agent is on queue for the whole shift.</p>}
        <ul className="mt-2 space-y-2">
          {value.activities.map((a, i) => (
            <li key={i} className="flex flex-wrap items-center gap-2">
              <div className="w-32"><Select label="Kind" value={a.kind} onValueChange={(v) => put(i, { kind: v as ActivityKind })} options={KINDS} /></div>
              <Input type="time" aria-label={`${ACTIVITY_LABEL[a.kind]} starts at`} className="w-32" value={plusMinutes(value.start || "00:00", a.offset)}
                onChange={(e) => e.target.value && put(i, { offset: minutesBetween(value.start || "00:00", e.target.value) })} />
              <div className="flex items-center gap-1.5">
                <Input type="number" min={5} max={480} step={5} aria-label={`${ACTIVITY_LABEL[a.kind]} minutes`} className="w-20" value={a.minutes || ""}
                  onChange={(e) => put(i, { minutes: Number(e.target.value) })} />
                <span className="text-[12.5px] text-muted-fg">min</span>
              </div>
              <Button type="button" size="iconSm" variant="ghost" aria-label={`Remove ${ACTIVITY_LABEL[a.kind].toLowerCase()}`} onClick={() => onChange({ ...value, activities: value.activities.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" /></Button>
            </li>
          ))}
        </ul>
        {fe(error, "activities") && <p className="mt-1.5 text-[12.5px] text-danger">{fe(error, "activities")}</p>}
        <Button type="button" size="sm" variant="secondary" className="mt-2" disabled={value.activities.length >= 12}
          onClick={() => onChange({ ...value, activities: [...value.activities, { kind: "break", offset: Math.min(last + 120, Math.max(0, minutes - 15)), minutes: 15 }] })}>
          <Plus className="h-3.5 w-3.5" />Add break
        </Button>
      </fieldset>
    </div>
  );
}

/** New shifts (for some agents on some days), or one shift to change. */
export type ShiftTarget = { kind: "new"; agent: string | null; day: string | null } | { kind: "edit"; shift: PlannedShift };

export function ShiftDialog({ tid, target, week, agents, templates, onClose }: {
  tid: string; target: ShiftTarget; week: string; agents: WorkforceAgent[]; templates: Template[]; onClose: () => void;
}) {
  const qc = useQueryClient();
  const old = target.kind === "edit" ? target.shift : null;
  const first = templates[0];
  const [template, setTemplate] = useState(old || !first ? "" : first.id);
  const [times, setTimes] = useState<Times>(old ? timesOf({ start: clock(old.starts_at), minutes: minutesOf(old), activities: old.activities }) : first ? timesOf(first) : { start: "09:00", end: "17:00", activities: [] });
  const [who, setWho] = useState<string[]>(old ? [old.agent_id] : target.kind === "new" && target.agent ? [target.agent] : []);
  const [days, setDays] = useState<string[]>(old ? [ymd(old.starts_at)] : target.kind === "new" && target.day ? [target.day] : []);
  const [note, setNote] = useState(old?.note ?? "");
  const done = () => { void qc.invalidateQueries({ queryKey: ["workforce", tid] }); onClose(); };
  const body = () => ({ ...inputOf(times), note: note.trim() || null });
  const save = useMutation({
    mutationFn: async () => {
      if (old) { await workforce.editShift(tid, old.id, { ...body(), agent_id: who[0]!, date: days[0]! }); return null; }
      return workforce.addShifts(tid, { ...body(), agent_ids: who, dates: days });
    },
    onSuccess: (r) => {
      if (!r) toast.success("Shift changed. Publish the week to show it to the agent.");
      else {
        const left = r.skipped.length;
        const words = `${r.created} ${r.created === 1 ? "shift" : "shifts"} added`;
        if (left) toast.warning(`${words}. ${left} left out: the agent already works or has time off then.`);
        else toast.success(`${words}. Publish the week to show ${r.created === 1 ? "it" : "them"} to the agents.`);
      }
      done();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: () => workforce.deleteShift(tid, old!.id),
    onSuccess: () => { toast.success("Shift removed from the plan"); done(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const enabled = agents.filter((a) => a.enabled || a.id === old?.agent_id);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={old ? "Change shift" : "Add shifts"}
      description={old ? "Agents see the change after you publish the week." : "The same shift for every agent and day you pick. Agents see it after you publish the week."}
      footer={
        <>
          {old && <Button variant="outlineDanger" className="mr-auto" loading={remove.isPending} onClick={() => remove.mutate()}>Delete shift</Button>}
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={save.isPending} disabled={!who.length || !days.length || !ready(times)} onClick={() => save.mutate()}>{old ? "Save" : `Add ${who.length * days.length || ""} ${who.length * days.length === 1 ? "shift" : "shifts"}`.replace("  ", " ")}</Button>
        </>
      }>
      <div className="space-y-5">
        {templates.length > 0 && (
          <Field label="Shift template" htmlFor="shift-template" hint="Fills in the times and breaks below. You can still change them here.">
            <Select id="shift-template" value={template} placeholder="No template" options={templates.map((t) => ({ value: t.id, label: `${t.name} (${t.start}–${plusMinutes(t.start, t.minutes)})` }))}
              onValueChange={(v) => { setTemplate(v); const t = templates.find((x) => x.id === v); if (t) setTimes(timesOf(t)); }} />
          </Field>
        )}
        <ShiftTimes value={times} onChange={(v) => { setTimes(v); setTemplate(""); }} error={save.error} />
        {old ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Agent" htmlFor="shift-agent"><Select id="shift-agent" value={who[0]!} onValueChange={(v) => setWho([v])} options={enabled.map((a) => ({ value: a.id, label: a.name }))} /></Field>
            <Field label="Day" htmlFor="shift-day"><Input id="shift-day" type="date" value={days[0]} onChange={(e) => setDays(e.target.value ? [e.target.value] : [])} /></Field>
          </div>
        ) : (
          <>
            <fieldset>
              <legend className="mb-2 text-[13px] font-medium">Days</legend>
              <div className="flex flex-wrap gap-1.5">
                {daysFrom(week, 7).map((d) => <Toggle key={d} on={days.includes(d)} onClick={() => setDays((x) => toggle(x, d))}>{dayLabel(d)}</Toggle>)}
              </div>
            </fieldset>
            <fieldset>
              <legend className="mb-2 flex w-full items-center justify-between text-[13px] font-medium">
                <span>Agents</span>
                <button type="button" className="text-[12.5px] font-medium text-primary hover:underline" onClick={() => setWho(who.length === enabled.length ? [] : enabled.map((a) => a.id))}>{who.length === enabled.length ? "Clear" : "Everyone"}</button>
              </legend>
              <div className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto scroll-thin" tabIndex={0} role="group" aria-label="Agents to schedule">
                {enabled.map((a) => <Toggle key={a.id} on={who.includes(a.id)} onClick={() => setWho((x) => toggle(x, a.id))}>{a.name}</Toggle>)}
              </div>
            </fieldset>
          </>
        )}
        <Field label="Note for the agent (optional)" htmlFor="shift-note" error={fe(save.error, "note")}><Input id="shift-note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

function Toggle({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}
      className={cn("rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors", on ? "border-primary bg-primary text-primary-fg" : "border-border bg-card hover:bg-muted")}>
      {children}
    </button>
  );
}

/** The company's usual shifts, to pick from when adding shifts. */
export function TemplatesDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["workforce", tid, "templates"], queryFn: () => workforce.templates(tid) });
  const [edit, setEdit] = useState<{ id: string | null; name: string; times: Times } | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["workforce", tid, "templates"] });
  const save = useMutation({
    mutationFn: () => workforce.saveTemplate(tid, edit!.id, { name: edit!.name.trim(), ...inputOf(edit!.times) }),
    onSuccess: () => { toast.success("Template saved"); setEdit(null); void refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({ mutationFn: (id: string) => workforce.deleteTemplate(tid, id), onSuccess: () => { toast.success("Template deleted"); void refresh(); }, onError: (e) => toast.error(errorText(e)) });
  const items = list.data?.items ?? [];
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title="Shift templates" description="Your usual shifts with their breaks. Changing a template does not change shifts already in the plan."
      footer={edit ? <><Button variant="secondary" onClick={() => setEdit(null)}>Back</Button><Button loading={save.isPending} disabled={!edit.name.trim() || !ready(edit.times)} onClick={() => save.mutate()}>Save template</Button></>
        : <><Button variant="secondary" onClick={onClose}>Close</Button><Button onClick={() => { save.reset(); setEdit({ id: null, name: "", times: { start: "09:00", end: "17:00", activities: [{ kind: "break", offset: 120, minutes: 15 }, { kind: "lunch", offset: 240, minutes: 30 }] } }); }}><Plus className="h-4 w-4" />New template</Button></>}>
      {edit ? (
        <div className="space-y-4">
          <Field label="Name" htmlFor="template-name" error={fe(save.error, "name")}><Input id="template-name" autoFocus maxLength={60} placeholder="Early shift" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
          <ShiftTimes value={edit.times} onChange={(times) => setEdit({ ...edit, times })} error={save.error} />
        </div>
      ) : items.length === 0 ? (
        <p className="text-[13px] text-muted-fg">{list.isLoading ? "Loading…" : "No templates yet. Add your usual shifts once, then pick them when you plan a week."}</p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((t) => (
            <li key={t.id} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13.5px] font-medium">{t.name}</p>
                <p className="text-[12.5px] text-muted-fg">{t.start}–{plusMinutes(t.start, t.minutes)} · {t.activities.length ? t.activities.map((a) => `${ACTIVITY_LABEL[a.kind].toLowerCase()} ${plusMinutes(t.start, a.offset)}`).join(", ") : "no breaks"}</p>
              </div>
              <Button size="sm" variant="secondary" aria-label={`Change ${t.name}`} onClick={() => { save.reset(); setEdit({ id: t.id, name: t.name, times: timesOf(t) }); }}>Change</Button>
              <Button size="iconSm" variant="ghost" aria-label={`Delete ${t.name}`} onClick={() => remove.mutate(t.id)}><Trash2 className="h-4 w-4" /></Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
