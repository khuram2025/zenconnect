import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  CalendarClock, CalendarDays, CalendarPlus, Check, Clock, Copy, Download, Keyboard, Link2, Lock, MoreHorizontal, Pencil, Repeat, Trash2, Users, Video, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Avatar, EmptyState, Skeleton } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { ApiError, api, del, errorText, patch, post } from "@/lib/api";
import { duration, relative } from "@/lib/format";
import {
  LOBBY_LABEL, RECURRENCE_LABEL, inviteText, joinPath, meetingsKey, parseCode, useMeetNow, useMeetings, useMeetingsInstalled,
  type LobbyRule, type Meeting, type Recurrence,
} from "@/lib/meetings";

/**
 * The Meet section: Meet now, join with a code, schedule, upcoming meetings (today first) and past
 * meetings with who attended. Shown as its own page in the sidebar and as a tab of the Phone page.
 */
export function MeetView({ tid }: { tid: string }) {
  const installed = useMeetingsInstalled();
  const [scope, setScope] = useState<"upcoming" | "past">("upcoming");
  const list = useMeetings(tid, scope);
  const meetNow = useMeetNow(tid);
  const [schedule, setSchedule] = useState<Meeting | "new" | null>(null);
  const [details, setDetails] = useState<Meeting | null>(null);
  const [code, setCode] = useState("");
  const qc = useQueryClient();

  const join = (m: Pick<Meeting, "code">) => window.open(joinPath(m.code), "_blank");
  const joinCode = async () => {
    const c = parseCode(code);
    if (!c) {
      toast.error("Enter a meeting code like abc-defg-hij, or paste a link");
      return;
    }
    try {
      await api(`/tenants/${tid}/meetings/by-code/${c}`);
    } catch (e) {
      // Another company's meeting still opens as a guest.
      if (!(e instanceof ApiError && e.status === 404)) return toast.error(errorText(e));
    }
    join({ code: c });
    setCode("");
  };

  const groups = useMemo(() => {
    const items = list.data?.items ?? [];
    if (scope === "past") return [{ label: null as string | null, items }];
    const out = new Map<string, Meeting[]>();
    const today = new Date().toDateString();
    const tomorrow = new Date(Date.now() + 86400_000).toDateString();
    for (const m of items) {
      const when = m.status === "live" ? null : m.next_start ?? m.starts_at;
      const label = !when ? "Now" : new Date(when).toDateString() === today ? "Today" : new Date(when).toDateString() === tomorrow ? "Tomorrow"
        : new Date(when).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
      out.set(label, [...(out.get(label) ?? []), m]);
    }
    return [...out.entries()].map(([label, items]) => ({ label, items }));
  }, [list.data, scope]);

  if (installed.data && !installed.data.installed) {
    return <EmptyState icon={<Video className="h-6 w-6" />} title="Meetings are not set up yet" description="Your administrator needs to turn on the meeting server (LiveKit) for this system." />;
  }

  return (
    <div className="space-y-5" data-testid="meet-view">
      {/* actions */}
      <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-[1fr_1fr_1.3fr]">
        <button type="button" onClick={() => void meetNow()} data-testid="meet-now"
          className="group flex items-center gap-3 rounded-2xl bg-gradient-to-br from-sky-500 to-indigo-600 p-4 text-left text-white shadow-card transition hover:shadow-pop">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/20"><Video className="h-5 w-5" /></span>
          <span><span className="block text-[15px] font-semibold">Meet now</span><span className="block text-[12.5px] text-white/80">Start a video meeting and invite people</span></span>
        </button>
        <button type="button" onClick={() => setSchedule("new")} data-testid="meet-schedule"
          className="flex items-center gap-3 rounded-2xl border border-border bg-card p-4 text-left shadow-card transition hover:border-primary/40 hover:shadow-pop">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary"><CalendarPlus className="h-5 w-5" /></span>
          <span><span className="block text-[15px] font-semibold">Schedule</span><span className="block text-[12.5px] text-muted-fg">Plan a meeting and send invites</span></span>
        </button>
        <form className="flex items-center gap-2 rounded-2xl border border-border bg-card p-4 shadow-card sm:col-span-2 2xl:col-span-1" onSubmit={(e) => { e.preventDefault(); void joinCode(); }}>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-fg"><Keyboard className="h-5 w-5" /></span>
          <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Meeting code or link" aria-label="Meeting code or link" data-testid="meet-code" />
          <Button type="submit" variant="secondary" disabled={!code.trim()}>Join</Button>
        </form>
      </div>

      {/* list */}
      <div>
        <div className="mb-3 flex items-center gap-2">
          {(["upcoming", "past"] as const).map((s) => (
            <button key={s} type="button" onClick={() => setScope(s)} aria-pressed={scope === s}
              className={cn("rounded-full px-3 py-1 text-[13px] font-medium", scope === s ? "bg-fg text-bg" : "text-muted-fg hover:bg-muted")}>
              {s === "upcoming" ? "Upcoming" : "Past"}
            </button>
          ))}
        </div>
        {list.isPending ? (
          <div className="space-y-2"><Skeleton className="h-16" /><Skeleton className="h-16" /></div>
        ) : list.isError ? (
          <p className="text-[13px] text-danger">{errorText(list.error)}</p>
        ) : !list.data.items.length ? (
          <EmptyState icon={<CalendarDays className="h-6 w-6" />} title={scope === "upcoming" ? "No meetings coming up" : "No past meetings yet"}
            description={scope === "upcoming" ? "Meetings you organise or are invited to show here." : "Meetings you joined or organised show here with who attended."} />
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <section key={g.label ?? "all"}>
                {g.label && <h3 className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">{g.label}</h3>}
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" data-testid="meet-list">
                  {g.items.map((m) => (
                    <MeetingRow key={m.id} m={m} past={scope === "past"} onJoin={() => join(m)} onOpen={() => setDetails(m)} onEdit={() => setSchedule(m)}
                      onCancel={async () => {
                        try {
                          await del(`/tenants/${tid}/meetings/${m.id}`);
                          toast.success("Meeting cancelled");
                          void qc.invalidateQueries({ queryKey: meetingsKey(tid) });
                        } catch (e) {
                          toast.error(errorText(e));
                        }
                      }}
                      tid={tid} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
      {schedule && <ScheduleDialog tid={tid} meeting={schedule === "new" ? null : schedule} onClose={() => setSchedule(null)} />}
      {details && <DetailsDialog tid={tid} id={details.id} onClose={() => setDetails(null)} onJoin={() => join(details)} />}
    </div>
  );
}

function when(m: Meeting): string {
  const s = m.next_start ?? m.starts_at;
  if (m.status === "live") return "In progress";
  if (!s) return relative(m.created_at);
  const start = new Date(s);
  const end = new Date(start.getTime() + m.duration_minutes * 60_000);
  const t = (d: Date) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `${t(start)} – ${t(end)}`;
}

function MeetingRow({ m, past, onJoin, onOpen, onEdit, onCancel, tid }: { m: Meeting; past: boolean; onJoin: () => void; onOpen: () => void; onEdit: () => void; onCancel: () => void; tid: string }) {
  const start = m.next_start ?? m.starts_at;
  const soon = m.status === "live" || !start || new Date(start).getTime() - Date.now() < 10 * 60_000;
  const organizer = m.my_role === "host";
  const qc = useQueryClient();
  return (
    <li className="flex items-center gap-3 px-4 py-3 hover:bg-muted/40" data-testid="meet-row">
      <div className={cn("flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl text-[11px] font-semibold",
        m.status === "live" ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-primary/10 text-primary")}>
        {m.status === "live" ? <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" /></span>
          : start ? <><span className="leading-none">{new Date(start).toLocaleDateString(undefined, { month: "short" })}</span><span className="text-[16px] leading-tight">{new Date(start).getDate()}</span></> : <Video className="h-5 w-5" />}
      </div>
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2 truncate text-[14px] font-medium">
          {m.title}
          {m.recurrence && <Repeat className="h-3.5 w-3.5 text-muted-fg" aria-label={RECURRENCE_LABEL[m.recurrence]} />}
          {m.locked && <Lock className="h-3.5 w-3.5 text-muted-fg" aria-label="Locked" />}
          {m.status === "cancelled" && <Badge tone="danger">Cancelled</Badge>}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-[12.5px] text-muted-fg">
          <span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" />{past ? (m.ended_at ? relative(m.ended_at) : start ? new Date(start).toLocaleString() : relative(m.created_at)) : when(m)}</span>
          <span>· {organizer ? "You organise" : `By ${m.organizer?.name ?? "someone"}`}</span>
          {!!m.invitee_count && <span className="inline-flex items-center gap-1">· <Users className="h-3 w-3" />{m.invitee_count + 1}</span>}
          {past && m.attended !== undefined && <span>· {m.attended} joined</span>}
          {m.response && m.response !== "none" && !organizer && <span>· {m.response === "accepted" ? "Going" : m.response === "declined" ? "Not going" : "Maybe"}</span>}
        </span>
      </button>
      {!past && m.status !== "cancelled" && (
        <Button size="sm" variant={soon ? "primary" : "secondary"} onClick={onJoin} data-testid="meet-row-join"><Video className="h-4 w-4" />Join</Button>
      )}
      <Menu>
        <MenuTrigger asChild>
          <button type="button" aria-label={`More for ${m.title}`} className="flex h-8 w-8 items-center justify-center rounded-full text-muted-fg hover:bg-muted"><MoreHorizontal className="h-4 w-4" /></button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem icon={<Link2 className="h-4 w-4" />} onSelect={() => { void navigator.clipboard?.writeText(m.join_url); toast.success("Link copied"); }}>Copy link</MenuItem>
          <MenuItem icon={<Download className="h-4 w-4" />} onSelect={() => { window.location.href = `/api/v1/tenants/${tid}/meetings/${m.id}/invite.ics`; }}>Add to calendar (.ics)</MenuItem>
          {!organizer && !past && (
            <>
              <MenuSeparator />
              {(["accepted", "tentative", "declined"] as const).map((r) => (
                <MenuItem key={r} icon={m.response === r ? <Check className="h-4 w-4" /> : <span className="w-4" />}
                  onSelect={() => void post(`/tenants/${tid}/meetings/${m.id}/respond`, { response: r }).then(() => qc.invalidateQueries({ queryKey: meetingsKey(tid) })).catch((e) => toast.error(errorText(e)))}>
                  {r === "accepted" ? "Going" : r === "tentative" ? "Maybe" : "Not going"}
                </MenuItem>
              ))}
            </>
          )}
          {(organizer || m.my_role === "cohost") && !past && m.status !== "cancelled" && (
            <>
              <MenuSeparator />
              <MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={onEdit}>Edit</MenuItem>
              {organizer && <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={onCancel}>Cancel meeting</MenuItem>}
            </>
          )}
        </MenuContent>
      </Menu>
    </li>
  );
}

function DetailsDialog({ tid, id, onClose, onJoin }: { tid: string; id: string; onClose: () => void; onJoin: () => void }) {
  const [m, setM] = useState<Meeting | null>(null);
  useEffect(() => {
    void api<Meeting>(`/tenants/${tid}/meetings/${id}`).then(setM).catch((e) => toast.error(errorText(e)));
  }, [tid, id]);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={m?.title ?? "Meeting"} wide>
      {!m ? <Skeleton className="h-40" /> : (
        <div className="space-y-4 text-[13.5px]" data-testid="meet-details">
          <div className="flex flex-wrap items-center gap-2">
            {m.status === "live" ? <Badge tone="success">In progress</Badge> : m.status === "ended" ? <Badge>Ended</Badge> : m.status === "cancelled" ? <Badge tone="danger">Cancelled</Badge> : <Badge tone="info">Scheduled</Badge>}
            {(m.next_start ?? m.starts_at) && <span className="inline-flex items-center gap-1 text-muted-fg"><CalendarClock className="h-4 w-4" />{new Date(m.next_start ?? m.starts_at!).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })} · {m.duration_minutes} min</span>}
            {m.recurrence && <span className="inline-flex items-center gap-1 text-muted-fg"><Repeat className="h-4 w-4" />{RECURRENCE_LABEL[m.recurrence]}</span>}
          </div>
          {m.description && <p className="whitespace-pre-wrap">{m.description}</p>}
          <div className="rounded-xl bg-muted/60 p-3">
            <div className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{m.join_url}</span>
              <Button size="sm" variant="ghost" onClick={() => { void navigator.clipboard?.writeText(inviteText(m)); toast.success("Invitation copied"); }}><Copy className="h-3.5 w-3.5" />Copy invitation</Button></div>
            <div className="mt-1 text-[12.5px] text-muted-fg">Code <span className="font-mono">{m.code_display}</span>{m.passcode && m.passcode !== "required" && <> · Passcode <span className="font-mono">{m.passcode}</span></>} · {LOBBY_LABEL[m.lobby]}</div>
          </div>
          {!!m.invitees?.length && (
            <div>
              <h4 className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">Invited</h4>
              <ul className="grid gap-1 sm:grid-cols-2">
                {m.invitees.map((i) => (
                  <li key={i.id} className="flex items-center gap-2"><Avatar name={i.name} size={24} /><span className="truncate">{i.name}</span>
                    {i.role === "cohost" && <Badge>Co-host</Badge>}
                    <span className="ml-auto text-[12px] text-muted-fg">{i.response === "accepted" ? "Going" : i.response === "declined" ? "Not going" : i.response === "tentative" ? "Maybe" : ""}</span></li>
                ))}
              </ul>
            </div>
          )}
          {!!m.attendance?.length && (
            <div>
              <h4 className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">Attendance</h4>
              <ul className="space-y-1" data-testid="meet-attendance">
                {m.attendance.map((a) => (
                  <li key={a.identity} className="flex items-center gap-2"><Avatar name={a.name} size={24} /><span className="truncate">{a.name}</span>{a.guest && <Badge>Guest</Badge>}
                    <span className="ml-auto text-[12px] text-muted-fg">{new Date(a.joined_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · {a.present ? "in the meeting" : duration(a.seconds)}</span></li>
                ))}
              </ul>
            </div>
          )}
          {m.status !== "cancelled" && <div className="flex justify-end"><Button onClick={onJoin}><Video className="h-4 w-4" />Join</Button></div>}
        </div>
      )}
    </Dialog>
  );
}

interface Person { user_id: string | null; name: string; extension: string; is_me: boolean }
type InviteeDraft = { user_id: string; name: string; role: "cohost" | "attendee" } | { email: string; name?: string; role: "cohost" | "attendee" };

const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
function nextSlot() {
  const d = new Date(Date.now() + 30 * 60_000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return d;
}

export function ScheduleDialog({ tid, meeting, onClose, preset }: { tid: string; meeting: Meeting | null; onClose: () => void; preset?: InviteeDraft[] }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(meeting?.title ?? "");
  const [start, setStart] = useState(localInput(meeting?.starts_at ? new Date(meeting.starts_at) : nextSlot()));
  const [dur, setDur] = useState(meeting?.duration_minutes ?? 30);
  const [rec, setRec] = useState<Recurrence | "">(meeting?.recurrence ?? "");
  const [until, setUntil] = useState(meeting?.recurrence_until ?? "");
  const [desc, setDesc] = useState(meeting?.description ?? "");
  const [lobby, setLobby] = useState<LobbyRule>(meeting?.lobby ?? "guests");
  const [guests, setGuests] = useState(meeting?.allow_guests ?? true);
  const [usePass, setUsePass] = useState(!!meeting?.passcode);
  const [muteEntry, setMuteEntry] = useState(meeting?.mute_on_entry ?? false);
  const [chat, setChat] = useState(meeting?.chat_enabled ?? true);
  const [share, setShare] = useState(meeting?.attendees_can_share ?? true);
  const [invitees, setInvitees] = useState<InviteeDraft[]>(preset ?? []);
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Meeting | null>(null);

  useEffect(() => {
    if (!meeting) return;
    void api<Meeting>(`/tenants/${tid}/meetings/${meeting.id}`).then((m) =>
      setInvitees((m.invitees ?? []).map((i) => (i.user_id ? { user_id: i.user_id, name: i.name, role: i.role } : { email: i.email!, name: i.name, role: i.role }))));
  }, [tid, meeting]);
  useEffect(() => {
    if (!q.trim() || q.includes("@")) {
      setPeople([]);
      return;
    }
    const t = setTimeout(() => {
      void api<{ items: Person[] }>(`/tenants/${tid}/directory?q=${encodeURIComponent(q)}&limit=8`).then((r) => setPeople(r.items.filter((p) => p.user_id && !p.is_me))).catch(() => setPeople([]));
    }, 150);
    return () => clearTimeout(t);
  }, [q, tid]);

  const addEmail = () => {
    const e = q.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return;
    if (!invitees.some((i) => "email" in i && i.email === e)) setInvitees([...invitees, { email: e, role: "attendee" }]);
    setQ("");
  };

  const save = async () => {
    setBusy(true);
    setErr({});
    const body = {
      title: title.trim() || "Meeting",
      starts_at: new Date(start).toISOString(),
      duration_minutes: dur,
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      recurrence: rec || null,
      recurrence_until: rec && until ? until : null,
      description: desc.trim() || null,
      lobby,
      allow_guests: guests,
      passcode: usePass ? (meeting?.passcode && meeting.passcode !== "required" ? meeting.passcode : true) : null,
      mute_on_entry: muteEntry,
      chat_enabled: chat,
      attendees_can_share: share,
      invitees: invitees.map((i) => ("user_id" in i ? { user_id: i.user_id, role: i.role } : { email: i.email, ...(i.name ? { name: i.name } : {}), role: i.role })),
    };
    try {
      const m = meeting ? await patch<Meeting>(`/tenants/${tid}/meetings/${meeting.id}`, body) : await post<Meeting>(`/tenants/${tid}/meetings`, { kind: "scheduled", ...body });
      void qc.invalidateQueries({ queryKey: meetingsKey(tid) });
      setDone(m);
    } catch (e) {
      if (e instanceof ApiError && e.errors.length) setErr(Object.fromEntries(e.errors.map((x) => [x.field, x.message])));
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Dialog open onOpenChange={(v) => !v && onClose()} title={meeting ? "Meeting updated" : "Meeting scheduled"} description="Share the invitation with anyone outside ZenConnect. Colleagues you invited see it in Meet.">
        <pre className="whitespace-pre-wrap rounded-xl bg-muted p-3 font-sans text-[13px]" data-testid="meet-invite-text">{inviteText(done)}</pre>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => { window.location.href = `/api/v1/tenants/${tid}/meetings/${done.id}/invite.ics`; }}><Download className="h-4 w-4" />Calendar file</Button>
          <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(inviteText(done)); toast.success("Invitation copied"); }}><Copy className="h-4 w-4" />Copy invitation</Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={meeting ? "Edit meeting" : "Schedule a meeting"} wide
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => void save()} loading={busy} data-testid="schedule-save">{meeting ? "Save" : "Schedule"}</Button></>}>
      <div className="space-y-4" data-testid="schedule-dialog">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a title" aria-label="Title" maxLength={120} className="h-11 text-[16px] font-medium" data-testid="schedule-title" autoFocus />
        <div className="grid gap-3 sm:grid-cols-[1fr_140px]">
          <label className="text-[13px]"><span className="mb-1 block font-medium">Starts</span>
            <Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} data-testid="schedule-start" />
            {err.starts_at && <span className="text-[12px] text-danger">{err.starts_at}</span>}
          </label>
          <label className="text-[13px]"><span className="mb-1 block font-medium">Length</span>
            <select value={dur} onChange={(e) => setDur(Number(e.target.value))} className="h-9 w-full rounded-lg border border-input bg-card px-2 text-[13.5px]">
              {[15, 30, 45, 60, 90, 120, 180, 240].map((d) => <option key={d} value={d}>{d < 60 ? `${d} min` : `${d / 60} h${d % 60 ? ` ${d % 60} min` : ""}`}</option>)}
            </select>
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-[13px]"><span className="mb-1 block font-medium">Repeat</span>
            <select value={rec} onChange={(e) => setRec(e.target.value as Recurrence | "")} className="h-9 w-full rounded-lg border border-input bg-card px-2 text-[13.5px]" data-testid="schedule-repeat">
              <option value="">Does not repeat</option>
              {(Object.keys(RECURRENCE_LABEL) as Recurrence[]).map((r) => <option key={r} value={r}>{RECURRENCE_LABEL[r]}</option>)}
            </select>
          </label>
          {rec && <label className="text-[13px]"><span className="mb-1 block font-medium">Until (optional)</span><Input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></label>}
        </div>
        <div>
          <span className="mb-1 block text-[13px] font-medium">People</span>
          <div className="relative">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, extension or e-mail address" aria-label="Invite people" data-testid="schedule-people"
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (people[0]) { const p = people[0]; setInvitees([...invitees.filter((i) => !("user_id" in i && i.user_id === p.user_id)), { user_id: p.user_id!, name: p.name, role: "attendee" }]); setQ(""); } else addEmail(); } }} />
            {(people.length > 0 || q.includes("@")) && (
              <ul className="absolute z-10 mt-1 w-full overflow-hidden rounded-xl border border-border bg-card shadow-pop">
                {people.map((p) => (
                  <li key={p.user_id}><button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-muted"
                    onClick={() => { setInvitees([...invitees.filter((i) => !("user_id" in i && i.user_id === p.user_id)), { user_id: p.user_id!, name: p.name, role: "attendee" }]); setQ(""); }}>
                    <Avatar name={p.name} size={24} />{p.name}<span className="ml-auto font-mono text-[12px] text-muted-fg">{p.extension}</span></button></li>
                ))}
                {q.includes("@") && <li><button type="button" className="w-full px-3 py-2 text-left text-[13px] hover:bg-muted" onClick={addEmail}>Invite {q.trim()} as a guest</button></li>}
              </ul>
            )}
          </div>
          {invitees.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5" data-testid="schedule-invitees">
              {invitees.map((i, n) => (
                <li key={"user_id" in i ? i.user_id : i.email} className="inline-flex items-center gap-1.5 rounded-full bg-muted py-1 pl-1 pr-2 text-[12.5px]">
                  <Avatar name={i.name ?? ("email" in i ? i.email : "?")} size={20} />{i.name ?? ("email" in i ? i.email : "")}
                  <button type="button" className={cn("rounded px-1 text-[11px]", i.role === "cohost" ? "bg-primary text-primary-fg" : "text-muted-fg hover:bg-card")}
                    onClick={() => setInvitees(invitees.map((x, k) => (k === n ? { ...x, role: x.role === "cohost" ? "attendee" : "cohost" } : x)))} title="Co-hosts can admit people, mute and remove">
                    {i.role === "cohost" ? "Co-host" : "Make co-host"}
                  </button>
                  <button type="button" aria-label="Remove" onClick={() => setInvitees(invitees.filter((_, k) => k !== n))}><X className="h-3.5 w-3.5" /></button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <Textarea value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Agenda or notes (optional)" rows={3} maxLength={4000} aria-label="Description" />
        <details className="rounded-xl border border-border p-3">
          <summary className="cursor-pointer text-[13px] font-medium">Meeting options</summary>
          <div className="mt-3 space-y-3 text-[13px]">
            <label className="block"><span className="mb-1 block">Who waits in the lobby</span>
              <select value={lobby} onChange={(e) => setLobby(e.target.value as LobbyRule)} className="h-9 w-full rounded-lg border border-input bg-card px-2">
                {(Object.keys(LOBBY_LABEL) as LobbyRule[]).map((l) => <option key={l} value={l}>{LOBBY_LABEL[l]}</option>)}
              </select>
            </label>
            {([["Guests without an account can join with the link", guests, setGuests], ["Guests need a passcode", usePass, setUsePass], ["Mute people when they join", muteEntry, setMuteEntry],
              ["Meeting chat", chat, setChat], ["Attendees can share their screen", share, setShare]] as const).map(([label, v, set]) => (
              <label key={label} className="flex items-center justify-between gap-3"><span>{label}</span><Switch checked={v} onCheckedChange={set} /></label>
            ))}
          </div>
        </details>
      </div>
    </Dialog>
  );
}
