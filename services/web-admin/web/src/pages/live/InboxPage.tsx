import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle, ArrowRightLeft, Ban, Bot, Check, CheckCheck, Clock, Database, FileText, Hand, History, Inbox, Loader2, Mail,
  MessageSquare, Paperclip, PauseCircle, PenLine, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, PlayCircle, Plus, Search,
  Send, ShieldCheck, Sparkles, Wrench, X,
} from "lucide-react";
import { Link } from "react-router-dom";
import { ApiError, api, errorText } from "@/lib/api";
import { displayZone, ymd } from "@/lib/zone";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import type { Page, WebUser } from "@/lib/types";
import { svc, ServiceGate } from "@/lib/svc";
import { relative, dateTime } from "@/lib/format";
import { cn } from "@/lib/cn";
import { Tabs } from "@/components/admin";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Avatar, EmptyState, Skeleton } from "@/components/ui/misc";
import { CHANNEL_ICON, CHANNEL_LABEL, DIGITAL, type DigitalChannel } from "@/lib/channels";

// ---- channels service shapes (services/channels/openapi.yaml) ----
type Channel = DigitalChannel;
type Status = "bot" | "queued" | "offered" | "assigned" | "backlog" | "closed";
interface Identity { kind: "phone" | "email" | "web_visitor" | "messenger" | "instagram" | "telegram"; value: string }
interface Customer { id: string; display_name: string; language?: string; identities?: Identity[] }
interface Conversation {
  id: string; account_id: string; channel: Channel; customer_id: string; status: Status; subject?: string; language?: string;
  queue_name?: string; offer_attempt?: number; offer_user_id?: string; offer_expires_at?: string | null; user_id?: string;
  /** First-responder offers (053): every agent listed may accept; the first one gets it. */
  offer_candidates?: Array<{ agent_id: string; user_id?: string; attempt: number }>; link_id?: string;
  last_customer_message_at?: string | null; last_message_at?: string | null; assigned_at?: string | null; closed_at?: string | null;
  close_reason?: string; disposition?: string; created_at: string; customer?: Customer; reply_window_open?: boolean;
}
/** An offer waiting for this user: theirs alone, or one of a first-responder offer. */
const offeredTo = (c: Conversation, uid?: string) =>
  !!uid && c.status === "offered" && (c.offer_user_id === uid || !!c.offer_candidates?.some((o) => o.user_id === uid));

interface Template { name: string; language: string; params?: string[] }
interface Message {
  id: string; direction: "in" | "out"; author: "customer" | "agent" | "bot" | "system"; text?: string; html?: string;
  content?: { from?: string; to?: string[]; cc?: string[]; subject?: string; template?: Template; ai?: { agent_id: string; agent_name?: string; turn?: number }; ai_draft_id?: string };
  agent_user_id?: string;
  status: "received" | "queued" | "sent" | "delivered" | "read" | "failed"; error?: string; created_at: string;
  attachments?: Array<{ id: string; filename: string; content_type: string; size: number }>;
}
interface TimelineItem {
  kind: "conversation" | "call"; at: string; conversation_id?: string; channel: Channel | "voice"; status?: string; subject?: string;
  preview?: string; disposition?: string; direction?: string; number?: string; duration_sec?: number; answered?: boolean; call_id?: string;
}
interface Account { id: string; kind: Channel; name: string; enabled: boolean }

const ICON: Record<Channel, typeof Mail> = CHANNEL_ICON;
const LABEL: Record<Channel, string> = CHANNEL_LABEL;
/** Channels an agent can write to first (services/channels core.Start). */
const STARTABLE: Channel[] = ["whatsapp", "sms", "email"];
const STATUS: Record<Status, { label: string; tone: "neutral" | "primary" | "success" | "warning" | "info" }> = {
  bot: { label: "AI agent", tone: "info" },
  queued: { label: "Waiting", tone: "warning" },
  offered: { label: "Offered", tone: "primary" },
  assigned: { label: "Open", tone: "success" },
  backlog: { label: "Backlog", tone: "warning" },
  closed: { label: "Closed", tone: "neutral" },
};
const base = (tid: string) => `tenants/${tid}`;
const custName = (c?: Conversation | null) => c?.customer?.display_name || c?.customer?.identities?.[0]?.value || "Customer";

// ---- inbox and AI agent shapes (services/channels internal/server/inbox.go, ADR 0030) ----
type View = "all" | "needs_person" | "mine" | "closed";
type ChipTone = "ai" | "good" | "warn" | "blue" | "neutral";
interface Chip { kind: string; label: string; tone: ChipTone }
interface AiSummary { agent_id: string; agent_name: string; state: string; outcome?: string; turns: number; tool_calls: number; language?: string; paused_until: string | null; summary?: string }
interface InboxItem extends Conversation {
  preview: { text: string; author: Message["author"]; direction: "in" | "out"; at: string } | null;
  ai: AiSummary | null; draft_ready: boolean; chip: Chip; mine: boolean; resolved_by?: "ai" | "agent" | "none";
}
interface InboxStats { open: number; needs_person: number; mine: number; with_ai: number; closed_today: number; ai_resolved_today: number; ai_resolved_pct: number | null; first_reply_seconds: number | null }
interface AiSession { agent_id: string; agent_name: string; agent_version: number | null; state: "active" | "paused" | "taken_over" | "handed_over" | "ended"; paused_until: string | null; taken_over_by?: string; language?: string; turns: number; tool_calls: number; outcome?: string; handover_reason?: string; summary?: string; started_at: string; ended_at: string | null }
interface AiStep {
  id: string; turn: number; kind: "source" | "action" | "control"; tool: string; label: string;
  system?: "crm" | "records" | "knowledge" | "history" | "test_data" | "zenconnect"; status: string; summary?: string;
  grant_id?: string; run_id?: string; audit_id: number; ms: number | null; created_at: string;
}
interface AiDraft { id: string; subject?: string; text: string; status: "ready" | "sent" | "discarded" | "superseded"; edited: boolean; decided_by?: string; decided_at: string | null; created_at: string }
interface AiPanel { resolved_by: string; session: AiSession | null; steps: AiStep[]; drafts: AiDraft[]; chip: Chip }

/** Badge with dark-theme text that keeps WCAG AA contrast on the tinted background. */
const DARK_TEXT = { info: "dark:text-sky-300", success: "dark:text-emerald-300", warning: "dark:text-amber-300", danger: "dark:text-red-300", primary: "dark:text-blue-300", neutral: "" } as const;
function B({ tone = "neutral", className, ...p }: Parameters<typeof Badge>[0]) {
  return <Badge tone={tone} className={cn(DARK_TEXT[tone], className)} {...p} />;
}

