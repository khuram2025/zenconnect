import { useEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, ChevronDown, Clock, Phone, PhoneIncoming, Pause, X } from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import { api, errorText } from "@/lib/api";
import { awayReason, presenceStatus } from "@/lib/presence-status";
import { collab, collabKey, useCollab, useCollabMe, usePresence, type Availability, type CollabMe, type PickedStatus, type Presence } from "@/lib/collab";

export const AVAILABILITY_LABEL: Record<Availability, string> = {
  available: "Available",
  busy: "Busy",
  dnd: "Do not disturb",
  away: "Away",
  offline: "Offline",
};

const DOT: Record<Availability, string> = {
  available: "bg-emerald-500",
  busy: "bg-rose-500",
  dnd: "bg-rose-600",
  away: "bg-amber-400",
  offline: "bg-card ring-[1.5px] ring-inset ring-slate-400",
};

/** The coloured presence dot. DND shows a white bar; offline is a hollow ring. */
export function PresenceDot({ availability, size = 10, className, pulse }: { availability: Availability | null | undefined; size?: number; className?: string; pulse?: boolean }) {
  const a = availability ?? "offline";
  return (
    <span className={cn("relative inline-flex shrink-0 items-center justify-center rounded-full", DOT[a], className)} style={{ width: size, height: size }} aria-hidden>
      {a === "dnd" && <span className="h-[2px] w-[55%] rounded bg-white" />}
      {pulse && <span className={cn("absolute inset-0 animate-ping rounded-full opacity-60", DOT[a])} />}
    </span>
  );
}

/** Avatar with the person's live presence dot. */
export function PresenceAvatar({ userId, name, size = 32, className, presence }: { userId: string | null | undefined; name: string; size?: number; className?: string; presence?: Presence | null }) {
  const live = usePresence(userId);
  const p = presence ?? live;
  const dot = Math.max(9, Math.round(size * 0.32));
  return (
    <span className={cn("relative inline-flex shrink-0", className)} style={{ width: size, height: size }}>
      <Avatar name={name} size={size} />
      {userId && (
        <span className="absolute -bottom-0.5 -right-0.5 flex rounded-full bg-card p-[2px]" title={p ? presenceText(p) : "Offline"}>
          <PresenceDot availability={p?.availability} size={dot} pulse={p?.activity === "ringing"} />
        </span>
      )}
    </span>
  );
}

export function presenceText(p: Presence) {
  const { en } = presenceStatus(p);
  return p.message ? `${en} · ${p.message_emoji ? `${p.message_emoji} ` : ""}${p.message}` : en;
}

/** Small inline label: icon for call states, then the label. */
export function PresenceLabel({ p: given, userId, className }: { p?: Presence | null; userId?: string; className?: string }) {
  const live = usePresence(userId);
  const p = live ?? given;
  if (!p) return <span className={cn("text-muted-fg", className)}>Offline</span>;
  const status = presenceStatus(p);
  const Icon = p.activity === "on_call" ? Phone : p.activity === "ringing" ? PhoneIncoming : p.activity === "on_hold" ? Pause : p.activity === "idle" || p.activity === "break" ? Clock : null;
  const tone = p.availability === "available" ? "text-emerald-600 dark:text-emerald-400" : p.availability === "busy" || p.availability === "dnd" ? "text-rose-600 dark:text-rose-400" : p.availability === "away" ? "text-amber-600 dark:text-amber-400" : "text-muted-fg";
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", tone, className)} title={`${status.en} · ${status.ar}`}>
      {Icon && <Icon className="h-3 w-3 shrink-0" />}
      <span className="truncate">{status.en}</span>
      {p.on_call_since && <CallTimer since={p.on_call_since} />}
    </span>
  );
}

function CallTimer({ since }: { since: string }) {
  const [, force] = useState(0);
  useStableInterval(() => force((x) => x + 1), 1000);
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000));
  return <span className="tabular text-[0.95em] opacity-80">{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</span>;
}

