import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Merge, ParkingSquare, Phone, PhoneForwarded, PhoneIncoming, PhoneOff, Play, Search, Split, Undo2 } from "lucide-react";
import { PresenceDot } from "@/components/collab/presence";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/misc";
import { api, errorText } from "@/lib/api";
import { linePresence, useCollab, type Presence } from "@/lib/collab";
import { duration, phone } from "@/lib/format";
import { DIALABLE_TARGET, isRinging } from "@/lib/phone-calls";
import { dialDigits } from "@/lib/saudi-dial";
import type { PhoneCall, Softphone } from "@/lib/softphone";

/** The parts of the call screen for several calls at once: other calls, colleague search, transfer, parked calls. */

const who = (c: Pick<PhoneCall, "peer" | "peerName">) => c.peerName ?? phone(c.peer);

/** Runs a phone action once at a time and shows why it failed. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => unknown, done?: string) => {
    if (busy) return false;
    setBusy(true);
    try {
      await fn();
      if (done) toast.success(done);
      return true;
    } catch (e) {
      toast.error(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

// ---- other calls ---------------------------------------------------------------------------------

/** Every call besides the one in front: callers waiting (answer or decline), and calls on hold or joined. */
export function CallStrip({ sp, now }: { sp: Softphone; now: number }) {
  const { busy, run } = useAction();
  const others = sp.calls.filter((c) => c.id !== sp.call?.id);
  if (!others.length) return null;
  const waiting = sp.waiting;
  const rest = others.filter((c) => !isRinging(c));
  const canAnswer = sp.call?.state !== "dialing";
  return (
    <div className="space-y-1.5" data-testid="call-strip">
      {waiting.map((c) => (
        <div key={c.id} role="alert" data-testid="waiting-call" className="rounded-xl border border-success/40 bg-success/10 p-2.5">
          <div className="flex items-center gap-2">
            <PhoneIncoming className="h-4 w-4 shrink-0 animate-pulse text-success" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-semibold">{who(c)}</div>
              <div className="truncate text-[11.5px] text-muted-fg">Waiting · <span className="font-mono tabular">{duration((now - c.startedAt) / 1000)}</span>{c.peerName && <span className="font-mono"> · {phone(c.peer)}</span>}</div>
            </div>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            <Button size="sm" variant="success" disabled={!canAnswer} data-testid="waiting-answer" onClick={() => sp.answerCall(c.id)}>
              <Phone className="h-3.5 w-3.5" />{sp.call?.state === "talking" && !sp.call.held ? "Hold and answer" : "Answer"}
            </Button>
            <Button size="sm" variant="outlineDanger" data-testid="waiting-decline" onClick={() => sp.declineCall(c.id)}><PhoneOff className="h-3.5 w-3.5" />Decline</Button>
          </div>
        </div>
      ))}
      {rest.map((c) => (
        <div key={c.id} data-testid="other-call" className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-2.5 py-2">
          <Avatar name={who(c)} size={26} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">{who(c)}</div>
            <div className="truncate text-[11.5px] text-muted-fg">
              {c.resuming ? "Reconnecting…" : c.inConference ? "In the conference" : c.state === "dialing" ? "Calling…" : c.held ? "On hold" : c.holdPending === "holding" ? "Holding…" : "In call"}
              {c.answeredAt && <> · <span className="font-mono tabular">{duration((now - c.answeredAt) / 1000)}</span></>}
            </div>
          </div>
          {c.state === "talking" && !c.inConference && (
            <Button size="sm" variant="secondary" disabled={busy || !!c.holdPending || !!c.resuming || sp.call?.state === "dialing"} aria-label={`Resume the call with ${who(c)}`} onClick={() => void run(() => sp.resumeCall(c.id))}>
              <Play className="h-3.5 w-3.5" />Resume
            </Button>
          )}
          <button type="button" aria-label={`End the call with ${who(c)}`} title="End this call" onClick={() => sp.hangupCall(c.id)}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-danger hover:bg-danger/10"><PhoneOff className="h-4 w-4" /></button>
        </div>
      ))}
    </div>
  );
}

