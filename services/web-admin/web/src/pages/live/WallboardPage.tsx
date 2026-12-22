import { word } from "@/lib/words";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { AlertTriangle, Bell, BookOpen, Bot, Ear, Hourglass, Megaphone, MessagesSquare, Minimize2, Monitor, PhoneForwarded, PhoneIncoming, PhoneMissed, Sparkles, Timer, Users, Volume2 } from "lucide-react";
import { tenantPath, useTenantId } from "@/lib/session";
import { useLive, useNow, type LiveAgent, type LiveCall, type Segment, type Suggestion } from "@/lib/live";
import { emergencyAlerts, segmentFrom, suggestionFrom } from "@server/live/projection";
import { EmergencyBanner } from "@/components/EmergencyBanner";
import { BOARD_VIEWS } from "@server/live/board";
import { api, errorText, post } from "@/lib/api";
import { Skeleton, EmptyState, Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { SegmentedControl, StatusPill } from "@/components/ds";
import { Dialog } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { SentimentBar } from "@/components/live";
import { cn } from "@/lib/cn";
import { duration, phone, time } from "@/lib/format";
import { zoneName } from "@/lib/zone";
import { displayQueue } from "@/lib/pilot";
import { ApprovalsPanel } from "@/components/ApprovalsPanel";
import {
  axisFor, CHANNEL_LABEL, hourColumn, initialsOf, MOOD_LABEL, SHIFT_LABEL, useBoard, VIEW_LABEL, wallModel,
  type Board, type BoardView, type ConversationRow, type QueueRow, type ShiftAgent, type ShiftGroup, type WallModel,
} from "@/lib/wallboard";

/**
 * Live wallboard, built to the sales deck's supervisor screen: six figures for today, the queues with their
 * service level and AI share, the conversations in progress with their mood, today by the hour with a
 * forecast, and everyone on shift. What is happening this second (callers waiting, calls people are on,
 * agent states) comes from the live stream; today's counts come from the board (lib/wallboard.ts).
 */

// The deck's series colours (styles.css / ds.css tokens): AI violet, people blue, abandoned orange.
const C_AI = "var(--series-7)";
const C_PEOPLE = "var(--series-1)";
const C_ABANDONED = "var(--series-2)";
const C_FORECAST = "hsl(var(--muted-fg) / 0.42)";

/**
 * Full screen for a wall display: the page covers the console's menu and top bar, and asks the browser for its
 * own full screen. Escape, or the button, leaves it. The page stays in the normal document, so dialogs still open.
 */
function useFullScreen() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const f = () => { if (!document.fullscreenElement) setOn(false); };
    document.addEventListener("fullscreenchange", f);
    return () => document.removeEventListener("fullscreenchange", f);
  }, []);
  useEffect(() => {
    if (!on) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.fullscreenElement && !document.querySelector("[role=dialog]")) setOn(false); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [on]);
  const toggle = () => {
    if (on) {
      setOn(false);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    } else {
      setOn(true);
      // A browser that refuses its own full screen (an embedded view, a kiosk policy) still gets the wall layout.
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  };
  return { on, toggle };
}

const fmt = (n: number) => n.toLocaleString("en-US");
const pctText = (v: number | null) => (v === null ? "–" : `${Number.isInteger(v) ? v : v.toFixed(1)}%`);
const isView = (v: string | null): v is BoardView => !!v && (BOARD_VIEWS as readonly string[]).includes(v);