export function useStableInterval(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const id = setInterval(() => ref.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}

// ---- status picker ----------------------------------------------------------------

const PICKS: Array<{ status: PickedStatus; label: string; hint: string; dot: Availability }> = [
  { status: "auto", label: "Automatic", hint: "Follows your apps, calls and queue state", dot: "available" },
  { status: "available", label: "Available", hint: "Shown as free even without the app open", dot: "available" },
  { status: "busy", label: "Busy", hint: "Colleagues see you're occupied", dot: "busy" },
  { status: "dnd", label: "Do not disturb", hint: "Chat pop-ups and sounds off, except @mentions", dot: "dnd" },
  { status: "away", label: "Be right back", hint: "Shown as away", dot: "away" },
  { status: "offline", label: "Appear offline", hint: "Colleagues see you as offline", dot: "offline" },
];

const DURATIONS: Array<{ label: string; minutes: () => number | null }> = [
  { label: "Until I change it", minutes: () => null },
  { label: "30 minutes", minutes: () => 30 },
  { label: "1 hour", minutes: () => 60 },
  { label: "2 hours", minutes: () => 120 },
  { label: "4 hours", minutes: () => 240 },
  {
    label: "Today",
    minutes: () => {
      const end = new Date();
      end.setHours(23, 59, 0, 0);
      return Math.max(1, Math.round((end.getTime() - Date.now()) / 60000));
    },
  },
];

const QUICK_MESSAGES: Array<{ emoji: string; text: string; minutes: number | null }> = [
  { emoji: "📅", text: "In a meeting", minutes: 60 },
  { emoji: "🍽️", text: "Out for lunch", minutes: 60 },
  { emoji: "🎧", text: "Focusing", minutes: 120 },
  { emoji: "🏠", text: "Working remotely", minutes: null },
  { emoji: "🤒", text: "Out sick", minutes: null },
];

const EMOJIS = ["💬", "📅", "🍽️", "🎧", "🏠", "🚗", "✈️", "🤒", "🌴", "📚", "☕", "🔥"];

function untilText(iso: string | null) {
  if (!iso) return null;
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return `until ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${sameDay ? "" : ` ${d.toLocaleDateString([], { weekday: "short" })}`}`;
}

/** Header button: your avatar with dot and label; opens the status panel. */
export function StatusButton({ name }: { name: string }) {
  const c = useCollab();
  const p = usePresence(c?.enabled ? c.myId : null);
  if (!c?.enabled) return null;
  const status = p ? presenceStatus(p) : null;
  const paused = !!status?.paused;
  return (
    <Popover.Root>
      <Popover.Trigger
        title={status ? `${status.en} · ${status.ar}` : undefined}
        data-availability={p?.availability??"unknown"}
        className="flex h-9 items-center gap-2 rounded-lg border border-border bg-card px-2 text-[13px] text-fg shadow-sm transition-colors hover:bg-muted data-[state=open]:bg-muted"
      >
        <span aria-hidden="true"><PresenceAvatar userId={c.myId} name={name} size={24} presence={p} /></span>
        <span className={cn("hidden truncate font-medium xl:inline", paused ? "max-w-[220px]" : "max-w-[150px]")} aria-hidden="true">{p?.message && !paused ? `${p.message_emoji ?? ""} ${p.message}`.trim() : status?.en ?? "Connecting…"}</span>
        <span className="sr-only">{`Your status: ${p ? presenceText(p) : "connecting"}.${paused ? " Queue calls are paused." : ""} Change status`}</span>
        <ChevronDown className="h-3.5 w-3.5 text-muted-fg" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} className="z-50 w-[340px] rounded-2xl border border-border bg-card shadow-pop animate-slide-up focus:outline-none">
          <StatusPanel name={name} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function StatusPanel({ name }: { name: string }) {
  const c = useCollab()!;
  const qc = useQueryClient();
  const { data: me } = useCollabMe(c.tid);
  const p = usePresence(c.myId);
  const [dur, setDur] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [emoji, setEmoji] = useState<string | null>(null);
  const [msgDur, setMsgDur] = useState(0);
  const profile = me?.profile;
  const text = msg ?? profile?.message ?? "";
  const em = emoji ?? profile?.message_emoji ?? "";

  const status = p ? presenceStatus(p) : null;
  const paused = !!status?.paused;
  // Back to taking queue calls. The presence service hears it from the contact center, so every label follows.
  const goAvailable = useMutation({
    mutationFn: () => api<{ pending: boolean }>(`/tenants/${c.tid}/agent/state`, { method: "PUT", body: { state: "available" } }),
    onSuccess: (r) => {
      if (r.pending) toast.message("You get queue calls again when the current call ends");
      qc.invalidateQueries({ queryKey: ["agent-profile", c.tid] });
    },
    onError: (e) => toast.error(errorText(e)),
  });

  const save = (d: CollabMe) => qc.setQueryData(collabKey(c.tid, "me"), d);
  const setStatus = useMutation({
    mutationFn: (status: PickedStatus) => {
      const minutes = status === "auto" ? null : DURATIONS[dur]!.minutes();
      return collab<CollabMe>(c.tid, "me/status", { method: "PUT", body: minutes ? { status, minutes } : { status } });
    },
    onSuccess: save,
    onError: (e) => toast.error(errorText(e)),
  });
  const setMessage = useMutation({
    mutationFn: (v: { message: string; emoji: string; minutes: number | null }) =>
      collab<CollabMe>(c.tid, "me/status_message", { method: "PUT", body: { message: v.message, emoji: v.emoji, ...(v.minutes ? { minutes: v.minutes } : {}) } }),
    onSuccess: (d) => {
      save(d);
      setMsg(null);
      setEmoji(null);
      toast.success("Status message set");
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const clearMessage = useMutation({
    mutationFn: () => collab<CollabMe>(c.tid, "me/status_message", { method: "DELETE" }),
    onSuccess: (d) => {
      save(d);
      setMsg("");
      setEmoji("");
    },
  });

  const current = profile?.status ?? "auto";
  // "Available" is not true while queue calls are paused, so it is not ticked then; choosing it ends the pause.
  const ticked = (s: PickedStatus) => current === s && !(paused && s === "available");
  const pick = (s: PickedStatus) => {
    setStatus.mutate(s);
    if (paused && s === "available") goAvailable.mutate();
  };
  const dirty = (msg !== null && msg !== (profile?.message ?? "")) || (emoji !== null && emoji !== (profile?.message_emoji ?? ""));

  return (
    <div>
      <div className="flex items-center gap-3 border-b border-border px-4 py-3.5">
        <PresenceAvatar userId={c.myId} name={name} size={40} presence={p} />
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold">{name}</div>
          <PresenceLabel p={p} className="text-[12.5px]" />
          {status && <div lang="ar" dir="rtl" className="text-left text-[12px] text-muted-fg">{status.ar}</div>}
          {profile?.status !== "auto" && profile?.status_until && <div className="text-[11.5px] text-muted-fg">{untilText(profile.status_until)}</div>}
        </div>
      </div>
      {paused && (
        <div className="space-y-2 border-b border-border bg-amber-400/10 px-4 py-3" role="status" data-testid="queue-paused">
          <p className="text-[12.5px]">You are not getting queue calls: {awayReason(p?.agent_reason).en}.</p>
          <p lang="ar" dir="rtl" className="text-[12.5px]">لا تصلك مكالمات قائمة الانتظار: {awayReason(p?.agent_reason).ar}.</p>
          <Button size="sm" className="w-full" loading={goAvailable.isPending} onClick={() => goAvailable.mutate()} data-testid="go-available">
            Go available <span lang="ar" dir="rtl">العودة إلى متاح</span>
          </Button>
        </div>
      )}
      <div className="p-2" role="radiogroup" aria-label="Status">
        {PICKS.map((s) => (
          <button
            key={s.status}
            role="radio"
            aria-checked={ticked(s.status)}
            onClick={() => pick(s.status)}
            className={cn("flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none", ticked(s.status) && "bg-primary/5")}
          >
            {s.status === "auto" ? (
              <span className="flex h-[10px] w-[10px] items-center justify-center rounded-full bg-gradient-to-br from-emerald-500 via-amber-400 to-rose-500" aria-hidden />
            ) : (
              <PresenceDot availability={s.dot} size={10} />
            )}
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium">{s.label}</span>
              <span className="block truncate text-[11.5px] text-muted-fg">{paused && s.status === "available" ? "Also turns your queue calls back on" : s.hint}</span>
            </span>
            {ticked(s.status) && <Check className="h-4 w-4 text-primary" />}
          </button>
        ))}
        <label className="mt-1 flex items-center justify-between gap-2 px-2.5 py-1 text-[12px] text-muted-fg">
          Keep my pick for
          <select className="rounded-md border border-input bg-card px-1.5 py-1 text-[12px] text-fg" value={dur} onChange={(e) => setDur(Number(e.target.value))}>
            {DURATIONS.map((d, i) => (
              <option key={d.label} value={i}>{d.label}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="border-t border-border p-3">
        <div className="mb-2 text-[12px] font-medium text-muted-fg">Status message</div>
        <div className="flex items-center gap-1.5">
          <Popover.Root>
            <Popover.Trigger className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-input bg-card text-[16px] hover:bg-muted" aria-label="Pick an emoji">
              {em || "💬"}
            </Popover.Trigger>
            <Popover.Content sideOffset={4} className="z-[60] grid grid-cols-6 gap-1 rounded-xl border border-border bg-card p-2 shadow-pop">
              {EMOJIS.map((e) => (
                <Popover.Close key={e} className="flex h-8 w-8 items-center justify-center rounded-md text-[17px] hover:bg-muted" onClick={() => setEmoji(e)} aria-label={`Emoji ${e}`}>
                  {e}
                </Popover.Close>
              ))}
            </Popover.Content>
          </Popover.Root>
          <Input
            value={text}
            maxLength={140}
            placeholder="What's your status?"
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && text.trim()) setMessage.mutate({ message: text.trim(), emoji: em, minutes: DURATIONS[msgDur]!.minutes() });
            }}
            aria-label="Status message"
          />
          {(profile?.message || profile?.message_emoji) && !dirty && (
            <Button variant="ghost" size="iconSm" onClick={() => clearMessage.mutate()} aria-label="Clear status message">
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
        {!profile?.message && msg === null && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {QUICK_MESSAGES.map((q) => (
              <button
                key={q.text}
                className="rounded-full border border-border bg-subtle px-2.5 py-1 text-[12px] hover:bg-muted"
                onClick={() => setMessage.mutate({ message: q.text, emoji: q.emoji, minutes: q.minutes })}
              >
                {q.emoji} {q.text}
              </button>
            ))}
          </div>
        )}
        {profile?.message_until && !dirty && <div className="mt-1.5 text-[11.5px] text-muted-fg">Clears {untilText(profile.message_until)}</div>}
        {dirty && (
          <div className="mt-2 flex items-center justify-between gap-2">
            <select className="rounded-md border border-input bg-card px-1.5 py-1 text-[12px]" value={msgDur} onChange={(e) => setMsgDur(Number(e.target.value))} aria-label="Clear after">
              {DURATIONS.map((d, i) => (
                <option key={d.label} value={i}>{i === 0 ? "Don't clear" : `Clear after ${d.label.toLowerCase()}`}</option>
              ))}
            </select>
            <Button size="sm" loading={setMessage.isPending} disabled={!text.trim() && !em} onClick={() => setMessage.mutate({ message: text.trim(), emoji: em, minutes: DURATIONS[msgDur]!.minutes() })}>
              Save
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