const CHIP_TONE: Record<ChipTone, "info" | "success" | "warning" | "primary" | "neutral"> = { ai: "info", good: "success", warn: "warning", blue: "primary", neutral: "neutral" };
const SYSTEM: Record<NonNullable<AiStep["system"]>, string> = { crm: "CRM", records: "Business system", knowledge: "Knowledge", history: "History", test_data: "Test data", zenconnect: "ZenConnect" };
const STEP_STATUS: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" | "info" }> = {
  done: { label: "Done", tone: "success" }, failed: { label: "Failed", tone: "danger" }, denied: { label: "Not allowed", tone: "danger" },
  declined: { label: "Customer said no", tone: "neutral" }, needs_confirmation: { label: "Asked the customer", tone: "warning" },
  confirmed: { label: "Customer said yes", tone: "info" }, needs_approval: { label: "Needs approval", tone: "warning" },
  simulated: { label: "Simulated", tone: "neutral" }, discarded: { label: "Not sent", tone: "neutral" },
};
const pct = (n: number | null) => (n === null ? "–" : `${Math.round(n)}%`);
const secs = (n: number | null) => (n === null ? "–" : n < 90 ? `${Math.round(n)} s` : n < 5400 ? `${Math.round(n / 60)} min` : `${Math.round(n / 3600)} h`);

/** Who the "With a person" chip names: the web users a supervisor can see (GET /tenants/:tid/users). */
function useUserNames(tid: string, enabled: boolean) {
  const users = useQuery({ queryKey: ["users", tid], queryFn: () => api<Page<WebUser>>(`/tenants/${tid}/users`), enabled, retry: false, staleTime: 60_000 });
  return useMemo(() => new Map((users.data?.items ?? []).map((u) => [u.id, u.display_name || u.email])), [users.data]);
}

/** Live inbox: the channels service's event stream; every event refreshes the inbox queries (debounced). */
function useInboxStream(tid: string) {
  const qc = useQueryClient();
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(`/api/v1/svc/channels/${base(tid)}/inbox/stream`, { withCredentials: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ids = new Set<string>();
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.onmessage = (ev) => {
      try {
        const e = JSON.parse(ev.data) as { type: string; conversation_id?: string };
        if (e.type === "typing") return;
        if (e.conversation_id) ids.add(e.conversation_id);
      } catch { return; }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const touched = ids;
        ids = new Set();
        void qc.invalidateQueries({ queryKey: ["channels", tid, "inbox"] });
        if (touched.size === 0) {
          void qc.invalidateQueries({ queryKey: ["channels", tid, "thread"] });
          return;
        }
        for (const id of touched) void qc.invalidateQueries({ queryKey: ["channels", tid, "thread", id] });
      }, 120);
    };
    return () => { if (timer) clearTimeout(timer); es.close(); };
  }, [tid, qc]);
  return live;
}

export function InboxPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const isSup = roles.has("supervisor") || roles.has("tenant_admin");
  const isAdmin = roles.has("tenant_admin");
  const [view, setView] = useState<View>(isSup ? "all" : "mine");
  const [channel, setChannel] = useState<"" | Channel>("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const live = useInboxStream(tid);
  const names = useUserNames(tid, isSup);

  const qs = new URLSearchParams({ view, limit: "100" });
  if (channel) qs.set("channel", channel);
  const list = useQuery({
    queryKey: ["channels", tid, "inbox", "list", view, channel],
    queryFn: () => svc<Page<InboxItem>>("channels", `${base(tid)}/inbox?${qs}`),
    refetchInterval: live ? 30_000 : 5000,
  });
  const tz = displayZone();
  const stats = useQuery({
    queryKey: ["channels", tid, "inbox", "stats", tz],
    queryFn: () => svc<InboxStats>("channels", `${base(tid)}/inbox/stats?tz=${encodeURIComponent(tz)}`),
    refetchInterval: 30_000,
  });
  const accounts = useQuery({
    queryKey: ["channels", tid, "accounts"],
    queryFn: () => svc<Page<Account>>("channels", `${base(tid)}/channel_accounts`),
    enabled: isSup,
  });
  const items = list.data?.items ?? [];
  const open = items.find((c) => c.id === openId) ?? null;

  useEffect(() => {
    if (!openId && items.length > 0 && window.matchMedia?.("(min-width: 768px)").matches) setOpenId(items[0]!.id);
  }, [items, openId]);

  const st = stats.data;
  const tabs: Array<{ id: View; label: ReactNode }> = isSup
    ? [
        { id: "all", label: <>All{st && <span className="text-muted-fg">{st.open}</span>}</> },
        { id: "needs_person", label: <>Needs a person{st && <span className="text-muted-fg">{st.needs_person}</span>}</> },
        { id: "mine", label: <>Mine{st && <span className="text-muted-fg">{st.mine}</span>}</> },
        { id: "closed", label: "Closed" },
      ]
    : [{ id: "mine", label: <>Mine{st && <span className="text-muted-fg">{st.mine}</span>}</> }, { id: "closed", label: "Closed" }];

  return (
    <ServiceGate service="channels">
      <div className="flex h-[calc(100vh-56px)] min-h-0 flex-col">
        {/* ---- header ---- */}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-card px-5 py-3" data-testid="inbox-header">
          <div className="min-w-0 flex-1">
            <h1 className="text-[17px] font-semibold tracking-tight">Inbox</h1>
            <p className="truncate text-[12.5px] text-muted-fg">WhatsApp, web chat, email and SMS in one place, answered by AI agents first</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[12px]" aria-live="polite">
            <span className="inline-flex items-center gap-1 rounded-full bg-info/10 px-2.5 py-1 font-medium text-info dark:text-sky-300" data-testid="stat-ai-resolved"><Bot className="h-3 w-3" />AI resolved {pct(st?.ai_resolved_pct ?? null)} today</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 font-medium" data-testid="stat-first-reply"><Clock className="h-3 w-3" />First reply in {secs(st?.first_reply_seconds ?? null)}</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 font-medium" data-testid="stat-open">{st?.open ?? "–"} open · {st?.needs_person ?? "–"} need a person</span>
            {isSup && (accounts.data?.items ?? []).some((a) => STARTABLE.includes(a.kind) && a.enabled) && (
              <Button size="sm" onClick={() => setComposing(true)}><PenLine className="h-3.5 w-3.5" />New message</Button>
            )}
          </div>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[320px_1fr] xl:grid-cols-[320px_1fr_320px]">
          {/* ---- list ---- */}
          <aside className={cn("flex min-h-0 flex-col border-r border-border bg-card", openId && "hidden md:flex")}>
            <div className="space-y-3 border-b border-border px-4 pb-3 pt-3">
              <div className="-mb-4 overflow-x-auto">
                <Tabs value={view} onChange={(v) => { setView(v); setOpenId(null); }} tabs={tabs} />
              </div>
              <label htmlFor="inbox-channel" className="sr-only">Channel</label>
              <Select id="inbox-channel" value={channel || "all"} onValueChange={(v) => { setChannel(v === "all" ? "" : (v as Channel)); setOpenId(null); }}
                options={[{ value: "all", label: "All channels" }, ...DIGITAL.map((c) => ({ value: c, label: CHANNEL_LABEL[c] }))]} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin" tabIndex={0} aria-label="Conversations">
              {list.isLoading ? (
                <div className="space-y-2 p-3">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>
              ) : list.error ? (
                <EmptyState icon={<AlertCircle />} title="Conversations could not be loaded" description={errorText(list.error)} />
              ) : items.length === 0 ? (
                <EmptyState icon={<Inbox />} title={view === "closed" ? "Nothing closed yet" : view === "needs_person" ? "Nobody is waiting" : "All caught up"} description={view === "mine" ? "New chats, messages and emails are offered here when you are available." : undefined} />
              ) : (
                <ul data-testid="inbox-list">
                  {items.map((c) => <ConversationRow key={c.id} c={c} active={c.id === openId} names={names} onClick={() => setOpenId(c.id)} />)}
                </ul>
              )}
            </div>
          </aside>

          {/* ---- thread ---- */}
          <main className={cn("min-h-0 min-w-0 flex-col bg-subtle", openId ? "flex" : "hidden md:flex")}>
            {open ? <Thread key={open.id} tid={tid} c={open} meId={me?.user.id ?? ""} isSup={isSup} names={names} live={live} onBack={() => setOpenId(null)} /> : (
              <div className="flex flex-1 items-center justify-center"><EmptyState icon={<MessageSquare />} title="Pick a conversation" description="Chats, messages and emails show up on the left." /></div>
            )}
          </main>

          {/* ---- customer and AI ---- */}
          <aside className="hidden min-h-0 flex-col overflow-y-auto border-l border-border bg-card scroll-thin xl:flex" tabIndex={0} aria-label="Customer and AI details">
            {open ? <>
              <AiSidePanel tid={tid} c={open} isAdmin={isAdmin} />
              <CustomerPanel tid={tid} c={open} />
            </> : null}
          </aside>
        </div>
      </div>
      {composing && <NewConversationDialog tid={tid} accounts={(accounts.data?.items ?? []).filter((a) => STARTABLE.includes(a.kind) && a.enabled)} onClose={(id) => { setComposing(false); if (id) { setView("mine"); setOpenId(id); } }} />}
    </ServiceGate>
  );
}