/** What to do next while asking a colleague before a transfer, and during a conference. */
export function CallSteps({ sp }: { sp: Softphone }) {
  const { busy, run } = useAction();
  const c = sp.call;
  if (!c || c.resuming) return null;
  if (c.inConference) {
    const others = sp.calls.filter((x) => x.inConference);
    return (
      <div className="grid grid-cols-2 gap-1.5" data-testid="conference">
        <Button size="sm" variant="secondary" disabled={busy} data-testid="conference-split" onClick={() => void run(sp.split)}><Split className="h-3.5 w-3.5" />Split the calls</Button>
        {others.length === 2 && (
          <Button size="sm" variant="secondary" disabled={busy} title="You leave and they keep talking"
            onClick={() => void run(() => sp.completeTransfer(others[0]!.id, others[1]!.id), "They are connected to each other.")}>
            <PhoneForwarded className="h-3.5 w-3.5" />Leave them talking
          </Button>
        )}
      </div>
    );
  }
  const from = c.consultOf ? sp.calls.find((x) => x.id === c.consultOf) : undefined;
  if (!from) return null;
  const answered = c.state === "talking";
  return (
    <div className="space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-2.5" data-testid="consult">
      <p className="text-[12.5px]"><b>{who(from)}</b> is on hold. {answered ? `Tell ${who(c)} who is calling, then connect them.` : "Wait for an answer, or connect them now."}</p>
      <Button size="sm" className="w-full" disabled={busy} data-testid="consult-complete"
        onClick={() => void run(() => sp.completeTransfer(from.id, c.id), `${who(from)} is connected to ${who(c)}.`)}>
        <PhoneForwarded className="h-3.5 w-3.5" />{answered ? "Complete transfer" : "Transfer now"}
      </Button>
      <div className="grid grid-cols-2 gap-1.5">
        <Button size="sm" variant="secondary" disabled={busy || !answered} data-testid="consult-merge" onClick={() => void run(sp.merge)}><Merge className="h-3.5 w-3.5" />Join all</Button>
        <Button size="sm" variant="secondary" disabled={busy} data-testid="consult-back" title={`End this call and go back to ${who(from)}`}
          onClick={() => void run(async () => { sp.hangupCall(c.id); await sp.resumeCall(from.id); })}>
          <Undo2 className="h-3.5 w-3.5" />Back to caller
        </Button>
      </div>
    </div>
  );
}

// ---- colleague search ----------------------------------------------------------------------------

interface Colleague { extension: string; name: string; label: string | null; is_me: boolean; user_id: string | null }

/** A colleague's live presence, where the console knows it (the phone app does not). */
function useLinePresence() {
  const c = useCollab();
  const get = () => c?.store.version ?? 0;
  useSyncExternalStore(c?.store.subscribe ?? (() => () => {}), get, get);
  return (p: Colleague): Presence | null => {
    if (!c?.enabled) return null;
    const line = c.store.extensions.get(p.extension) ?? null;
    // Their line first: what matters here is whether they can take a call now.
    if (line && line.state !== "idle") return linePresence(p.extension, line, !!c.store.registrationsKnown);
    return (p.user_id && c.store.presence.get(p.user_id)) || linePresence(p.extension, line, !!c.store.registrationsKnown);
  };
}

function useDebounced(value: string, ms: number) {
  const [v, set] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => set(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Finds a colleague by name or extension; a number that is not a colleague's can be typed too. */
export function ColleaguePicker({ tid, exclude = [], disabled, onEnter, actions }: {
  tid: string;
  /** Extensions already on the call. */
  exclude?: string[];
  disabled?: boolean;
  onEnter: (target: string, name?: string) => void;
  actions: (target: string, name: string | undefined) => ReactNode;
}) {
  const [q, setQ] = useState("");
  const asked = useDebounced(q.trim(), 200);
  const presence = useLinePresence();
  const dir = useQuery({
    queryKey: ["directory", tid, "pick", asked],
    queryFn: () => api<{ items: Colleague[]; truncated: boolean }>(`/tenants/${tid}/directory?limit=30&q=${encodeURIComponent(asked)}`),
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false,
  });
  const people = useMemo(
    () => (dir.data?.items ?? []).filter((p) => !p.is_me && !exclude.includes(p.extension)),
    [dir.data, exclude.join()], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const digits = dialDigits(q.trim());
  const number = DIALABLE_TARGET.test(digits) && !people.some((p) => p.extension === digits) ? digits : null;
  // Enter takes a typed number as it is; otherwise the first colleague found for what is typed now.
  const first = people.find((p) => p.extension === digits) ?? (!number && asked === q.trim() ? people[0] : undefined);
  return (
    <form
      data-testid="colleague-picker"
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled || !q.trim()) return;
        if (first) onEnter(first.extension, first.name);
        else if (number) onEnter(number);
      }}
    >
      <label className="flex items-center gap-2 rounded-lg border border-input bg-card px-2.5 focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15">
        <Search className="h-4 w-4 shrink-0 text-muted-fg" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
          autoComplete="off"
          maxLength={60}
          placeholder="Name, extension or number"
          aria-label="Find a colleague or type a number"
          data-testid="colleague-search"
          className="h-9 min-w-0 flex-1 bg-transparent text-[14px] !outline-none"
        />
      </label>
      <ul className="max-h-[190px] divide-y divide-border overflow-y-auto scroll-thin" aria-label="Colleagues">
        {number && (
          <li className="flex items-center gap-2 py-1.5">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-muted text-muted-fg"><Phone className="h-3.5 w-3.5" /></span>
            <div className="min-w-0 flex-1 truncate font-mono text-[13px]">{phone(number)}</div>
            {actions(number, undefined)}
          </li>
        )}
        {people.map((p) => {
          const live = presence(p);
          return (
            <li key={p.extension} className="flex items-center gap-2 py-1.5" data-ext={p.extension}>
              <span className="relative shrink-0">
                <Avatar name={p.name} size={28} />
                {live && <span className="absolute -bottom-0.5 -right-0.5"><PresenceDot availability={live.availability} size={9} /></span>}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium" dir="auto">{p.name}</div>
                <div className="truncate text-[11px] text-muted-fg">{p.extension}{live && ` · ${live.label}`}</div>
              </div>
              {actions(p.extension, p.name)}
            </li>
          );
        })}
        {!number && !people.length && <li className="py-3 text-center text-[12.5px] text-muted-fg">{dir.isError ? "Colleagues can't be loaded. Type a number instead." : dir.isPending ? "Loading colleagues…" : "No colleague found."}</li>}
      </ul>
    </form>
  );
}