export function WallboardPage() {
  const tid = useTenantId();
  const { live, status, simulated, lag, onEvent } = useLive(tid);
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const view: BoardView = isView(params.get("view")) ? (params.get("view") as BoardView) : "all";
  const setView = (v: BoardView) => setParams((p) => { const n = new URLSearchParams(p); if (v === "all") n.delete("view"); else n.set("view", v); return n; }, { replace: true });
  const [openCall, setOpenCall] = useState<string | null>(null);
  const [defsOpen, setDefsOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const full = useFullScreen();
  const [bodyRef, bodyWidth] = useWidth<HTMLDivElement>();
  // Six tiles in a row and two columns of cards when there is room for them (as designed), else stacked.
  const wide = bodyWidth === 0 || bodyWidth >= WIDE_PX;
  const tileCols = wide ? 6 : bodyWidth >= 540 ? 3 : 2;
  const boardQ = useBoard(tid, view);
  const board = boardQ.data?.view === view ? boardQ.data : undefined;
  const m = useMemo(() => (live ? wallModel(live, board, view) : null), [live, board, view, now]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!live && status === "reconnecting") return <div role="status"><EmptyState title="Live connection interrupted" description="Reconnecting to the contact center. Check your network if this message persists." /></div>;
  if (!live || !m) {
    return (
      <div className="px-5 py-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-[92px] rounded-[12px]" />)}</div>
        <Skeleton className="mt-3 h-80 rounded-[12px]" />
      </div>
    );
  }

  const callOpen = (uuid: string | null | undefined) => !!uuid && live.calls.has(uuid) && live.calls.get(uuid)?.state !== "ended";
  const openAlerts = live.alerts.filter((a) => a.kind !== "emergency" && callOpen(a.call_uuid));
  const aiAlerts = live.alerts.filter((a) => a.kind !== "emergency");
  const nouns = m.noun;
  const noBoard = boardQ.isError && !board;
  return (
    <div className={cn("studio-floor flex flex-col gap-3 px-5 pb-5 pt-4", full.on && "fixed inset-0 z-40 overflow-y-auto bg-bg px-6 pt-5")} data-testid="wallboard" data-view={view}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <h1 className="text-[20px] font-semibold tracking-[-0.2px]">Live floor</h1>
        <p className="text-[12.5px] text-muted-fg">Queues and agents today</p>
        <LivePill status={status} lag={lag} simulated={simulated} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {full.on && <span className="font-mono text-[13px] tabular text-muted-fg" aria-label="Time now">{time(now)}</span>}
          <SegmentedControl label="Show" value={view} onChange={setView} options={BOARD_VIEWS.map((v) => ({ value: v, label: VIEW_LABEL[v] }))} />
          {/* The supervisor AI's alerts on calls still in progress: the button shows while there are any, so a quiet floor keeps the designed header. */}
          {openAlerts.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => setAlertsOpen(true)} data-testid="alerts-button">
              <Bell className="h-3.5 w-3.5" />AI alerts
              <span className={cn("rounded-full px-1.5 text-[11px] font-semibold tabular", openAlerts.some((a) => a.severity === "critical") ? "bg-danger text-white" : "bg-muted text-fg")}>{openAlerts.length}</span>
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setDefsOpen(true)}><BookOpen className="h-3.5 w-3.5" />Definitions</Button>
          <Button variant="primary" size="sm" onClick={full.toggle} aria-pressed={full.on}>
            {full.on ? <Minimize2 className="h-3.5 w-3.5" /> : <Monitor className="h-3.5 w-3.5" />}{full.on ? "Leave full screen" : "Full screen"}
          </Button>
        </div>
      </div>

      <EmergencyBanner alerts={emergencyAlerts(live.alerts, now)} />
      <ApprovalsPanel tid={tid} className="!mb-0" />

      {noBoard && (
        <p role="status" className="rounded-[12px] border border-warning/30 bg-warning/5 px-3.5 py-2 text-[12.5px] text-muted-fg">
          Today's counts are not available right now ({errorText(boardQ.error)}). What is live on this page keeps updating.
        </p>
      )}

      <Tiles m={m} board={board} now={now} loading={boardQ.isLoading && !board} cols={tileCols} />

      {m.below.length > 0 && <TargetBanner items={m.below} />}
      <div ref={bodyRef} className="grid min-h-0 gap-3" style={{ gridTemplateColumns: wide ? "minmax(0,1.25fr) minmax(0,1fr)" : "minmax(0,1fr)" }}>
        <div className="flex min-w-0 flex-col gap-3">
          <QueuesCard m={m} now={now} loading={boardQ.isLoading && !board} />
          <HourlyCard m={m} board={board} loading={boardQ.isLoading && !board} unavailable={noBoard} />
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <ShiftCard m={m} now={now} onOpen={setOpenCall} />
          <ConversationsCard tid={tid} m={m} now={now} onOpen={setOpenCall} fill={wide} />
        </div>
      </div>

      {board?.replay && (
        <p className="text-[11.5px] text-muted-fg" data-testid="replay-note">
          Demo data: this sample company has no real calls. Today's counts replay {longDate(board.replay.date)} from its sample history, and the calls on screen are simulated.
        </p>
      )}

      <Dialog open={alertsOpen} onOpenChange={setAlertsOpen} title="AI alerts" description="Raised by the supervisor AI while calls are in progress. Open one to read the call.">
        <div className="max-h-[60vh] space-y-2 overflow-y-auto scroll-thin">
          {aiAlerts.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No alerts. All calls look healthy.</p>}
          {aiAlerts.slice(0, 20).map((al) => {
            const open = callOpen(al.call_uuid);
            return (
              <button
                key={al.id}
                type="button"
                disabled={!open}
                onClick={() => { setAlertsOpen(false); setOpenCall(al.call_uuid!); }}
                className={cn("flex w-full items-start gap-3 rounded-lg border p-3 text-left",
                  al.severity === "critical" ? "border-danger/30 bg-danger/[0.04]" : al.severity === "warning" ? "border-warning/30 bg-warning/[0.05]" : "border-border bg-subtle")}
              >
                <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", al.severity === "critical" ? "text-danger" : al.severity === "warning" ? "text-warning" : "text-info")} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium leading-snug">{al.message}</span>
                  <span className="mt-0.5 block text-[11.5px] text-muted-fg">{al.severity === "critical" ? "Critical" : al.severity === "warning" ? "Warning" : "Info"} · {time(al.at)}{open ? "" : " · call ended"}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Dialog>
      <DefinitionsDialog open={defsOpen} onClose={() => setDefsOpen(false)} view={view} noun={nouns} board={board} />
      <MonitorDialog tid={tid} simulated={simulated} uuid={openCall} onClose={() => setOpenCall(null)} call={openCall ? live.calls.get(openCall) : undefined} agent={openCall ? live.agents.get(live.calls.get(openCall)?.agent_extension ?? "") : undefined} onEvent={onEvent} />
    </div>
  );
}

const WIDE_PX = 1110;
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

function LivePill({ status, lag, simulated }: { status: string; lag: number | null; simulated: boolean }) {
  const lagText = lag === null ? "" : lag < 1000 ? `${lag} ms behind` : `${(lag / 1000).toFixed(1)} s behind`;
  if (status !== "live") return <StatusPill tone="warning" dot>{status === "connecting" ? "Connecting" : "Reconnecting"}</StatusPill>;
  // On the page background (not a card) the tone's own green falls just short of 4.5:1, so the text is a shade darker.
  return (
    <StatusPill tone="success" pulse className="text-emerald-800 dark:text-emerald-300" title={[simulated ? "Simulated calls" : "Live from the phone system", lagText].filter(Boolean).join(" · ")}>
      Live
    </StatusPill>
  );
}

// ------------------------------------------------------------------------------------------------ tiles

type TileTone = "blue" | "green" | "violet" | "orange" | "red";
const TILE_TONE: Record<TileTone, string> = {
  blue: "bg-info/10 text-info dark:text-sky-300",
  green: "bg-success/10 text-success dark:text-emerald-300",
  violet: "bg-ai/10 text-ai",
  orange: "bg-orange-500/10 text-orange-700 dark:text-orange-300",
  red: "bg-danger/10 text-danger dark:text-red-300",
};

function Tile({ label, value, small, sub, icon, tone, bar, loading }: {
  label: string; value: ReactNode; small?: ReactNode; sub: ReactNode; icon: ReactNode; tone: TileTone; bar?: ReactNode; loading?: boolean;
}) {
  return (
    <div className="relative min-w-0 rounded-[12px] border border-border bg-card px-3 pb-2.5 pt-3 shadow-card" data-tile={label}>
      <div className="truncate pr-8 text-[11.5px] leading-snug text-muted-fg" title={label}>{label}</div>
      {loading ? <Skeleton className="mb-1 mt-1.5 h-7 w-16" /> : (
        <div className="mt-0.5 text-[26px] font-semibold leading-[1.2] tracking-[-0.5px] tabular">
          {value}{small && <span className="ml-1 text-[13.5px] font-medium tracking-normal text-muted-fg">{small}</span>}
        </div>
      )}
      {bar}
      <div className="mt-0.5 min-h-[17px] text-[11.5px] leading-snug text-muted-fg">{loading ? "\u00a0" : sub}</div>
      <span className={cn("absolute right-2.5 top-2.5 grid h-7 w-7 place-items-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", TILE_TONE[tone])} aria-hidden>{icon}</span>
    </div>
  );
}

function Tiles({ m, board, now, loading, cols }: { m: WallModel; board: Board | undefined; now: number; loading: boolean; cols: number }) {
  const grid = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` };
  const t = board?.totals;
  const longest = m.longestSince ? duration((now - m.longestSince) / 1000) : null;
  const available = m.shift.available;
  const onShift = m.agents.length;
  const agentsTile = (
    <Tile label="Agents available" tone={available ? "green" : "orange"} icon={<Users />} value={available} small={`/ ${onShift}`}
      sub={`${m.shift.on_call} on calls · ${m.shift.wrap_up} in wrap-up`} />
  );
  const waitingTile = (
    <Tile label="Waiting now" tone={m.waiting > 0 ? "orange" : "green"} icon={<Hourglass />} value={m.waiting}
      sub={longest ? `Longest wait ${longest}` : "No one waiting"} />
  );
  const answeredTile = (
    <Tile label="Answered today" tone="blue" icon={<PhoneIncoming />} loading={loading} value={t ? fmt(t.answered) : "–"} sub={t ? `of ${fmt(t.offered)} offered` : "–"} />
  );
  const aiTile = (
    <Tile label="Resolved by AI agents" tone="violet" icon={<Bot />} loading={loading} value={t ? fmt(t.ai) : "–"}
      sub={t ? (t.ai_share_pct !== null ? <><b className="font-semibold text-success dark:text-emerald-300">{pctText(Math.round(t.ai_share_pct))}</b> of answered{m.noun === "calls" ? " calls" : ""}</> : `No answered ${word(m.noun)} yet`) : "–"} />
  );
  const overLimit = m.queuesOverLimit > 0;
  const abandonedTile = (
    <Tile label="Abandoned" tone={overLimit ? "red" : "blue"} icon={<PhoneMissed />} loading={loading} value={t ? fmt(t.abandoned) : "–"}
      sub={t ? `${t.abandon_pct === null ? "–" : `${t.abandon_pct.toFixed(1)}%`} of offered${m.abandonLimit !== null && m.view !== "messaging" ? ` · limit ${m.abandonLimit}%` : ""}${t.menu ? ` · ${fmt(t.menu)} menu only` : ""}` : "–"} />
  );

  if (m.view === "ai") {
    const live = m.withAi;
    const longestAi = m.conversations.filter((c) => c.kind === "ai").reduce((a, c) => Math.max(a, now - c.since), 0);
    const rate = t && t.ai_involved ? Math.round((100 * t.ai) / t.ai_involved) : null;
    const agents = board?.ai_agents ?? [];
    return (
      <div className="grid gap-3" style={grid} data-testid="tiles">
        <Tile label="With AI agents now" tone="violet" icon={<Bot />} loading={loading} value={live} sub={live ? `Longest ${duration(longestAi / 1000)}` : "No AI conversations right now"} />
        <Tile label="AI resolution" tone="green" icon={<Sparkles />} loading={loading} value={pctText(rate)}
          bar={<Bar value={rate} color={C_AI} className="mb-1 mt-1" label="AI resolution" />} sub="Finished without a person" />
        <Tile label="Taken by AI today" tone="blue" icon={<PhoneIncoming />} loading={loading} value={t ? fmt(t.ai_involved) : "–"} sub="Calls and messages an AI agent answered" />
        <Tile label="Resolved by AI agents" tone="violet" icon={<Bot />} loading={loading} value={t ? fmt(t.ai) : "–"} sub={rate !== null ? `${rate}% of what they took` : "–"} />
        <Tile label="Handed to people" tone="blue" icon={<PhoneForwarded />} loading={loading} value={t ? fmt(t.handed_over) : "–"}
          sub={t && t.ai_involved ? `${Math.round((100 * t.handed_over) / t.ai_involved)}% of what they took` : "–"} />
        <Tile label="AI agents at work" tone="green" icon={<Users />} loading={loading} value={agents.filter((a) => a.live > 0).length} small={`/ ${agents.length}`}
          sub={agents.length ? agents.slice(0, 3).map((a) => `${a.name} ${fmt(a.today)}`).join(" · ") : "No AI agent has answered today"} />
      </div>
    );
  }

  const second = m.view === "messaging" ? (
    <Tile label="First reply" tone="green" icon={<Timer />} loading={loading} value={t?.first_reply_seconds != null ? duration(t.first_reply_seconds) : "–"}
      sub="Average wait for a person's first answer" />
  ) : (
    <Tile label="Service level" tone={m.serviceLevel === null || !m.targetIsGoal || m.serviceLevel >= m.target ? "green" : m.serviceLevel >= m.target - 10 ? "orange" : "red"} icon={<Timer />}
      value={pctText(m.serviceLevel)}
      bar={<Bar value={m.serviceLevel} target={m.target} judged={m.targetIsGoal} className="mb-1 mt-1" label="Service level" />}
      sub={`${m.targetIsGoal ? "Target" : "Reference"} ${m.target}%${m.answerSeconds ? ` within ${m.answerSeconds[0] === m.answerSeconds[1] ? m.answerSeconds[0] : `${m.answerSeconds[0]}–${m.answerSeconds[1]}`} s` : ""}`} />
  );
  return (
    <div className="grid gap-3" style={grid} data-testid="tiles">
      {waitingTile}{second}{answeredTile}{aiTile}{abandonedTile}{agentsTile}
    </div>
  );
}

/**
 * A thin bar for a percentage. With a target: green at or above it, amber within 10 points, red below, when the
 * target is the queue's own goal (judged); a reference target only gets its mark. The number is always printed beside it.
 */
function Bar({ value, target, judged = true, color, className, label }: { value: number | null; target?: number; judged?: boolean; color?: string; className?: string; label: string }) {
  const fill = color ?? (value === null ? "hsl(var(--st-offline))" : target === undefined || !judged ? "#0E9F6E"
    : value >= target ? "#0E9F6E" : value >= target - 10 ? "hsl(var(--warning))" : "hsl(var(--danger))");
  return (
    <span className={cn("relative block h-1.5 overflow-hidden rounded-full bg-muted", className)} role="meter" aria-valuenow={value ?? 0} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <span className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-500" style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%`, background: fill }} />
      {target !== undefined && <span className="absolute inset-y-0 w-px bg-fg/45" style={{ left: `${target}%` }} aria-hidden />}
    </span>
  );
}