/** The chip text, with the person's name in place of "With a person" when known. */
function chipLabel(c: InboxItem, names: Map<string, string>) {
  if (c.chip.kind === "with_person" && c.chip.label === "With a person" && c.user_id && names.get(c.user_id)) return `With ${names.get(c.user_id)!.split(" ")[0]}`;
  if (c.chip.kind === "offered" && c.mine) return "Offered to you";
  return c.chip.label;
}

function ConversationRow({ c, active, names, onClick }: { c: InboxItem; active: boolean; names: Map<string, string>; onClick: () => void }) {
  const Icon = ICON[c.channel];
  const text = c.preview?.text || c.subject || LABEL[c.channel];
  return (
    <li>
      <button type="button" onClick={onClick} data-testid="inbox-row" data-chip={c.chip.kind}
        className={cn("flex w-full items-start gap-3 border-b border-border px-4 py-3 text-left transition-colors", active ? "bg-primary/5" : "hover:bg-muted/60")}>
        <div className="relative">
          <Avatar name={custName(c)} size={36} />
          <span className="absolute -bottom-1 -right-1 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-card ring-1 ring-border" title={LABEL[c.channel]}><Icon className="h-3 w-3 text-muted-fg" aria-hidden /></span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", c.mine ? "font-semibold" : "font-medium")}>{custName(c)}</span>
            <span className="shrink-0 text-[11px] text-muted-fg">{relative(c.preview?.at ?? c.last_message_at ?? c.created_at)}</span>
          </div>
          <div className="truncate text-[12.5px] text-muted-fg" dir="auto"><span className="sr-only">{LABEL[c.channel]}: </span>{text}</div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <B tone={CHIP_TONE[c.chip.tone]}>{c.chip.tone === "ai" && <Bot className="h-3 w-3" aria-hidden />}{chipLabel(c, names)}</B>
            {c.channel === "whatsapp" && c.status === "assigned" && c.reply_window_open === false && <B tone="warning">Template only</B>}
          </div>
        </div>
      </button>
    </li>
  );
}

// ---------------------------------------------------------------- thread

function useCountdown(iso?: string | null) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!iso) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [iso]);
  return iso ? Math.max(0, Math.round((Date.parse(iso) - now) / 1000)) : null;
}

/** The AI panel of one conversation: session, steps (each with its audit row) and email drafts. */
function useAiPanel(tid: string, convId: string, live: boolean) {
  return useQuery({
    queryKey: ["channels", tid, "thread", convId, "ai"],
    queryFn: () => svc<AiPanel>("channels", `${base(tid)}/conversations/${convId}/ai`),
    refetchInterval: live ? 20_000 : 4000,
    retry: false,
  });
}