/** Transfer: ask the colleague first (the caller waits on hold), or send the call straight away. */
export function TransferPanel({ tid, sp, onDone }: { tid: string; sp: Softphone; onDone: () => void }) {
  const { busy, run } = useAction();
  const consult = (target: string, name?: string) => void run(() => sp.consult(target, name)).then((ok) => ok && onDone());
  const send = (target: string, name?: string) => void run(() => sp.transfer(target), `Call transferred to ${name ?? phone(target)}`).then((ok) => ok && onDone());
  return (
    <div className="rounded-xl border border-border p-2.5" data-testid="transfer-panel">
      <ColleaguePicker tid={tid} disabled={busy} exclude={sp.calls.map((c) => c.peer)} onEnter={sp.canAdd ? consult : send}
        actions={(target, name) => (
          <span className="flex shrink-0 gap-1">
            <Button size="sm" variant="secondary" disabled={busy || !sp.canAdd} title="Talk to them first; the caller waits on hold" aria-label={`Ask first: ${name ?? target}`} onClick={() => consult(target, name)}>Ask first</Button>
            <Button size="sm" disabled={busy} title="Transfer without talking to them" aria-label={`Transfer to ${name ?? target} now`} onClick={() => send(target, name)}>Transfer</Button>
          </span>
        )} />
    </div>
  );
}

/** Another call while this one waits on hold (to join them, or just to ask something). */
export function AddCallPanel({ tid, sp, onDone }: { tid: string; sp: Softphone; onDone: () => void }) {
  const { busy, run } = useAction();
  const call = (target: string, name?: string) => void run(() => sp.dial(target, name)).then((ok) => ok && onDone());
  return (
    <div className="rounded-xl border border-border p-2.5" data-testid="add-call-panel">
      <ColleaguePicker tid={tid} disabled={busy || !sp.canAdd} exclude={sp.calls.map((c) => c.peer)} onEnter={call}
        actions={(target, name) => (
          <Button size="sm" variant="success" disabled={busy || !sp.canAdd} aria-label={`Call ${name ?? target}`} onClick={() => call(target, name)}><Phone className="h-3.5 w-3.5" />Call</Button>
        )} />
    </div>
  );
}

// ---- parked calls --------------------------------------------------------------------------------

export interface ParkedCall { slot: string; code: string; number: string | null; name: string | null; parked_at: string | null; parked_by: string | null }

/** Calls parked in this company. Anyone can pick one up, here or by dialling its code on any phone. */
export function ParkedCalls({ tid, sp }: { tid: string; sp: Softphone }) {
  const parked = useQuery({
    queryKey: ["parked-calls", tid],
    queryFn: () => api<{ items: ParkedCall[] }>(`/tenants/${tid}/agent/parked`),
    refetchInterval: 5000,
    retry: false,
  });
  const items = parked.data?.items ?? [];
  if (!items.length) return null;
  return (
    <section aria-label="Parked calls" data-testid="parked-calls" className="space-y-1.5 rounded-xl border border-border bg-muted/40 p-2.5">
      <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-muted-fg"><ParkingSquare className="h-3.5 w-3.5" />Parked calls</h3>
      {items.map((p) => (
        <div key={p.slot} className="flex items-center gap-2">
          <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[12px] font-semibold">{p.code}</span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">{p.name ?? (p.number ? phone(p.number) : "Unknown caller")}</div>
            {p.parked_at && <div className="text-[11px] text-muted-fg">{duration((Date.now() - Date.parse(p.parked_at)) / 1000)}{p.parked_by && ` · by ${p.parked_by}`}</div>}
          </div>
          <Button size="sm" variant="success" disabled={!sp.canAdd} aria-label={`Pick up the call parked at ${p.code}`}
            onClick={() => { try { sp.pickUpParked(p.code, p.name ?? p.number ?? undefined); } catch (e) { toast.error(errorText(e)); } }}>Pick up</Button>
        </div>
      ))}
    </section>
  );
}

/** Parks the call in front and says where it is. */
export async function parkCall(sp: Softphone) {
  const name = sp.call ? who(sp.call) : "The call";
  const { code } = await sp.park();
  toast.success(`${name} is parked at ${code}`, {
    description: `Dial ${code} on any phone to pick up the call.`,
    duration: 20_000,
    action: { label: "Pick up", onClick: () => { try { sp.pickUpParked(code, name); } catch (e) { toast.error(errorText(e)); } } },
  });
}

/** "In call" line of the call in front, when it is not a plain call. */
export const conferenceTitle = (sp: Softphone) => {
  const names = sp.calls.filter((c) => c.inConference).map(who);
  return names.length > 1 ? `Conference · you, ${names.join(", ")}` : null;
};
