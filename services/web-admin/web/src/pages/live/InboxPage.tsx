import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle, ArrowRightLeft, Bot, Check, CheckCheck, Clock, FileText, Inbox, Loader2, Mail, MessageSquare,
  Paperclip, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Plus, Send,
} from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Page } from "@/lib/types";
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
  content?: { from?: string; to?: string[]; cc?: string[]; subject?: string; template?: Template };
  status: "received" | "queued" | "sent" | "delivered" | "read" | "failed"; error?: string; created_at: string;
  attachments?: Array<{ id: string; filename: string; content_type: string; size: number }>;
}
interface TimelineItem {
  kind: "conversation" | "call"; at: string; conversation_id?: string; channel: Channel | "voice"; status?: string; subject?: string;
  preview?: string; disposition?: string; direction?: string; number?: string; duration_sec?: number; answered?: boolean;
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
type View = "mine" | "open" | "closed";
const base = (tid: string) => `tenants/${tid}`;
const custName = (c?: Conversation | null) => c?.customer?.display_name || c?.customer?.identities?.[0]?.value || "Customer";

export function InboxPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const isSup = roles.has("supervisor") || roles.has("tenant_admin");
  const [view, setView] = useState<View>("mine");
  const [channel, setChannel] = useState<"" | Channel>("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);

  const statusFor: Record<View, string> = { mine: "offered,assigned", open: "bot,queued,offered,assigned,backlog", closed: "closed" };
  const qs = new URLSearchParams({ status: statusFor[view], limit: "100" });
  // The service shows an agent only what is offered or assigned to them; a supervisor's "Mine" is filtered below.
  if (channel) qs.set("channel", channel);
  const list = useQuery({
    queryKey: ["channels", tid, "conversations", view, channel],
    queryFn: () => svc<Page<Conversation>>("channels", `${base(tid)}/conversations?${qs}`),
    refetchInterval: 5000,
  });
  const accounts = useQuery({
    queryKey: ["channels", tid, "accounts"],
    queryFn: () => svc<Page<Account>>("channels", `${base(tid)}/channel_accounts`),
    enabled: isSup,
  });
  const items = useMemo(() => {
    const all = list.data?.items ?? [];
    // "Mine" for a supervisor: only what is offered or assigned to them.
    return view === "mine" && isSup ? all.filter((c) => c.user_id === me?.user.id || offeredTo(c, me?.user.id)) : all;
  }, [list.data, view, isSup, me?.user.id]);
  const open = items.find((c) => c.id === openId) ?? null;

  useEffect(() => {
    if (!openId && items.length > 0) setOpenId(items[0]!.id);
  }, [items, openId]);

  return (
    <ServiceGate service="channels">
      <div className="grid h-[calc(100vh-56px)] grid-cols-1 md:grid-cols-[320px_1fr] xl:grid-cols-[320px_1fr_300px]">
        {/* ---- list ---- */}
        <aside className={cn("flex min-h-0 flex-col border-r border-border bg-card", openId && "hidden md:flex")}>
          <div className="space-y-3 border-b border-border px-4 pb-3 pt-4">
            <div className="flex items-center justify-between">
              <h1 className="text-[17px] font-semibold tracking-tight">Inbox</h1>
              {isSup && (accounts.data?.items ?? []).some((a) => STARTABLE.includes(a.kind) && a.enabled) && (
                <Button size="sm" variant="secondary" onClick={() => setComposing(true)}><Plus className="h-3.5 w-3.5" />New</Button>
              )}
            </div>
            <div className="-mb-4">
              <Tabs value={view} onChange={(v) => { setView(v); setOpenId(null); }} tabs={[{ id: "mine", label: "Mine" }, ...(isSup ? [{ id: "open" as const, label: "All open" }] : []), { id: "closed", label: "Closed" }]} />
            </div>
            <Select value={channel || "all"} onValueChange={(v) => { setChannel(v === "all" ? "" : (v as Channel)); setOpenId(null); }}
              options={[{ value: "all", label: "All channels" }, ...DIGITAL.map((c) => ({ value: c, label: CHANNEL_LABEL[c] }))]} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
            {list.isLoading ? (
              <div className="space-y-2 p-3">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>
            ) : list.error ? (
              <EmptyState icon={<AlertCircle />} title="Conversations could not be loaded" description={errorText(list.error)} />
            ) : items.length === 0 ? (
              <EmptyState icon={<Inbox />} title={view === "closed" ? "Nothing closed yet" : "All caught up"} description={view === "mine" ? "New chats, messages and emails are offered here when you are available." : undefined} />
            ) : (
              <ul>
                {items.map((c) => <ConversationRow key={c.id} c={c} active={c.id === openId} mine={offeredTo(c, me?.user.id)} onClick={() => setOpenId(c.id)} />)}
              </ul>
            )}
          </div>
        </aside>

        {/* ---- thread ---- */}
        <main className={cn("min-h-0 min-w-0 flex-col bg-subtle", openId ? "flex" : "hidden md:flex")}>
          {open ? <Thread key={open.id} tid={tid} c={open} meId={me?.user.id ?? ""} onBack={() => setOpenId(null)} /> : (
            <div className="flex flex-1 items-center justify-center"><EmptyState icon={<MessageSquare />} title="Pick a conversation" description="Chats, messages and emails from your queues show up on the left." /></div>
          )}
        </main>

        {/* ---- customer ---- */}
        <aside className="hidden min-h-0 flex-col overflow-y-auto border-l border-border bg-card scroll-thin xl:flex">
          {open ? <CustomerPanel tid={tid} c={open} /> : null}
        </aside>
      </div>
      {composing && <NewConversationDialog tid={tid} accounts={(accounts.data?.items ?? []).filter((a) => STARTABLE.includes(a.kind) && a.enabled)} onClose={(id) => { setComposing(false); if (id) { setView("mine"); setOpenId(id); } }} />}
    </ServiceGate>
  );
}

function ConversationRow({ c, active, mine, onClick }: { c: Conversation; active: boolean; mine: boolean; onClick: () => void }) {
  const Icon = ICON[c.channel];
  const st = STATUS[c.status];
  return (
    <li>
      <button type="button" onClick={onClick} className={cn("flex w-full items-start gap-3 border-b border-border px-4 py-3 text-left transition-colors", active ? "bg-primary/5" : "hover:bg-muted/60")}>
        <div className="relative">
          <Avatar name={custName(c)} size={36} />
          <span className="absolute -bottom-1 -right-1 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-card ring-1 ring-border"><Icon className="h-3 w-3 text-muted-fg" /></span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", mine ? "font-semibold" : "font-medium")}>{custName(c)}</span>
            <span className="shrink-0 text-[11px] text-muted-fg">{relative(c.last_message_at ?? c.created_at)}</span>
          </div>
          <div className="truncate text-[12.5px] text-muted-fg">{c.subject || LABEL[c.channel]}{c.queue_name ? ` · ${c.queue_name}` : ""}</div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <Badge tone={st.tone}>{mine ? "Offered to you" : st.label}</Badge>
            {c.channel === "whatsapp" && c.status === "assigned" && c.reply_window_open === false && <Badge tone="warning">Template only</Badge>}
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

function Thread({ tid, c, meId, onBack }: { tid: string; c: Conversation; meId: string; onBack: () => void }) {
  const qc = useQueryClient();
  const path = `${base(tid)}/conversations/${c.id}`;
  const detail = useQuery({ queryKey: ["channels", tid, "conversation", c.id], queryFn: () => svc<Conversation>("channels", path), refetchInterval: 5000, initialData: c });
  const conv = detail.data ?? c;
  const messages = useQuery({
    queryKey: ["channels", tid, "messages", c.id],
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
    refetchInterval: 3000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["channels", tid] });
  const act = useMutation({
    mutationFn: ({ action, body }: { action: "accept" | "decline"; body?: unknown }) => svc<Conversation>("channels", `${path}/${action}`, { method: "POST", body: body ?? { attempt: conv.offer_attempt } }),
    onSuccess: (_r, v) => { if (v.action === "accept") toast.success("It's yours. Say hello."); refresh(); },
    onError: (e) => { toast.error(e instanceof ApiError && e.status === 409 ? "This offer has moved on." : errorText(e)); refresh(); },
  });
  const [closing, setClosing] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const left = useCountdown(conv.status === "offered" ? conv.offer_expires_at : null);
  const offeredToMe = offeredTo(conv, meId);
  const shared = (conv.offer_candidates?.length ?? 0) > 1;
  const mineOpen = conv.status === "assigned" && conv.user_id === meId;
  const Icon = ICON[conv.channel];

  const scroller = useRef<HTMLDivElement>(null);
  const count = messages.data?.length ?? 0;
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [count]);

  return (
    <>
      <header className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-5 py-3">
        <button type="button" className="text-[13px] text-muted-fg md:hidden" onClick={onBack}>← Back</button>
        <Avatar name={custName(conv)} size={36} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">{custName(conv)}</div>
          <div className="flex items-center gap-1.5 truncate text-[12px] text-muted-fg"><Icon className="h-3.5 w-3.5" />{LABEL[conv.channel]}{conv.queue_name ? ` · ${conv.queue_name}` : ""}{conv.language ? ` · ${conv.language.toUpperCase()}` : ""}</div>
        </div>
        <Badge tone={STATUS[conv.status].tone}>{STATUS[conv.status].label}</Badge>
        {mineOpen && (
          <>
            <Button size="sm" variant="secondary" onClick={() => setTransferring(true)}><ArrowRightLeft className="h-3.5 w-3.5" />Transfer</Button>
            <Button size="sm" onClick={() => setClosing(true)}><Check className="h-3.5 w-3.5" />Close</Button>
          </>
        )}
      </header>

      {offeredToMe && (
        <div className="flex flex-wrap items-center gap-3 border-b border-primary/20 bg-primary/5 px-5 py-3">
          <div className="flex-1 text-[13px]"><span className="font-semibold">{shared ? `New ${LABEL[conv.channel].toLowerCase()} for your team. First to accept gets it.` : `New ${LABEL[conv.channel].toLowerCase()} for you.`}</span>{left !== null && <span className="text-muted-fg"> Offer ends in {left >= 60 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : `${left}s`}.</span>}</div>
          <Button size="sm" variant="secondary" loading={act.isPending && act.variables?.action === "decline"} onClick={() => act.mutate({ action: "decline" })}>Decline</Button>
          <Button size="sm" variant="success" data-testid="inbox-accept" loading={act.isPending && act.variables?.action === "accept"} onClick={() => act.mutate({ action: "accept" })}><Check className="h-3.5 w-3.5" />Accept</Button>
        </div>
      )}

      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-5 scroll-thin">
        {messages.isLoading ? <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-muted-fg" /></div>
          : (messages.data ?? []).length === 0 ? <p className="py-10 text-center text-[13px] text-muted-fg">No messages yet.</p>
          : (messages.data ?? []).map((m, i, all) => <Bubble key={m.id} m={m} channel={conv.channel} tid={tid} cid={conv.id} showDay={i === 0 || new Date(all[i - 1]!.created_at).toDateString() !== new Date(m.created_at).toDateString()} />)}
        {conv.status === "closed" && <p className="pt-2 text-center text-[12px] text-muted-fg">Closed {conv.closed_at ? relative(conv.closed_at) : ""}{conv.disposition ? ` · ${conv.disposition}` : ""}</p>}
      </div>

      {mineOpen ? <Composer tid={tid} c={conv} lastSubject={[...(messages.data ?? [])].reverse().find((m) => m.content?.subject)?.content?.subject} onSent={() => qc.invalidateQueries({ queryKey: ["channels", tid, "messages", c.id] })} />
        : conv.status !== "closed" && !offeredToMe && <p className="border-t border-border bg-card px-5 py-3 text-[12.5px] text-muted-fg">{conv.status === "assigned" ? "Another agent is handling this conversation." : conv.status === "bot" ? "The AI agent is handling this conversation." : "Waiting for an agent."}</p>}

      {closing && <CloseDialog tid={tid} c={conv} onClose={(done) => { setClosing(false); if (done) refresh(); }} />}
      {transferring && <TransferDialog tid={tid} c={conv} onClose={(done) => { setTransferring(false); if (done) refresh(); }} />}
    </>
  );
}

function Bubble({ m, channel, tid, cid, showDay }: { m: Message; channel: Channel; tid: string; cid: string; showDay: boolean }) {
  const [formatted, setFormatted] = useState(false);
  const day = showDay && <div className="py-1 text-center text-[11px] font-medium uppercase tracking-wide text-muted-fg">{new Date(m.created_at).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}</div>;
  if (m.author === "system") return <>{day}<p className="text-center text-[12px] text-muted-fg">{m.text}</p></>;
  const out = m.direction === "out";
  const t = new Date(m.created_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const tick = !out ? null : m.status === "failed" ? <AlertCircle className="h-3.5 w-3.5 text-danger" /> : m.status === "read" ? <CheckCheck className="h-3.5 w-3.5 text-info" /> : m.status === "delivered" ? <CheckCheck className="h-3.5 w-3.5" /> : m.status === "sent" ? <Check className="h-3.5 w-3.5" /> : <Clock className="h-3 w-3" />;
  const email = channel === "email";
  return (
    <>
      {day}
      <div className={cn("flex", out ? "justify-end" : "justify-start")}>
        <div className={cn("max-w-[min(640px,85%)]", email && "w-full max-w-[720px]")}>
          {m.author === "bot" && <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-info"><Bot className="h-3 w-3" />AI agent</div>}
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
            ) : <div className="whitespace-pre-wrap break-words">{m.text || (m.html ? "(This email has only formatted content.)" : "")}</div>}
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

function Composer({ tid, c, lastSubject, onSent }: { tid: string; c: Conversation; lastSubject?: string; onSent: () => void }) {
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
    if (c.channel === "chat" && Date.now() - lastTyping.current > 3000) {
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
          <Textarea value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} rows={c.channel === "email" ? 5 : 2} placeholder={c.channel === "email" ? "Write your reply… (Ctrl+Enter to send)" : "Type a message… (Enter to send, Shift+Enter for a new line)"} className="min-h-0 flex-1 resize-none" aria-label="Message" />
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

// ---------------------------------------------------------------- customer

function CustomerPanel({ tid, c }: { tid: string; c: Conversation }) {
  const cust = c.customer;
  const timeline = useQuery({
    queryKey: ["channels", tid, "timeline", c.customer_id],
    queryFn: () => svc<{ items: TimelineItem[] | null }>("channels", `${base(tid)}/customers/${c.customer_id}/timeline?limit=30`),
    enabled: !!c.customer_id,
  });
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