function Thread({ tid, c, meId, isSup, names, live, onBack }: { tid: string; c: InboxItem; meId: string; isSup: boolean; names: Map<string, string>; live: boolean; onBack: () => void }) {
  const qc = useQueryClient();
  const path = `${base(tid)}/conversations/${c.id}`;
  const detail = useQuery({ queryKey: ["channels", tid, "thread", c.id, "conversation"], queryFn: () => svc<Conversation>("channels", path), refetchInterval: live ? 20_000 : 5000, initialData: c });
  const conv = detail.data ?? c;
  const messages = useQuery({
    queryKey: ["channels", tid, "thread", c.id, "messages"],
    queryFn: async () => {
      const out: Message[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 5; i++) {
        const p: Page<Message> = await svc<Page<Message>>("channels", `${path}/messages?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        out.push(...(p.items ?? []));
        cursor = p.next_cursor;
        if (!cursor) break;
      }
      return out;
    },
    refetchInterval: live ? 20_000 : 3000,
  });
  const ai = useAiPanel(tid, c.id, live);
  const refresh = () => qc.invalidateQueries({ queryKey: ["channels", tid] });
  const act = useMutation({
    mutationFn: ({ action, body }: { action: "accept" | "decline"; body?: unknown }) => svc<Conversation>("channels", `${path}/${action}`, { method: "POST", body: body ?? { attempt: conv.offer_attempt } }),
    onSuccess: (_r, v) => { if (v.action === "accept") toast.success("It's yours. Say hello."); refresh(); },
    onError: (e) => { toast.error(e instanceof ApiError && e.status === 409 ? "This offer has moved on." : errorText(e)); refresh(); },
  });
  const step = useMutation({
    mutationFn: (action: "takeover" | "release") => svc<Conversation>("channels", `${path}/${action}`, { method: "POST", body: {} }),
    onSuccess: (_r, a) => { toast.success(a === "takeover" ? "You have the conversation. The AI agent stopped." : "The AI agent answers again."); refresh(); },
    onError: (e) => { toast.error(e instanceof ApiError && e.status === 409 ? "The conversation moved on. Look again." : errorText(e)); refresh(); },
  });
  const [closing, setClosing] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const left = useCountdown(conv.status === "offered" ? conv.offer_expires_at : null);
  const offeredToMe = offeredTo(conv, meId);
  const shared = (conv.offer_candidates?.length ?? 0) > 1;
  const mineOpen = conv.status === "assigned" && conv.user_id === meId;
  const withAi = conv.status === "bot";
  const session = ai.data?.session ?? null;
  const agentName = session?.agent_name || c.ai?.agent_name || "AI agent";
  const draft = ai.data?.drafts.find((d) => d.status === "ready") ?? null;
  const Icon = ICON[conv.channel];
  const chip = ai.data?.chip ?? c.chip;

  // Messages and the AI's steps in one timeline (steps sit after the message they followed).
  const entries = useMemo(() => {
    const ms = (messages.data ?? []).map((m) => ({ at: Date.parse(m.created_at), m, s: undefined as AiStep | undefined }));
    const ss = (ai.data?.steps ?? []).filter((x) => x.kind !== "control" || x.tool !== "pause").map((x) => ({ at: Date.parse(x.created_at), m: undefined as Message | undefined, s: x }));
    return [...ms, ...ss].sort((a, b) => a.at - b.at);
  }, [messages.data, ai.data]);

  const scroller = useRef<HTMLDivElement>(null);
  const count = entries.length;
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [count]);

  return (
    <>
      <header className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-5 py-3">
        <button type="button" className="text-[13px] text-muted-fg md:hidden" onClick={onBack}>← Back</button>
        <Avatar name={custName(conv)} size={36} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">{custName(conv)}</div>
          <div className="flex items-center gap-1.5 truncate text-[12px] text-muted-fg"><Icon className="h-3.5 w-3.5" aria-hidden />{LABEL[conv.channel]}{conv.queue_name ? ` · ${conv.queue_name}` : ""}{conv.language ? ` · ${conv.language.toUpperCase()}` : ""}</div>
        </div>
        {withAi ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-info/10 px-2.5 py-1 text-[12px] font-medium text-info dark:text-sky-300" data-testid="ai-pill">
            {session?.state === "paused" ? <PauseCircle className="h-3.5 w-3.5" aria-hidden /> : <Bot className="h-3.5 w-3.5" aria-hidden />}
            {agentName} · {session?.state === "paused" ? "AI agent paused while you type" : "AI agent is handling"}
          </span>
        ) : <B tone={CHIP_TONE[chip.tone]}>{chip.label}</B>}
        {withAi && isSup && <Button size="sm" variant="secondary" data-testid="take-over" loading={step.isPending && step.variables === "takeover"} onClick={() => step.mutate("takeover")}><Hand className="h-3.5 w-3.5" />Take over</Button>}
        {mineOpen && session && session.state === "taken_over" && (
          <Button size="sm" variant="secondary" data-testid="release-ai" loading={step.isPending && step.variables === "release"} onClick={() => step.mutate("release")}><PlayCircle className="h-3.5 w-3.5" />Back to {agentName}</Button>
        )}
        {mineOpen && (
          <>
            <Button size="sm" variant="secondary" onClick={() => setTransferring(true)}><ArrowRightLeft className="h-3.5 w-3.5" />Transfer</Button>
            <Button size="sm" onClick={() => setClosing(true)}><Check className="h-3.5 w-3.5" />Close</Button>
          </>
        )}
      </header>

      {offeredToMe && (
        <div className="flex flex-wrap items-center gap-3 border-b border-primary/20 bg-primary/5 px-5 py-3">
          <div className="flex-1 text-[13px]"><span className="font-semibold">{shared ? `New ${LABEL[conv.channel].toLowerCase()} for your team. First to accept gets it.` : `New ${LABEL[conv.channel].toLowerCase()} for you.`}</span>{left !== null && <span className="text-muted-fg"> Offer ends in {left >= 60 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : `${left}s`}.</span>}{draft && <span className="text-muted-fg"> The AI agent wrote a draft reply for you.</span>}</div>
          <Button size="sm" variant="secondary" loading={act.isPending && act.variables?.action === "decline"} onClick={() => act.mutate({ action: "decline" })}>Decline</Button>
          <Button size="sm" variant="success" data-testid="inbox-accept" loading={act.isPending && act.variables?.action === "accept"} onClick={() => act.mutate({ action: "accept" })}><Check className="h-3.5 w-3.5" />Accept</Button>
        </div>
      )}

      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-5 scroll-thin" tabIndex={0} aria-label="Messages" data-testid="thread">
        {messages.isLoading ? <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-fg" /></div>
          : entries.length === 0 ? <p className="py-10 text-center text-[13px] text-muted-fg">No messages yet.</p>
          : entries.map((e, i) => {
              const prev = entries[i - 1];
              const showDay = i === 0 || ymd(prev!.at) !== ymd(e.at);
              return e.m
                ? <Bubble key={e.m.id} m={e.m} channel={conv.channel} tid={tid} cid={conv.id} showDay={showDay} agentName={agentName} names={names} />
                : <StepChip key={e.s!.id} s={e.s!} />;
            })}
        {conv.status === "closed" && <p className="pt-2 text-center text-[12px] text-muted-fg">Closed {conv.closed_at ? relative(conv.closed_at) : ""}{conv.disposition ? ` · ${conv.disposition}` : ""}{ai.data?.resolved_by === "ai" ? " · resolved by AI" : ""}</p>}
      </div>

      {draft && <DraftCard tid={tid} c={conv} d={draft} canSend={mineOpen} />}

      {mineOpen ? <Composer tid={tid} c={conv} lastSubject={[...(messages.data ?? [])].reverse().find((m) => m.content?.subject)?.content?.subject} onSent={refresh} />
        : withAi && isSup ? <Composer tid={tid} c={conv} stepIn agentName={agentName} lastSubject={[...(messages.data ?? [])].reverse().find((m) => m.content?.subject)?.content?.subject} onSent={refresh} />
        : conv.status !== "closed" && !offeredToMe && <p className="border-t border-border bg-card px-5 py-3 text-[12.5px] text-muted-fg">{conv.status === "assigned" ? `${conv.user_id && names.get(conv.user_id) ? names.get(conv.user_id) : "Another agent"} is handling this conversation.` : withAi ? `${agentName} (AI agent) is handling this conversation.` : "Waiting for an agent."}</p>}

      {closing && <CloseDialog tid={tid} c={conv} onClose={(done) => { setClosing(false); if (done) refresh(); }} />}
      {transferring && <TransferDialog tid={tid} c={conv} onClose={(done) => { setTransferring(false); if (done) refresh(); }} />}
    </>
  );
}

const STEP_ICON: Record<AiStep["kind"], typeof Wrench> = { source: Search, action: Wrench, control: Bot };

/** One thing the AI read or did, inline in the conversation (P4-03 tool chips). */
function StepChip({ s }: { s: AiStep }) {
  const I = s.status === "denied" ? Ban : s.tool === "transfer_to_human" ? Hand : STEP_ICON[s.kind];
  const st = STEP_STATUS[s.status] ?? { label: s.status, tone: "neutral" as const };
  return (
    <div className="flex justify-center" data-testid="tool-chip" data-tool={s.tool} data-status={s.status}>
      <div className={cn("inline-flex max-w-[min(640px,92%)] items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px]",
        s.status === "failed" || s.status === "denied" ? "border-danger/30 bg-danger/5" : "border-border bg-card")}>
        <I className="h-3.5 w-3.5 shrink-0 text-muted-fg" aria-hidden />
        <span className="min-w-0 truncate font-mono text-[11.5px]" title={s.summary || s.label}>{s.kind === "control" ? s.label : s.summary || s.label}</span>
        {s.kind !== "control" && <B tone={st.tone}>{st.label}</B>}
      </div>
    </div>
  );
}

/** An AI email reply waiting for a person (P4-05): edit, approve and send, or discard. */
function DraftCard({ tid, c, d, canSend }: { tid: string; c: Conversation; d: AiDraft; canSend: boolean }) {
  const qc = useQueryClient();
  const [text, setText] = useState(d.text);
  const [subject, setSubject] = useState(d.subject ?? "");
  useEffect(() => { setText(d.text); setSubject(d.subject ?? ""); }, [d.id, d.text, d.subject]);
  const decide = useMutation({
    mutationFn: (a: "approve" | "discard") => svc("channels", `${base(tid)}/conversations/${c.id}/drafts/${d.id}/${a}`, {
      method: "POST", body: a === "approve" ? { ...(text !== d.text ? { text } : {}), ...(subject !== (d.subject ?? "") ? { subject } : {}) } : {},
    }),
    onSuccess: (_r, a) => { toast.success(a === "approve" ? "Sent" : "Draft discarded"); void qc.invalidateQueries({ queryKey: ["channels", tid] }); },
    onError: (e) => toast.error(e instanceof ApiError && e.status === 409 ? "This draft was already handled." : errorText(e)),
  });
  return (
    <section className="border-t border-warning/30 bg-warning/5 px-5 py-3" aria-label="AI draft reply" data-testid="ai-draft">
      <div className="mb-2 flex items-center gap-2 text-[12.5px] font-medium"><Sparkles className="h-3.5 w-3.5 text-info" aria-hidden />Draft ready · the AI agent wrote this reply. Nothing is sent until a person approves it.</div>
      {canSend ? (
        <div className="space-y-2">
          {c.channel === "email" && <Input value={subject} onChange={(e) => setSubject(e.target.value)} aria-label="Draft subject" />}
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} aria-label="Draft reply" dir="auto" />
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="secondary" loading={decide.isPending && decide.variables === "discard"} onClick={() => decide.mutate("discard")}><X className="h-3.5 w-3.5" />Discard</Button>
            <Button size="sm" data-testid="draft-approve" disabled={!text.trim()} loading={decide.isPending && decide.variables === "approve"} onClick={() => decide.mutate("approve")}><Send className="h-3.5 w-3.5" />{text !== d.text || subject !== (d.subject ?? "") ? "Send edited reply" : "Approve and send"}</Button>
          </div>
        </div>
      ) : (
        <p className="whitespace-pre-wrap rounded-md border border-border bg-card px-3 py-2 text-[13px]" dir="auto">{d.text}</p>
      )}
    </section>
  );
}

function Bubble({ m, channel, tid, cid, showDay, agentName, names }: { m: Message; channel: Channel; tid: string; cid: string; showDay: boolean; agentName: string; names: Map<string, string> }) {
  const [formatted, setFormatted] = useState(false);
  const day = showDay && <div className="py-1 text-center text-[11px] font-medium uppercase tracking-wide text-muted-fg">{new Date(m.created_at).toLocaleDateString("en-GB", { timeZone: displayZone(), weekday: "short", day: "numeric", month: "short" })}</div>;
  if (m.author === "system") return <>{day}<p className="text-center text-[12px] text-muted-fg">{m.text}</p></>;
  const out = m.direction === "out";
  const t = new Date(m.created_at).toLocaleTimeString("en-GB", { timeZone: displayZone(), hour: "2-digit", minute: "2-digit" });
  const tick = !out ? null : m.status === "failed" ? <AlertCircle className="h-3.5 w-3.5 text-danger" /> : m.status === "read" ? <CheckCheck className="h-3.5 w-3.5 text-info" /> : m.status === "delivered" ? <CheckCheck className="h-3.5 w-3.5" /> : m.status === "sent" ? <Check className="h-3.5 w-3.5" /> : <Clock className="h-3 w-3" />;
  const email = channel === "email";
  return (
    <>
      {day}
      <div className={cn("flex", out ? "justify-end" : "justify-start")}>
        <div className={cn("max-w-[min(640px,85%)]", email && "w-full max-w-[720px]")}>
          {m.author === "bot" && <div className="mb-1 flex items-center justify-end gap-1 text-[11px] font-medium text-info dark:text-sky-300"><Bot className="h-3 w-3" aria-hidden />{m.content?.ai ? `${m.content.ai.agent_name || agentName} · AI agent` : "Automatic message"}</div>}
          {m.author === "agent" && (m.content?.ai_draft_id || (m.agent_user_id && names.get(m.agent_user_id))) && <div className="mb-1 text-right text-[11px] font-medium text-muted-fg">{(m.agent_user_id && names.get(m.agent_user_id)) || "Agent"}{m.content?.ai_draft_id ? " · approved the AI draft" : ""}</div>}
          <div className={cn(
            "rounded-2xl px-3.5 py-2 text-[13.5px] leading-relaxed shadow-sm",
            out ? (m.author === "bot" ? "rounded-br-md border border-info/20 bg-info/10" : "rounded-br-md bg-primary text-primary-fg") : "rounded-bl-md border border-border bg-card",
            email && "rounded-xl",
          )}>
            {email && m.content && (
              <div className={cn("mb-2 border-b pb-2 text-[12px]", out && m.author !== "bot" ? "border-white/20 text-primary-fg/80" : "border-border text-muted-fg")}>
                {m.content.subject && <div className={cn("text-[13px] font-semibold", out && m.author !== "bot" ? "text-primary-fg" : "text-fg")}>{m.content.subject}</div>}
                {m.content.from && <div>From {m.content.from}</div>}
                {m.content.cc && m.content.cc.length > 0 && <div>Cc {m.content.cc.join(", ")}</div>}
              </div>
            )}
            {m.content?.template && <div className="mb-1 flex items-center gap-1 text-[11px] opacity-80"><FileText className="h-3 w-3" />Template {m.content.template.name}</div>}
            {formatted && m.html ? (
              // Email HTML as received: rendered only in a sandbox with no scripts, no same-origin and no forms.
              <iframe title="Formatted email" sandbox="" srcDoc={m.html} className="h-96 w-full rounded-md bg-white" />
            ) : <div className="whitespace-pre-wrap break-words" dir="auto">{m.text || (m.html ? "(This email has only formatted content.)" : "")}</div>}
            {m.attachments && m.attachments.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {m.attachments.map((a) => (
                  <a key={a.id} href={`/api/v1/svc/channels/${base(tid)}/conversations/${cid}/attachments/${a.id}`} className={cn("inline-flex max-w-full items-center gap-1 rounded-md px-2 py-1 text-[12px]", out && m.author !== "bot" ? "bg-white/15" : "bg-muted")}>
                    <Paperclip className="h-3 w-3 shrink-0" /><span className="truncate">{a.filename}</span><span className="shrink-0 opacity-70">{Math.max(1, Math.round(a.size / 1024))} KB</span>
                  </a>
                ))}
              </div>
            )}
          </div>
          <div className={cn("mt-1 flex items-center gap-1.5 text-[11px] text-muted-fg", out && "justify-end")}>
            {email && m.html && <button type="button" className="underline-offset-2 hover:underline" onClick={() => setFormatted((v) => !v)}>{formatted ? "Show text" : "Show formatted"}</button>}
            <span>{t}</span>{tick}
          </div>
          {m.status === "failed" && <p className="mt-0.5 text-right text-[11.5px] text-danger">Not delivered{m.error ? `: ${m.error}` : ""}</p>}
        </div>
      </div>
    </>
  );
}

/** The reply box. stepIn: a supervisor writing into a conversation the AI agent is answering; the first
 * keystroke pauses the AI (POST typing) and sending takes the conversation over. */
function Composer({ tid, c, lastSubject, onSent, stepIn = false, agentName }: { tid: string; c: Conversation; lastSubject?: string; onSent: () => void; stepIn?: boolean; agentName?: string }) {
  const [text, setText] = useState("");
  const [subject, setSubject] = useState("");
  const [cc, setCc] = useState("");
  const [templateMode, setTemplateMode] = useState(c.channel === "whatsapp" && c.reply_window_open === false);
  const [tpl, setTpl] = useState<Template & { paramText: string }>({ name: "", language: c.language || "en", paramText: "" });
  const lastTyping = useRef(0);
  useEffect(() => { if (c.channel === "whatsapp" && c.reply_window_open === false) setTemplateMode(true); }, [c.channel, c.reply_window_open]);

  const send = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {};
      if (templateMode) body.template = { name: tpl.name.trim(), language: tpl.language.trim(), params: tpl.paramText ? tpl.paramText.split("|").map((s) => s.trim()) : [] };
      else body.text = text;
      if (c.channel === "email") {
        if (subject.trim()) body.subject = subject.trim();
        const list = cc.split(/[,;\s]+/).filter(Boolean);
        if (list.length) body.cc = list;
      }
      return svc<Message>("channels", `${base(tid)}/conversations/${c.id}/messages`, { method: "POST", body });
    },
    onSuccess: () => { setText(""); setCc(""); if (templateMode) setTpl((t) => ({ ...t, paramText: "" })); onSent(); },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "template_required") {
        setTemplateMode(true);
        toast.error("The 24-hour reply window has closed. Send an approved template to reopen it.");
      } else toast.error(errorText(e));
    },
  });
  const canSend = templateMode ? !!tpl.name.trim() && !!tpl.language.trim() : !!text.trim();
  const submit = (e?: FormEvent) => { e?.preventDefault(); if (canSend && !send.isPending) send.mutate(); };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const enterSends = c.channel !== "email" ? !e.shiftKey : e.metaKey || e.ctrlKey;
    if (e.key === "Enter" && enterSends) { e.preventDefault(); submit(); }
    if ((stepIn || c.channel === "chat") && Date.now() - lastTyping.current > 3000) {
      lastTyping.current = Date.now();
      svc("channels", `${base(tid)}/conversations/${c.id}/typing`, { method: "POST", body: {} }).catch(() => {});
    }
  };

  return (
    <form onSubmit={submit} className="border-t border-border bg-card px-5 py-3">
      {c.channel === "whatsapp" && (
        <div className="mb-2 flex items-center gap-2 text-[12px]">
          {c.reply_window_open === false ? <span className="text-warning">The customer last wrote over 24 hours ago, so WhatsApp only allows an approved template.</span>
            : <button type="button" className="text-muted-fg underline-offset-2 hover:underline" onClick={() => setTemplateMode((v) => !v)}>{templateMode ? "Write a message instead" : "Send a template"}</button>}
        </div>
      )}
      {c.channel === "email" && !templateMode && (
        <div className="mb-2 grid gap-2 sm:grid-cols-2">
          <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={lastSubject ? (lastSubject.startsWith("Re:") ? lastSubject : `Re: ${lastSubject}`) : "Subject"} aria-label="Subject" />
          <Input value={cc} onChange={(e) => setCc(e.target.value)} placeholder="Cc" aria-label="Cc" />
        </div>
      )}
      {templateMode ? (
        <div className="grid gap-2 sm:grid-cols-[1fr_90px_1.4fr_auto]">
          <Input value={tpl.name} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} placeholder="Template name" aria-label="Template name" />
          <Input value={tpl.language} onChange={(e) => setTpl({ ...tpl, language: e.target.value })} placeholder="en" aria-label="Template language" />
          <Input value={tpl.paramText} onChange={(e) => setTpl({ ...tpl, paramText: e.target.value })} placeholder="Values for {{1}} | {{2}} …" aria-label="Template values" />
          <Button type="submit" loading={send.isPending} disabled={!canSend}><Send className="h-4 w-4" />Send</Button>
        </div>
      ) : (
        <div className="flex items-end gap-2">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} rows={c.channel === "email" ? 5 : 2} placeholder={stepIn ? `Type to step in. ${agentName ?? "The AI agent"} pauses when you write.` : c.channel === "email" ? "Write your reply… (Ctrl+Enter to send)" : "Type a message… (Enter to send, Shift+Enter for a new line)"} data-testid="composer" className="min-h-0 flex-1 resize-none" aria-label="Message" dir="auto" />
          <Button type="submit" loading={send.isPending} disabled={!canSend} aria-label="Send"><Send className="h-4 w-4" /></Button>
        </div>
      )}
    </form>
  );
}

function CloseDialog({ tid, c, onClose }: { tid: string; c: Conversation; onClose: (done?: boolean) => void }) {
  const [disposition, setDisposition] = useState("");
  const [note, setNote] = useState("");
  const close = useMutation({
    mutationFn: () => svc("channels", `${base(tid)}/conversations/${c.id}/close`, { method: "POST", body: { disposition: disposition || undefined, note: note || undefined } }),
    onSuccess: () => { toast.success("Conversation closed"); onClose(true); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Close this conversation" description="The customer can write again; within the reopen window it comes back to you."
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button loading={close.isPending} onClick={() => close.mutate()}>Close conversation</Button></>}>
      <div className="space-y-3">
        <Field label="Outcome" htmlFor="cl-disp">
          <Select id="cl-disp" value={disposition} onValueChange={setDisposition} placeholder="Choose an outcome"
            options={["Resolved", "Information given", "Follow-up needed", "Escalated", "Sale", "Complaint", "Spam"].map((v) => ({ value: v, label: v }))} />
        </Field>
        <Field label="Note" htmlFor="cl-note"><Textarea id="cl-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything the next agent should know" /></Field>
      </div>
    </Dialog>
  );
}

function TransferDialog({ tid, c, onClose }: { tid: string; c: Conversation; onClose: (done?: boolean) => void }) {
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<Page<{ id: string; name: string; display_name: string; channels?: string[] }>>("acd", `tenants/${tid}/queues?limit=200`) });
  const [queue, setQueue] = useState("");
  const move = useMutation({
    mutationFn: () => svc("channels", `${base(tid)}/conversations/${c.id}/transfer`, { method: "POST", body: { queue_name: queue } }),
    onSuccess: () => { toast.success("Transferred"); onClose(true); },
    onError: (e) => toast.error(errorText(e)),
  });
  const opts = (queues.data?.items ?? []).filter((q) => !q.channels || q.channels.includes(c.channel)).map((q) => ({ value: q.name, label: q.display_name || q.name }));
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Transfer to another queue" description="The conversation leaves you and is offered to an agent in that queue."
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button loading={move.isPending} disabled={!queue} onClick={() => move.mutate()}>Transfer</Button></>}>
      <Field label="Queue" htmlFor="tr-q" hint={queues.error ? errorText(queues.error) : undefined}>
        <Select id="tr-q" value={queue} onValueChange={setQueue} options={opts} placeholder={queues.isLoading ? "Loading…" : "Choose a queue"} />
      </Field>
    </Dialog>
  );
}

function NewConversationDialog({ tid, accounts, onClose }: { tid: string; accounts: Account[]; onClose: (id?: string) => void }) {
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const acc = accounts.find((a) => a.id === accountId);
  const [to, setTo] = useState("");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");
  const [tpl, setTpl] = useState({ name: "", language: "en", params: "" });
  const start = useMutation({
    mutationFn: () => svc<{ conversation: Conversation }>("channels", `${base(tid)}/conversations`, {
      method: "POST",
      body: acc?.kind === "email"
        ? { account_id: accountId, to, name: name || undefined, subject, text }
        : acc?.kind === "sms"
        ? { account_id: accountId, to, name: name || undefined, text }
        : { account_id: accountId, to, name: name || undefined, template: { name: tpl.name, language: tpl.language, params: tpl.params ? tpl.params.split("|").map((s) => s.trim()) : [] } },
    }),
    onSuccess: (r) => { toast.success("Sent"); onClose(r.conversation.id); },
  });
  const err = (f: string) => (start.error instanceof ApiError ? start.error.fieldError(f) : undefined);
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title="New conversation" description="Write to a customer first by WhatsApp, SMS or email. It is assigned to you and not routed through a queue."
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button loading={start.isPending} onClick={() => start.mutate()}><Send className="h-4 w-4" />Send</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {start.error && !(start.error instanceof ApiError && start.error.errors.length) && <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[13px] text-danger sm:col-span-2">{errorText(start.error)}</p>}
        <Field label="From" htmlFor="nc-acc"><Select id="nc-acc" value={accountId} onValueChange={setAccountId} options={accounts.map((a) => ({ value: a.id, label: `${a.name} (${LABEL[a.kind]})` }))} /></Field>
        <Field label={acc?.kind === "email" ? "To (email)" : "To (phone, +country code)"} htmlFor="nc-to" error={err("to")}><Input id="nc-to" value={to} onChange={(e) => setTo(e.target.value)} placeholder={acc?.kind === "email" ? "name@example.com" : "+971501234567"} /></Field>
        <Field label="Customer name" htmlFor="nc-name"><Input id="nc-name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        {acc?.kind === "email" ? (
          <>
            <Field label="Subject" htmlFor="nc-sub" error={err("subject")}><Input id="nc-sub" value={subject} onChange={(e) => setSubject(e.target.value)} /></Field>
            <div className="sm:col-span-2"><Field label="Message" htmlFor="nc-text" error={err("text")}><Textarea id="nc-text" rows={6} value={text} onChange={(e) => setText(e.target.value)} /></Field></div>
          </>
        ) : acc?.kind === "sms" ? (
          <div className="sm:col-span-2"><Field label="Message" htmlFor="nc-text" error={err("text")} hint={`${text.length} characters${text.length > 160 ? `, sent as ${Math.ceil(text.length / 153)} parts` : ""}`}><Textarea id="nc-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} /></Field></div>
        ) : (
          <>
            <Field label="Template" htmlFor="nc-tpl" hint="WhatsApp starts a conversation only with an approved template." error={err("template")}><Input id="nc-tpl" value={tpl.name} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} placeholder="order_update" /></Field>
            <Field label="Language" htmlFor="nc-lang"><Input id="nc-lang" value={tpl.language} onChange={(e) => setTpl({ ...tpl, language: e.target.value })} /></Field>
            <Field label="Values" htmlFor="nc-params" hint="For {{1}}, {{2}}, … separated by |"><Input id="nc-params" value={tpl.params} onChange={(e) => setTpl({ ...tpl, params: e.target.value })} /></Field>
          </>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- what the AI used and did (P4-07)

const OUTCOME: Record<string, string> = { resolved: "Resolved by AI", handed_over: "Handed to a person", taken_over: "Taken over", abandoned: "Customer left", failed: "Failed" };
const HANDOVER: Record<string, string> = {
  draft_ready: "Draft waits for a person", customer_asked: "Customer asked for a person", transfer_to_agent: "The AI handed over",
  approval_needed: "Needs a supervisor's approval", topic: "Topic for people only", max_turns: "Turn limit reached", agent_unavailable: "AI agent not published",
  bot_error: "AI unavailable", tool_rounds: "Too many steps",
};

function AiSidePanel({ tid, c, isAdmin }: { tid: string; c: InboxItem; isAdmin: boolean }) {
  const ai = useAiPanel(tid, c.id, true);
  const p = ai.data;
  if (ai.isLoading) return <div className="border-b border-border p-5"><Skeleton className="h-24" /></div>;
  if (!p || (!p.session && p.steps.length === 0)) return null;
  const sources = p.steps.filter((x) => x.kind === "source");
  const actions = p.steps.filter((x) => x.kind === "action");
  const sess = p.session;
  const minutes = sess ? Math.max(1, Math.round(((sess.ended_at ? Date.parse(sess.ended_at) : Date.now()) - Date.parse(sess.started_at)) / 60000)) : null;
  const auditHref = (id: number) => `${tenantPath(tid, "audit")}?q=${encodeURIComponent(`conversation/${c.id}`)}#audit-${id}`;
  const list = (title: string, icon: ReactNode, rows: AiStep[], empty: string) => (
    <section className="mt-4">
      <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">{icon}{title}</h3>
      {rows.length === 0 ? <p className="text-[12.5px] text-muted-fg">{empty}</p> : (
        <ul className="space-y-2">
          {rows.map((x) => {
            const st = STEP_STATUS[x.status] ?? { label: x.status, tone: "neutral" as const };
            return (
              <li key={x.id} className="rounded-lg border border-border px-2.5 py-2 text-[12px]" data-testid="ai-used-row">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-medium">{x.label}</span>
                  {x.system && <B tone={x.system === "test_data" ? "neutral" : "primary"}>{SYSTEM[x.system]}</B>}
                </div>
                {x.summary && <div className="mt-0.5 truncate font-mono text-[11px] text-muted-fg" title={x.summary}>{x.summary}</div>}
                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-fg">
                  <B tone={st.tone}>{st.label}</B>
                  {x.ms !== null && <span>{x.ms} ms</span>}
                  <span className="flex-1" />
                  {isAdmin ? <Link to={auditHref(x.audit_id)} className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline" title="Open the audit log row"><ShieldCheck className="h-3 w-3" aria-hidden />Audit #{x.audit_id}</Link>
                    : <span className="inline-flex items-center gap-0.5" title="Recorded in the audit log"><ShieldCheck className="h-3 w-3" aria-hidden />Audit #{x.audit_id}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  return (
    <div className="border-b border-border p-5" data-testid="ai-panel">
      {sess && (
        <section className="rounded-xl border border-info/20 bg-info/5 p-3">
          <h3 className="flex items-center gap-1.5 text-[12.5px] font-semibold"><Sparkles className="h-3.5 w-3.5 text-info" aria-hidden />AI summary</h3>
          <p className="mt-1 text-[12.5px] text-fg/90" dir="auto">{sess.summary || (sess.state === "active" || sess.state === "paused" ? `${sess.agent_name} is talking with the customer.` : "No summary was written.")}</p>
          <div className="mt-2 flex flex-wrap gap-1.5" data-testid="ai-result-chips">
            {p.resolved_by === "ai" ? <B tone="success">Resolved by AI</B> : sess.outcome ? <B tone="neutral">{OUTCOME[sess.outcome] ?? sess.outcome}</B> : <B tone="info">{sess.state === "paused" ? "Paused" : "In progress"}</B>}
            {sess.handover_reason && <B tone="warning">{HANDOVER[sess.handover_reason] ?? sess.handover_reason}</B>}
            {minutes !== null && <B tone="neutral">{minutes} min</B>}
            <B tone="neutral">{sess.turns} {sess.turns === 1 ? "answer" : "answers"}</B>
            {sess.language && <B tone="neutral">{sess.language === "ar" ? "Arabic" : sess.language === "en" ? "English" : sess.language}</B>}
            <B tone="info"><Bot className="h-3 w-3" aria-hidden />{sess.agent_name}{sess.agent_version ? ` v${sess.agent_version}` : ""}</B>
          </div>
        </section>
      )}
      {list("What the AI used", <Database className="h-3 w-3" aria-hidden />, sources, "It answered without looking anything up.")}
      {list("What the AI did", <Wrench className="h-3 w-3" aria-hidden />, actions, "No actions in this conversation.")}
      <p className="mt-3 flex items-center gap-1 text-[11px] text-muted-fg"><History className="h-3 w-3" aria-hidden />Every row is in the audit log.</p>
    </div>
  );
}

// ---------------------------------------------------------------- customer

/** One call as a conversation (reporting, ADR 0022): who handled it, how it ended, the survey score. */
interface CallConversation {
  conversation_id: string;
  handled_by: "ai" | "agent" | "ai_then_agent" | "self_service" | "none" | null;
  resolved_by: "ai" | "agent" | "none" | null;
  outcome: string | null;
  csat: number | null;
}
const HANDLED: Record<string, string> = { ai: "AI agent", agent: "Agent", ai_then_agent: "AI agent, then an agent", self_service: "Self-service" };

function callSummary(v: CallConversation | undefined): string {
  if (!v) return "";
  const parts = [v.handled_by ? HANDLED[v.handled_by] : undefined,
    v.resolved_by === "ai" ? "resolved by AI" : v.outcome === "abandoned" ? "caller hung up" : undefined,
    v.csat ? `CSAT ${v.csat}/5` : undefined].filter(Boolean);
  return parts.join(" · ");
}

function CustomerPanel({ tid, c }: { tid: string; c: Conversation }) {
  const cust = c.customer;
  const timeline = useQuery({
    queryKey: ["channels", tid, "timeline", c.customer_id],
    queryFn: () => svc<{ items: TimelineItem[] | null }>("channels", `${base(tid)}/customers/${c.customer_id}/timeline?limit=30`),
    enabled: !!c.customer_id,
  });
  // Calls in the history carry who handled them (reporting's conversations); optional, so failures are quiet.
  const calls = useQuery({
    queryKey: ["reporting", tid, "customer-conversations", c.customer_id],
    queryFn: () => svc<{ items: CallConversation[] }>("reporting", `${base(tid)}/reporting/customers/${c.customer_id}/conversations?limit=50`),
    enabled: !!c.customer_id,
    retry: false,
  });
  const byCall = useMemo(() => new Map((calls.data?.items ?? []).map((v) => [v.conversation_id.toLowerCase(), v])), [calls.data]);
  return (
    <div className="p-5">
      <div className="flex flex-col items-center text-center">
        <Avatar name={custName(c)} size={56} />
        <div className="mt-3 text-[15px] font-semibold">{custName(c)}</div>
        {cust?.language && <div className="text-[12px] text-muted-fg">Speaks {cust.language === "ar" ? "Arabic" : cust.language === "en" ? "English" : cust.language}</div>}
      </div>
      {(cust?.identities ?? []).length > 0 && (
        <dl className="mt-5 space-y-2 text-[12.5px]">
          {(cust?.identities ?? []).filter((i) => i.kind !== "web_visitor").map((i) => (
            <div key={i.kind + i.value} className="flex items-center gap-2"><dt className="text-muted-fg">{i.kind === "phone" ? <Phone className="h-3.5 w-3.5" /> : i.kind === "email" ? <Mail className="h-3.5 w-3.5" /> : (() => { const I = CHANNEL_ICON[i.kind as Channel] ?? MessageSquare; return <I className="h-3.5 w-3.5" />; })()}</dt><dd className="min-w-0 truncate font-medium" title={i.value}>{i.kind === "phone" || i.kind === "email" ? i.value : `${CHANNEL_LABEL[i.kind as Channel] ?? i.kind} user`}</dd></div>
          ))}
        </dl>
      )}
      <h3 className="mb-2 mt-6 text-[11.5px] font-semibold uppercase tracking-wide text-muted-fg">History</h3>
      {timeline.isLoading ? <Skeleton className="h-24" /> : (timeline.data?.items ?? []).length === 0 ? <p className="text-[12.5px] text-muted-fg">Nothing before this.</p> : (
        <ol className="relative space-y-3 border-l border-border pl-4">
          {(timeline.data?.items ?? []).map((t, i) => {
            const I = t.kind === "call" ? (t.answered === false ? PhoneMissed : t.direction === "outbound" ? PhoneOutgoing : PhoneIncoming) : ICON[t.channel as Channel] ?? MessageSquare;
            return (
              <li key={i} className={cn(t.conversation_id === c.id && "opacity-60")}>
                <span className="absolute -left-[9px] mt-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-card ring-1 ring-border"><I className="h-2.5 w-2.5 text-muted-fg" /></span>
                <div className="text-[12.5px] font-medium">{t.kind === "call" ? `${t.answered === false ? "Missed call" : "Call"}${t.duration_sec ? ` · ${Math.round(t.duration_sec / 60)} min` : ""}` : t.subject || LABEL[t.channel as Channel] || t.channel}</div>
                {t.preview && <div className="line-clamp-2 text-[12px] text-muted-fg">{t.preview}</div>}
                {t.kind === "call" && t.call_id && byCall.has(t.call_id.toLowerCase()) && <div className="text-[12px] text-muted-fg" data-testid="call-summary">{callSummary(byCall.get(t.call_id.toLowerCase()))}</div>}
                <div className="text-[11px] text-muted-fg" title={dateTime(t.at)}>{relative(t.at)}{t.disposition ? ` · ${t.disposition}` : ""}</div>
              </li>
            );
          })}
        </ol>
      )}
      {c.channel !== "chat" && <p className="mt-6 text-[11.5px] text-muted-fg">Calls are matched to this customer by phone number.</p>}
    </div>
  );
}