// ------------------------------------------------------------------------------------------------ cards

function Panel({ title, right, sub, children, className, testId }: { title: ReactNode; right?: ReactNode; sub?: ReactNode; children: ReactNode; className?: string; testId?: string }) {
  return (
    <section className={cn("flex min-w-0 flex-col rounded-[12px] border border-border bg-card px-4 pb-3.5 pt-3.5 shadow-card", className)} data-testid={testId}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-[13.5px] font-semibold">{title}</h2>
        {right && <div className="ml-auto flex flex-wrap items-center gap-1.5">{right}</div>}
      </div>
      {sub && <p className="mb-2 mt-0.5 text-[12px] text-muted-fg">{sub}</p>}
      {children}
    </section>
  );
}

const TH = "whitespace-nowrap border-b border-border pb-1.5 pr-2 text-left text-[10.5px] font-semibold uppercase tracking-[0.5px] text-muted-fg";
const TD = "whitespace-nowrap border-b border-border/60 py-[7px] pr-2 text-[12.5px]";
const NUM = "!pr-0 pl-2 text-right tabular";

function QueuesCard({ m, now, loading }: { m: WallModel; now: number; loading: boolean }) {
  const ai = m.view === "ai";
  const messaging = m.view === "messaging";
  const n = m.queues.length;
  return (
    <Panel
      testId="queues"
      className="flex-1"
      title="Queues"
      right={<StatusPill>{n} {n === 1 ? "queue" : "queues"}</StatusPill>}
      sub={ai
        ? "Counts since midnight. What AI agents took for each queue, and how it ended."
        : `Counts since midnight. AI share is the part of answered ${word(m.noun)} finished without a person.`}
    >
      <div className="overflow-x-auto scroll-thin" tabIndex={0} role="region" aria-label="Queues table">
        <table className="w-full border-collapse">
          <thead>
            {ai ? (
              <tr><th className={TH}>Queue</th><th className={cn(TH, NUM)}>Taken by AI</th><th className={cn(TH, NUM)}>Resolved</th><th className={cn(TH, NUM)}>Handed over</th><th className={cn(TH, "pl-3.5")}>AI resolution</th></tr>
            ) : (
              <tr>
                <th className={TH}>Queue</th><th className={cn(TH, NUM)}>Waiting</th><th className={cn(TH, NUM)}>Longest</th>
                <th className={cn(TH, messaging ? NUM : "pl-3.5")}>{messaging ? "First reply" : "Service level"}</th>
                <th className={cn(TH, NUM)}>{m.noun === "calls" ? "On calls" : "In progress"}</th><th className={cn(TH, "pl-3.5")}>AI share</th>
              </tr>
            )}
          </thead>
          <tbody className="[&>tr:last-child>td]:border-b-0">
            {n === 0 && <tr><td colSpan={6} className="py-8 text-center text-[12.5px] text-muted-fg">{loading ? "Loading" : messaging ? "No queue takes messages yet." : "No queue activity yet today."}</td></tr>}
            {m.queues.map((q) => ai ? <AiQueueRow key={q.key} q={q} /> : <QueueLine key={q.key} q={q} now={now} messaging={messaging} />)}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function QueueName({ q }: { q: QueueRow }) {
  // What the queue misses is spelled out in the banner above; the row carries the flag, with the same words for
  // a pointer (title) and for screen readers.
  const missed = [q.below.includes("service_level") && q.serviceLevel !== null ? `Service level ${q.serviceLevel}%, goal ${q.goal}%` : null,
    q.below.includes("abandon") && q.abandonRate !== null ? `${q.abandonRate}% hung up, limit ${q.limit}%` : null].filter(Boolean).join(" · ");
  return (
    <td className={cn(TD, "max-w-[260px]")}>
      <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <b className="font-semibold">{displayQueue(q.name)}</b>
        {q.languages.length > 0 && <span className="text-[10.5px] uppercase text-muted-fg" title="Languages customers use on this queue (last 30 days)">{q.languages.join(" · ")}</span>}
        {q.below.length > 0 && <span title={missed}><StatusPill tone="danger" className="below-target px-2 py-px">Below target</StatusPill><span className="sr-only">{missed}</span></span>}
      </span>
    </td>
  );
}

function QueueLine({ q, now, messaging }: { q: QueueRow; now: number; messaging: boolean }) {
  const sl = q.serviceLevel === null ? null : Math.round(q.serviceLevel);
  const low = q.below.includes("service_level");
  return (
    <tr>
      <QueueName q={q} />
      <td className={cn(TD, NUM, "font-semibold", !q.waiting && "font-normal text-muted-fg")}>{q.waiting}</td>
      <td className={cn(TD, NUM)}>{q.waiting && q.longestSince ? duration((now - q.longestSince) / 1000) : <span className="text-muted-fg">—</span>}</td>
      {messaging ? (
        <td className={cn(TD, NUM)}>{q.firstReply !== null ? duration(q.firstReply) : <span className="text-muted-fg">—</span>}</td>
      ) : (
        <td className={cn(TD, "pl-3.5")} title={q.goal !== null ? `Goal ${q.goal}%${q.slaSeconds ? ` answered within ${q.slaSeconds} s` : ""}` : `No goal set${q.slaSeconds ? `; answer time ${q.slaSeconds} s` : ""}`}>
          <span className="flex items-center gap-2">
            <Bar value={sl} target={q.goal ?? undefined} className="w-[74px] shrink-0" label={`Service level, ${displayQueue(q.name)}`} />
            <span className={cn("tabular", low && "font-semibold text-danger dark:text-red-300")}>{sl === null ? "–" : `${sl}%`}</span>
            <span className="sr-only">{q.goal !== null ? `Goal ${q.goal}%` : "No goal set"}</span>
          </span>
        </td>
      )}
      <td className={cn(TD, NUM)}>{q.inProgress}</td>
      <td className={cn(TD, "pl-3.5")}>
        <span className="flex items-center gap-2">
          <Bar value={q.aiShare} color={C_AI} className="w-[60px] shrink-0" label={`AI share, ${displayQueue(q.name)}`} />
          <span className="tabular">{q.aiShare === null ? "–" : `${Math.round(q.aiShare)}%`}</span>
        </span>
      </td>
    </tr>
  );
}

function AiQueueRow({ q }: { q: QueueRow }) {
  const rate = q.offered ? Math.round((100 * q.ai) / q.offered) : null;
  return (
    <tr>
      <QueueName q={q} />
      <td className={cn(TD, NUM, "font-semibold", !q.offered && "font-normal text-muted-fg")}>{fmt(q.offered)}</td>
      <td className={cn(TD, NUM)}>{fmt(q.ai)}</td>
      <td className={cn(TD, NUM)}>{fmt(q.people)}</td>
      <td className={cn(TD, "pl-3.5")}>
        <span className="flex items-center gap-2">
          <Bar value={rate} color={C_AI} className="w-[74px] shrink-0" label={`AI resolution, ${displayQueue(q.name)}`} />
          <span className="tabular">{rate === null ? "–" : `${rate}%`}</span>
        </span>
      </td>
    </tr>
  );
}

// ------------------------------------------------------------------------------------------- hourly chart

/** The element's own width (0 until measured). The layout follows the room the page has, not the window: the sidebar may be open or closed. */
function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver((e) => setW(Math.round(e[0]!.contentRect.width)));
    ro.observe(el);
    setW(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

function HourlyCard({ m, board, loading, unavailable }: { m: WallModel; board: Board | undefined; loading: boolean; unavailable: boolean }) {
  const ai = m.view === "ai";
  const series = [
    { key: "ai", label: "AI agent resolved", color: C_AI },
    { key: "people", label: ai ? "Handed to people" : "Answered by people", color: C_PEOPLE },
    { key: "abandoned", label: "Abandoned", color: C_ABANDONED },
  ] as const;
  const hasForecast = !!board?.forecast.available;
  const title = m.view === "voice" || m.noun === "calls" ? "Calls today by hour" : ai ? "AI agent conversations today by hour" : "Conversations today by hour";
  const any = !!board && board.hours.some((h) => h.ai + h.people + h.abandoned + h.open + (h.forecast ?? 0) > 0);
  return (
    <Panel
      testId="hourly"
      title={title}
      right={
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-fg" aria-label="Legend">
          {series.map((s) => <li key={s.key} className="inline-flex items-center gap-1.5"><i className="h-[9px] w-[9px] rounded-[3px]" style={{ background: s.color }} aria-hidden />{s.label}</li>)}
          {hasForecast && <li className="inline-flex items-center gap-1.5"><i className="h-[9px] w-[9px] rounded-[3px]" style={{ background: C_FORECAST }} aria-hidden />Forecast</li>}
        </ul>
      }
    >
      <div className="mt-2">
        {!board ? <div className="grid h-[200px] place-items-center text-[12.5px] text-muted-fg">{unavailable ? "Today's counts are not available right now." : loading ? <Skeleton className="h-full w-full" /> : null}</div>
          : !any ? <div className="grid h-[200px] place-items-center text-[12.5px] text-muted-fg">Nothing yet today.</div>
          : <HourlyChart board={board} series={series} />}
      </div>
    </Panel>
  );
}

function HourlyChart({ board, series }: { board: Board; series: ReadonlyArray<{ key: "ai" | "people" | "abandoned"; label: string; color: string }> }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const cols = board.hours.map((h) => hourColumn(h, board.hour));
  const { top, step } = axisFor(Math.max(1, ...cols.map((c) => c.total + c.forecast)));
  const H = 200, L = 34, R = 6, T = 8, B = 20;
  const pw = Math.max(0, width - L - R), ph = H - T - B;
  const slot = pw / 24, cw = slot * 0.7;
  const y = (v: number) => (v / top) * ph;
  const every = slot < 13 ? 4 : 2;
  const hh = (h: number) => String(h).padStart(2, "0");
  const tip = hover === null ? null : cols[hover]!;
  return (
    <div ref={ref} className="relative" style={{ height: H }}>
      {width > 0 && (
        <svg width={width} height={H} role="img" aria-label={`Today by hour. ${board.hours.filter((h) => h.hour <= board.hour).map((h) => `${hh(h.hour)}:00 ${h.ai + h.people + h.abandoned}`).join(", ")}`}
          className="block text-[10px]" onMouseLeave={() => setHover(null)}>
          {Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step).map((v) => (
            <g key={v}>
              <line x1={L} x2={width - R} y1={T + ph - y(v)} y2={T + ph - y(v)} stroke="hsl(var(--border))" strokeOpacity={v ? 0.7 : 1} />
              <text x={L - 6} y={T + ph - y(v) + 3.5} textAnchor="end" className="fill-muted-fg tabular">{fmt(v)}</text>
            </g>
          ))}
          {cols.map((c, i) => {
            const x = L + i * slot + (slot - cw) / 2;
            let base = T + ph;
            const parts: Array<{ key: string; h: number; color: string; ghost?: boolean }> = [
              ...series.map((s) => ({ key: s.key, h: y(c[s.key]), color: s.color })),
              { key: "forecast", h: y(c.forecast), color: C_FORECAST, ghost: true },
            ].filter((p) => p.h > 0.3);
            return (
              <g key={i} onMouseEnter={() => setHover(i)} opacity={hover === null || hover === i ? 1 : 0.55}>
                <rect x={L + i * slot} y={T} width={slot} height={ph} fill="transparent" />
                {parts.map((p, k) => {
                  base -= p.h;
                  const last = k === parts.length - 1;
                  const r = Math.min(3, cw / 2, p.h);
                  const hgt = Math.max(p.h - (last ? 0 : 1.5), 0.5);
                  return last
                    ? <path key={p.key} data-ghost={p.ghost ? "" : undefined} fill={p.color} d={`M${x} ${base + p.h} V${base + r} Q${x} ${base} ${x + r} ${base} H${x + cw - r} Q${x + cw} ${base} ${x + cw} ${base + r} V${base + p.h} Z`} />
                    : <rect key={p.key} x={x} y={base} width={cw} height={hgt} fill={p.color} />;
                })}
                {i % every === 0 && <text x={x + cw / 2} y={H - 5} textAnchor="middle" className="fill-muted-fg tabular">{hh(i)}</text>}
              </g>
            );
          })}
        </svg>
      )}
      {tip && hover !== null && (
        <div className="pointer-events-none absolute top-1 z-10 w-max rounded-lg border border-border bg-card px-2.5 py-2 text-[11.5px] shadow-pop"
          style={hover < 12 ? { left: L + (hover + 1) * slot + 4 } : { right: width - (L + hover * slot) + 4 }}>
          <div className="mb-1 font-semibold">{hh(hover)}:00 to {hh((hover + 1) % 24)}:00</div>
          {hover <= board.hour && series.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-[2px]" style={{ background: s.color }} />{s.label}<b className="ml-auto pl-3 font-semibold tabular">{fmt(tip[s.key])}</b></div>
          ))}
          {board.hours[hover]!.forecast !== null && (
            <div className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-[2px]" style={{ background: C_FORECAST }} />Forecast<b className="ml-auto pl-3 font-semibold tabular">{fmt(Math.round(board.hours[hover]!.forecast!))}</b></div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------- live conversations

const MOOD_TONE = { positive: "success", neutral: "warning", at_risk: "danger" } as const;

function ConversationsCard({ tid, m, now, onOpen, fill }: { tid: string; m: WallModel; now: number; onOpen: (uuid: string) => void; fill: boolean }) {
  const rows = m.conversations;
  return (
    <Panel
      testId="conversations"
      className="flex-1"
      title="Customer sentiment · live conversations"
      right={<>
        {m.view !== "ai" || m.withAi > 0 ? <StatusPill tone="ai" icon={<Bot />}>{m.withAi} with AI agents</StatusPill> : null}
        {m.view !== "ai" && <StatusPill tone="info">{m.withPeople} with people</StatusPill>}
      </>}
      sub="Topic and mood come from the live transcript."
    >
      {/* Beside the left column the list fills the card (the column sets the height); stacked, it shows about nine lines. */}
      <div className={cn("relative", fill ? "min-h-[330px] flex-1" : "")}>
      <div className={cn("overflow-auto scroll-thin", fill ? "absolute inset-0" : "max-h-[372px]")} tabIndex={0} role="region" aria-label="Live conversations table">
        <table className="w-full min-w-[430px] table-fixed border-collapse">
          <colgroup><col className="w-[27%]" /><col className="w-[23%]" /><col /><col className="w-[46px]" /><col className="w-[80px]" /></colgroup>
          <thead className="sticky top-0 z-[1] bg-card">
            <tr><th className={TH}>Handled by</th><th className={TH}>Queue</th><th className={TH}>Topic</th><th className={cn(TH, NUM)}>Time</th><th className={cn(TH, "!pr-0 pl-3")}>Mood</th></tr>
          </thead>
          <tbody className="[&>tr:last-child>td]:border-b-0">
            {rows.length === 0 && <tr><td colSpan={5} className="py-10 text-center text-[12.5px] text-muted-fg">No conversations in progress.</td></tr>}
            {rows.map((c) => <ConversationLine key={c.id} tid={tid} c={c} now={now} onOpen={onOpen} />)}
          </tbody>
        </table>
      </div>
      </div>
    </Panel>
  );
}

function ConversationLine({ tid, c, now, onOpen }: { tid: string; c: ConversationRow; now: number; onOpen: (uuid: string) => void }) {
  const ai = c.kind === "ai";
  const role = `${ai ? "AI agent" : "Agent"}${c.channel !== "voice" ? ` · ${CHANNEL_LABEL[c.channel] ?? c.channel}` : ""}`;
  const who = (
    <span className="flex w-full min-w-0 items-center gap-2">
      {ai ? (
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-gradient-to-br from-violet-600 to-blue-600 text-white" aria-hidden><Bot className="h-3.5 w-3.5" /></span>
      ) : <Avatar name={c.handler} size={24} />}
      <span className="min-w-0 flex-1 text-left">
        <b className="block truncate text-[12.5px] font-semibold leading-tight">{c.handler}</b>
        <span className="block truncate text-[11px] leading-tight text-muted-fg">{role}</span>
      </span>
    </span>
  );
  const cls = "block w-full max-w-full rounded-md outline-offset-2 hover:underline";
  return (
    <tr className="hover:bg-subtle/70">
      <td className={cn(TD, "!py-[5px]")} title={`${c.handler} · ${role}`}>
        {c.callId ? <button type="button" className={cls} onClick={() => onOpen(c.callId!)} title="Open the live transcript.">{who}</button>
          : ai ? <Link className={cls} to={tenantPath(tid, "ai-agents")} title="Open AI agents">{who}</Link>
          : <Link className={cls} to={tenantPath(tid, "inbox")} title="Open the Inbox">{who}</Link>}
      </td>
      <td className={cn(TD, "truncate text-muted-fg")} title={c.queue ?? undefined}>{c.queue ?? "—"}</td>
      <td className={cn(TD, "truncate")} title={c.topic ?? undefined}>{c.topic ? <bdi>{c.topic}</bdi> : <span className="text-muted-fg">Listening</span>}</td>
      <td className={cn(TD, NUM)}>{duration(Math.max(0, now - c.since) / 1000)}</td>
      <td className={cn(TD, "!pr-0 pl-3")}>{c.mood ? <StatusPill tone={MOOD_TONE[c.mood]} className="px-2 py-[3px]">{MOOD_LABEL[c.mood]}</StatusPill> : <StatusPill className="px-2 py-[3px]">No reading</StatusPill>}</td>
    </tr>
  );
}

// ------------------------------------------------------------------------------------- agents on shift

const SHIFT_STYLE: Record<ShiftGroup, { dot: string; chip: string }> = {
  on_call: { dot: "bg-[#257de0]", chip: "border-[#257de0]/40 bg-[#257de0]/[0.12] text-[#1558ad] dark:text-[#9cc9fb]" },
  available: { dot: "bg-[#0E9F6E]", chip: "border-[#0E9F6E]/40 bg-[#0E9F6E]/[0.12] text-[#08714D] dark:text-[#6fdcb3]" },
  wrap_up: { dot: "bg-[#f2a600]", chip: "border-[#f2a600]/50 bg-[#f2a600]/[0.14] text-[#8A5A0B] dark:text-[#f5c451]" },
  away: { dot: "bg-[#8892A8]", chip: "border-[#8892A8]/45 bg-[#8892A8]/[0.12] text-[#4a556e] dark:text-[#b4bdd0]" },
};
const SHIFT_ORDER: ShiftGroup[] = ["on_call", "available", "wrap_up", "away"];

function ShiftCard({ m, now, onOpen }: { m: WallModel; now: number; onOpen: (uuid: string) => void }) {
  return (
    <Panel
      testId="shift"
      title="Agents on shift"
      right={
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-fg" aria-label="Agents by state">
          {SHIFT_ORDER.map((g) => (
            <li key={g} className="inline-flex items-center gap-1.5"><i className={cn("h-[9px] w-[9px] rounded-[3px]", SHIFT_STYLE[g].dot)} aria-hidden />{SHIFT_LABEL[g]} <span className="tabular">{m.shift[g]}</span></li>
          ))}
        </ul>
      }
    >
      {m.agents.length === 0 ? <p className="py-5 text-center text-[12.5px] text-muted-fg">No agents signed in.</p> : (
        <div className="studio-roster scroll-thin">
          <table aria-label="Agents on shift"><thead><tr><th>Agent</th><th>Status</th><th>Time</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{m.agents.map(a=><tr key={a.extension}>
              <td><div className="flex items-center gap-2"><Avatar name={a.name} size={30}/><div><b dir="auto">{a.name}</b><small>Ext {a.extension}</small></div></div></td>
              <td><span className={cn("inline-flex items-center rounded-md border px-2 py-1 text-xs font-medium",SHIFT_STYLE[a.group].chip)}>{a.state==="ringing"?"Ringing":SHIFT_LABEL[a.group]}</span></td>
              <td className="tabular">{duration(Math.max(0,now-a.since)/1000)}</td>
              <td>{a.callId&&<button type="button" className="zc-link" aria-label={"Monitor call with "+a.name} onClick={()=>onOpen(a.callId!)}>Monitor</button>}</td>
            </tr>)}</tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------------------------------ definitions

function definitions(view: BoardView, noun: string, board: Board | undefined): Array<[string, string]> {
  const what = view === "voice" ? "calls" : view === "messaging" ? "messaging conversations (chat, WhatsApp, e-mail)" : view === "ai" ? "calls and messages an AI agent answered" : "calls and messaging conversations";
  const d: Array<[string, string]> = [
    ["What this view counts", `${VIEW_LABEL[view]}: ${what} that came in since midnight${board ? ` (${zoneName(board.time_zone)})` : ""}. Calls your people place are not counted.`],
    ["Waiting now", "Callers in a queue who have not reached a person yet, with messaging customers waiting for one (chat and WhatsApp; e-mail is not a live channel), and the longest current wait."],
    ["Service level", "Share of today's queue calls a person answered within the queue's answer time (short abandons left out). Each queue's own goal marks its bar; the figure for the company is shown against the queues' goals weighted by their calls, or against 80% as a reference when no queue has a goal."],
    ["First reply", "Messaging view: the average time from a customer's first message to a person's first answer today (e-mail left out)."],
    ["Answered today", `${noun === "calls" ? "Calls" : "Conversations"} that an AI agent finished or a person answered, of everything offered. Offered also counts those still in progress. A caller who only reached the phone menu counts as neither: "menu only" on the Abandoned tile.`],
    ["Resolved by AI agents", `${noun === "calls" ? "Calls" : "Conversations"} an AI agent finished without a person, and their share of everything answered.`],
    ["Abandoned", "Customers who gave up: hung up in a queue or with an AI agent before anything was resolved, or a message nobody answered before it closed. The limit is the queues' own abandon limits weighted by their calls; the tile turns red when a queue is over its own limit."],
    ["AI share", `Per queue: of the ${word(noun)} answered for it, the part an AI agent finished without a person. A conversation an AI agent finished counts for the queue that AI agent hands over to (for callers of that language, from the last 30 days).`],
    ["On calls / In progress", "Calls of the queue a person is talking on now (held calls included), with messaging conversations a person answered in the last 30 minutes."],
    ["Below target", "From 10 contacts today, a queue under its service level goal or over its abandon limit. Supervisors see the banner at once."],
    ["Live conversations", "Every conversation in progress: with an AI agent, or with a person. Mood is the customer's: on calls the live sentiment reading of the transcript, in messaging a reading of the customer's latest messages. Conversations at risk come first. Click a person's call to read it and listen, whisper or barge."],
    ["By hour and forecast", `Each hour so far by how its ${word(noun)} ended. Grey: what the coming hours usually bring, the average of the same weekday in the past ${board?.forecast.weeks_used || 8} weeks (at least 4 weeks of history).`],
    ["AI alerts", "Calls the supervisor AI flags while they are in progress (an angry customer, a risk of cancelling, a missed compliance line). The AI alerts button appears next to Definitions while such a call is in progress."],
    ["Agents on shift", "Everyone signed in: on a call (ringing included), available, in wrap-up or away. Agents available is those free for the next call, of everyone on shift."],
  ];
  if (board?.replay) d.push(["Demo data", `This is a sample company. Its history ends when the sample data was made, so today's counts and service level replay ${longDate(board.replay.date)} up to this time of day, and the calls on screen are simulated.`]);
  return d;
}

function DefinitionsDialog({ open, onClose, view, noun, board }: { open: boolean; onClose: () => void; view: BoardView; noun: string; board: Board | undefined }) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()} title="Definitions" description="How the numbers on this wallboard are counted. Counts start at midnight.">
      <dl className="space-y-3 text-[13px]">
        {definitions(view, noun, board).map(([k, v]) => (
          <div key={k}><dt className="font-semibold">{k}</dt><dd className="text-muted-fg">{v}</dd></div>
        ))}
      </dl>
    </Dialog>
  );
}

/** Queues under their own targets, for supervisors: one line each, updated with the live feed. */
function TargetBanner({ items }: { items: QueueRow[] }) {
  return (
    <div role="status" aria-live="polite" data-testid="target-banner" className="flex gap-3 rounded-[12px] border border-danger/30 bg-danger/5 px-4 py-2.5 text-[13px]">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
      <div>
        <p className="font-semibold">{items.length === 1 ? "A queue is below its targets" : `${items.length} queues are below their targets`}</p>
        <ul className="mt-0.5 space-y-0.5">
          {items.map((q) => (
            <li key={q.key}>
              <b className="font-medium">{displayQueue(q.name)}</b>:{" "}
              {[
                q.below.includes("service_level") && q.serviceLevel !== null ? `service level ${q.serviceLevel}% (goal ${q.goal}%)` : null,
                q.below.includes("abandon") && q.abandonRate !== null ? `${q.abandonRate}% hung up waiting (limit ${q.limit}%)` : null,
              ].filter(Boolean).join("; ")}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function MonitorDialog({ tid, simulated, uuid, call, agent, onClose, onEvent }: {
  tid: string;
  /** Listen, whisper and barge exist only on simulated calls until the phone system supports them. */
  simulated: boolean;
  uuid: string | null;
  call?: LiveCall;
  agent?: LiveAgent;
  onClose: () => void;
  onEvent: (fn: (e: import("@server/events/types").Envelope) => void) => () => void;
}) {
  const [segs, setSegs] = useState<Segment[]>([]);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [mode, setMode] = useState<string | null>(null);
  const now = useNow();

  useEffect(() => {
    if (!uuid) return;
    setSegs([]);
    setSugs([]);
    setMode(null);
    api<{ transcript: Segment[]; suggestions: Suggestion[] }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => { setSegs(d.transcript); setSugs(d.suggestions); }).catch(() => {});
    return onEvent((e) => {
      const seg = segmentFrom(e);
      if (seg?.callId === uuid) setSegs((s) => [...s, seg.seg]);
      const sug = suggestionFrom(e);
      if (sug?.callId === uuid) setSugs((s) => [sug.sug, ...s.filter((x) => x.id !== sug.sug.id)]);
    });
  }, [uuid, tid]); // eslint-disable-line react-hooks/exhaustive-deps

  const transcript = useMemo(() => segs.slice(-14), [segs]);

  async function monitor(m: "listen" | "whisper" | "barge") {
    try {
      await post(`/tenants/${tid}/live/monitor`, { call_uuid: uuid, mode: m });
      setMode(m);
      toast.success(m === "listen" ? "Listening in. The agent and caller cannot hear you." : m === "whisper" ? "Whispering. Only the agent can hear you." : "Barged in. Everyone can hear you.");
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  return (
    <Dialog
      open={!!uuid}
      onOpenChange={(v) => !v && onClose()}
      wide
      title={call ? `${call.caller_name ?? phone(call.caller_id_number)} with ${agent?.name ?? call.agent_extension ?? "queue"}` : "Call"}
      description={call ? `${call.queue ?? ""} · ${call.topic ?? ""} · ${call.state === "ended" ? "Call ended" : duration((now - (call.answered_at ?? call.started_at)) / 1000)}` : undefined}
      footer={
        simulated && call && call.state !== "ended" ? (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="mr-auto text-[12px] text-muted-fg">{mode ? `Mode: ${mode}` : "Join the call"}</span>
            <Tip label="Hear the call without being heard"><Button variant={mode === "listen" ? "primary" : "secondary"} onClick={() => monitor("listen")}><Ear className="h-4 w-4" />Listen</Button></Tip>
            <Tip label="Speak to the agent only"><Button variant={mode === "whisper" ? "primary" : "secondary"} onClick={() => monitor("whisper")}><Volume2 className="h-4 w-4" />Whisper</Button></Tip>
            <Tip label="Join so everyone hears you"><Button variant={mode === "barge" ? "danger" : "outlineDanger"} onClick={() => monitor("barge")}><Megaphone className="h-4 w-4" />Barge</Button></Tip>
          </div>
        ) : undefined
      }
    >
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_220px]">
        <div>
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-muted-fg">
            <span>Live transcript</span>
            {call && <SentimentBar score={call.sentiment} />}
          </div>
          <div className="h-[300px] space-y-2 overflow-y-auto rounded-xl border border-border bg-subtle p-3 scroll-thin">
            {transcript.length === 0 && <p className="py-10 text-center text-[13px] text-muted-fg">Waiting for speech…</p>}
            {transcript.map((s, i) => (
              <div key={i} className={cn("flex", s.speaker === "agent" ? "justify-end" : "justify-start")}>
                <div dir="auto" className={cn("max-w-[85%] rounded-xl px-3 py-2 text-[13px]", s.speaker === "agent" ? "bg-primary text-primary-fg" : "border border-border bg-card")}>{s.text}</div>
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-2 text-[12px] font-medium text-muted-fg">AI suggestions shown to the agent</div>
          <div className="space-y-2">
            {sugs.length === 0 && <p className="text-[12.5px] text-muted-fg">None yet.</p>}
            {sugs.slice(0, 3).map((s) => (
              <div key={s.id} className="rounded-lg border border-border p-2.5">
                <div className="text-[12.5px] font-medium">{s.title}</div>
                <div className="mt-0.5 text-[12px] text-muted-fg">{s.text}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
