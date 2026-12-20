import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Activity, Bot, Code2, Copy, Globe, Mail, MoreHorizontal, Pencil, Plus, Power, Trash2 } from "lucide-react";
import { CHANNEL_ICON, type DigitalChannel } from "@/lib/channels";
import { ApiError, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Page } from "@/lib/types";
import { svc, ServiceGate } from "@/lib/svc";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useRegistryAgents } from "@/lib/aiAgentRegistry";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { CopyField, EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { ChatLinksSection } from "./ChatLinks";
import { REMINDER_KINDS, RemindersSection } from "./Reminders";

// ---- channels service shapes (services/channels/openapi.yaml) ----
export type Channel = DigitalChannel;
type Health = "unchecked" | "ok" | "degraded" | "down";
interface Account {
  id: string; kind: Channel; name: string; public_key: string; enabled: boolean; config: Record<string, unknown>;
  secret_fields: string[]; status: Health; status_detail?: string; last_checked_at: string | null;
  created_at: string; updated_at: string; webhook_url?: string; embed_code?: string;
}
interface AcdQueue { id: string; name: string; display_name: string; channels: string[] }

export const CHANNEL: Record<Channel, { label: string; icon: typeof Mail; noun: string; blurb: string }> = {
  chat: { label: "Web chat", icon: CHANNEL_ICON.chat, noun: "chat widget", blurb: "A chat window on your website, answered by agents (or an AI agent first)." },
  whatsapp: { label: "WhatsApp", icon: CHANNEL_ICON.whatsapp, noun: "WhatsApp number", blurb: "A WhatsApp Business number through Meta's Cloud API." },
  messenger: { label: "Messenger", icon: CHANNEL_ICON.messenger, noun: "Facebook Page", blurb: "Messages to your Facebook Page, through Meta's Messenger Platform." },
  instagram: { label: "Instagram", icon: CHANNEL_ICON.instagram, noun: "Instagram account", blurb: "Direct messages to an Instagram professional account linked to a Facebook Page." },
  telegram: { label: "Telegram", icon: CHANNEL_ICON.telegram, noun: "Telegram bot", blurb: "Private chats with your Telegram bot. Create one with @BotFather." },
  sms: { label: "SMS", icon: CHANNEL_ICON.sms, noun: "SMS number", blurb: "Text messages to and from a Twilio or Telnyx number." },
  email: { label: "Email", icon: CHANNEL_ICON.email, noun: "mailbox", blurb: "A shared mailbox read over IMAP and answered over SMTP." },
};
const HEALTH: Record<Health, { label: string; tone: "success" | "neutral" | "warning" | "danger" }> = {
  ok: { label: "Working", tone: "success" },
  unchecked: { label: "Not checked yet", tone: "neutral" },
  degraded: { label: "Degraded", tone: "warning" },
  down: { label: "Down", tone: "danger" },
};

/**
 * One form field of an account. `key` is a config key ("bot.enabled" for nested ones)
 * or, with secret, a write-only secret name.
 */
interface Spec {
  key: string; label: string; type?: "text" | "number" | "bool" | "select" | "textarea" | "lines" | "list" | "color";
  options?: Array<{ value: string; label: string }>; hint?: ReactNode; required?: boolean; placeholder?: string; secret?: boolean; half?: boolean;
}
const TLS = [{ value: "tls", label: "TLS" }, { value: "starttls", label: "STARTTLS" }, { value: "none", label: "None (not recommended)" }];

const KIND_FIELDS: Record<Channel, { title: string; fields: Spec[] }> = {
  chat: {
    title: "Widget",
    fields: [
      { key: "title", label: "Window title", placeholder: "Chat with us", half: true },
      { key: "subtitle", label: "Subtitle", placeholder: "We usually reply in a few minutes", half: true },
      { key: "color", label: "Brand colour", type: "color", half: true },
      { key: "position", label: "Position", type: "select", options: [{ value: "right", label: "Bottom right" }, { value: "left", label: "Bottom left" }], half: true },
      { key: "ask_name", label: "Ask for the visitor's name", type: "bool", half: true },
      { key: "ask_email", label: "Ask for the visitor's email", type: "bool", half: true },
      { key: "allowed_origins", label: "Websites allowed to show it", type: "lines", placeholder: "https://www.example.com", hint: "One per line. Leave empty to allow any site." },
    ],
  },
  whatsapp: {
    title: "WhatsApp Cloud API",
    fields: [
      { key: "phone_number_id", label: "Phone number ID", required: true, hint: "From WhatsApp Manager > API setup." , half: true },
      { key: "graph_version", label: "Graph API version", placeholder: "v21.0", half: true },
      { key: "access_token", label: "Access token", secret: true, hint: "A permanent system-user token with whatsapp_business_messaging." },
      { key: "app_secret", label: "App secret", secret: true, hint: "Used to verify that webhooks come from Meta.", half: true },
      { key: "verify_token", label: "Webhook verify token", secret: true, hint: "Any phrase; paste the same into Meta's webhook settings.", half: true },
    ],
  },
  messenger: {
    title: "Messenger Platform",
    fields: [
      { key: "page_id", label: "Facebook Page ID", required: true, hint: "Page settings > About > Page transparency, or Meta Business Suite.", half: true },
      { key: "graph_version", label: "Graph API version", placeholder: "v21.0", half: true },
      { key: "page_access_token", label: "Page access token", secret: true, hint: "A long-lived Page token with pages_messaging." },
      { key: "app_secret", label: "App secret", secret: true, hint: "Used to verify that webhooks come from Meta.", half: true },
      { key: "verify_token", label: "Webhook verify token", secret: true, hint: "Any phrase; paste the same into Meta's webhook settings.", half: true },
    ],
  },
  instagram: {
    title: "Instagram messaging",
    fields: [
      { key: "page_id", label: "Linked Facebook Page ID", required: true, hint: "The Page your Instagram professional account is connected to.", half: true },
      { key: "instagram_id", label: "Instagram account ID", hint: "Filled in by Check if left empty.", half: true },
      { key: "graph_version", label: "Graph API version", placeholder: "v21.0", half: true },
      { key: "page_access_token", label: "Page access token", secret: true, hint: "Needs instagram_basic and instagram_manage_messages." },
      { key: "app_secret", label: "App secret", secret: true, half: true },
      { key: "verify_token", label: "Webhook verify token", secret: true, half: true },
    ],
  },
  telegram: {
    title: "Telegram bot",
    fields: [
      { key: "bot_username", label: "Bot username", placeholder: "acme_support_bot", half: true },
      { key: "bot_token", label: "Bot token", secret: true, hint: "From @BotFather. Check connects the webhook for you.", half: true },
    ],
  },
  sms: {
    title: "SMS provider",
    fields: [
      { key: "provider", label: "Provider", type: "select", required: true, options: [{ value: "twilio", label: "Twilio" }, { value: "telnyx", label: "Telnyx" }], half: true },
      { key: "from_number", label: "Your number", required: true, placeholder: "+971501234567", half: true },
      { key: "account_sid", label: "Twilio account SID", placeholder: "AC…", hint: "Twilio only.", half: true },
      { key: "auth_token", label: "Twilio auth token", secret: true, hint: "Twilio only. Also verifies webhooks.", half: true },
      { key: "messaging_profile_id", label: "Telnyx messaging profile ID", hint: "Telnyx only.", half: true },
      { key: "api_key", label: "Telnyx API key", secret: true, hint: "Telnyx only.", half: true },
      { key: "public_key", label: "Telnyx public key", hint: "Telnyx only. Mission Control > Keys & credentials > Public key; verifies webhooks." },
    ],
  },
  email: {
    title: "Mailbox",
    fields: [
      { key: "address", label: "Address", placeholder: "support@example.com", half: true },
      { key: "display_name", label: "Sender name", placeholder: "Example Support", half: true },
      { key: "imap_host", label: "IMAP server", placeholder: "imap.example.com", half: true },
      { key: "imap_port", label: "IMAP port", type: "number", placeholder: "993", half: true },
      { key: "imap_tls", label: "IMAP security", type: "select", options: TLS, half: true },
      { key: "imap_username", label: "IMAP user", half: true },
      { key: "imap_password", label: "IMAP password", secret: true, half: true },
      { key: "imap_folder", label: "Folder", placeholder: "INBOX", half: true },
      { key: "smtp_host", label: "SMTP server", required: true, placeholder: "smtp.example.com", half: true },
      { key: "smtp_port", label: "SMTP port", type: "number", placeholder: "587", half: true },
      { key: "smtp_tls", label: "SMTP security", type: "select", options: TLS, half: true },
      { key: "smtp_username", label: "SMTP user", half: true },
      { key: "smtp_password", label: "SMTP password", secret: true, half: true },
      { key: "poll_seconds", label: "Check for mail every (seconds)", type: "number", placeholder: "30", half: true },
      { key: "mark_seen", label: "Mark fetched mail as read", type: "bool", half: true },
    ],
  },
};
/** SMS fields that apply to one provider only. */
const SMS_ONLY: Record<string, string> = { account_sid: "twilio", auth_token: "twilio", messaging_profile_id: "telnyx", api_key: "telnyx", public_key: "telnyx" };
const ROUTING: Spec[] = [
  { key: "priority", label: "Priority", type: "number", placeholder: "0", hint: "0 to 9; higher is answered first.", half: true },
  { key: "language", label: "Default language", type: "select", options: [{ value: "auto", label: "Detect" }, { value: "en", label: "English" }, { value: "ar", label: "Arabic" }], half: true },
  { key: "required_skills", label: "Required skills", type: "list", placeholder: "billing, vip", hint: "Comma-separated. Only agents with all of them are offered these conversations." },
  { key: "language_skills", label: "Route by detected language", type: "bool", hint: "Adds lang_<code> for a non-English language. Turn on only when agents have those skills." },
  { key: "reopen_window_hours", label: "Reopen a closed conversation within (hours)", type: "number", placeholder: "24", half: true },
  { key: "idle_close_minutes", label: "Close after customer silence (minutes)", type: "number", placeholder: "60", half: true },
];
const MESSAGES: Spec[] = [
  { key: "greeting_text", label: "Greeting", type: "textarea", placeholder: "Hi! How can we help?" },
  { key: "queued_text", label: "While waiting for an agent", type: "textarea", placeholder: "Thanks, an agent will be with you shortly." },
  { key: "offline_text", label: "When no one is available", type: "textarea", placeholder: "We're away right now. Leave a message and we'll get back to you." },
  { key: "closed_text", label: "When the conversation is closed", type: "textarea" },
];
const BOT: Spec[] = [
  { key: "bot.enabled", label: "An AI agent answers first", type: "bool", hint: "It hands over to a person when asked, or when it can't help." },
  { key: "bot.agent_id", label: "AI agent", type: "select", hint: "A published agent from AI agents brings its tools, languages and hand-over rules. Built-in uses the instructions below." },
  { key: "bot.email_auto_send", label: "Send the AI agent's email replies without a person", type: "bool", hint: "Off: every AI email reply waits as a draft until a person approves it in the Inbox." },
  { key: "bot.max_turns", label: "Hand over after (customer messages)", type: "number", placeholder: "6", half: true },
  { key: "bot.route", label: "AI gateway route", placeholder: "chat", half: true },
  { key: "bot.system_prompt", label: "Instructions for the AI agent", type: "textarea", placeholder: "You answer questions about our products. Be brief." },
];

/** Second line of an account card: what it is connected to. */
function whereText(a: Account): string {
  const c = (k: string) => get(a.config, k) as string | undefined;
  switch (a.kind) {
    case "email": return c("address") ?? "–";
    case "whatsapp": return `Number ID ${c("phone_number_id") ?? "–"}`;
    case "messenger": return `Page ${c("page_id") ?? "–"}`;
    case "instagram": return c("instagram_id") ? `Account ${c("instagram_id")}` : `Page ${c("page_id") ?? "–"}`;
    case "telegram": return c("bot_username") ? `@${c("bot_username")}` : "Bot";
    case "sms": return `${c("from_number") ?? "–"} via ${c("provider") === "telnyx" ? "Telnyx" : "Twilio"}`;
    default: return (get(a.config, "allowed_origins") as string[] | undefined)?.join(", ") || "Any website";
  }
}

const get = (o: Record<string, unknown>, k: string): unknown => k.split(".").reduce<unknown>((v, p) => (v && typeof v === "object" ? (v as Record<string, unknown>)[p] : undefined), o);

export function ChannelsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const qc = useQueryClient();
  const accounts = useQuery({ queryKey: ["channels", tid, "accounts"], queryFn: () => svc<Page<Account>>("channels", `tenants/${tid}/channel_accounts`) });
  const [editing, setEditing] = useState<{ kind: Channel; account?: Account } | null>(null);
  const [setup, setSetup] = useState<Account | null>(null);
  const [deleting, setDeleting] = useState<Account | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["channels", tid] });

  const toggle = useMutation({
    mutationFn: (a: Account) => svc("channels", `tenants/${tid}/channel_accounts/${a.id}`, { method: "PATCH", body: { enabled: !a.enabled } }),
    onSuccess: (_r, a) => { toast.success(a.enabled ? `${a.name} turned off` : `${a.name} turned on`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const check = useMutation({
    mutationFn: (a: Account) => svc<{ status: Health; detail: string | null }>("channels", `tenants/${tid}/channel_accounts/${a.id}/check`, { method: "POST", body: {} }),
    onSuccess: (r, a) => {
      if (r.status === "ok") toast.success(`${a.name} is working`);
      else toast.error(`${a.name}: ${HEALTH[r.status].label}${r.detail ? `. ${r.detail}` : ""}`);
      refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (a: Account) => svc("channels", `tenants/${tid}/channel_accounts/${a.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Channel deleted"); setDeleting(null); refresh(); },
    onError: (e, a) => {
      setDeleting(null);
      if (e instanceof ApiError && e.code === "account_in_use") {
        toast.error(`${a.name} has conversations, so it can't be deleted.`, a.enabled ? { action: { label: "Turn it off", onClick: () => toggle.mutate(a) } } : undefined);
      } else toast.error(errorText(e));
    },
  });

  const items = accounts.data?.items ?? [];
  const add = isAdmin && (
    <Menu>
      <MenuTrigger asChild><Button><Plus className="h-4 w-4" />Add channel</Button></MenuTrigger>
      <MenuContent>
        {(Object.keys(CHANNEL) as Channel[]).map((k) => {
          const C = CHANNEL[k];
          return <MenuItem key={k} icon={<C.icon className="h-4 w-4" />} onSelect={() => setEditing({ kind: k })}>{C.label}</MenuItem>;
        })}
      </MenuContent>
    </Menu>
  );

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Messaging channels"
        description="Website chat, WhatsApp, Messenger, Instagram, Telegram, SMS and mailboxes your agents answer. Conversations go through the same queues as calls."
        actions={add}
      />
      <ServiceGate service="channels">
        {accounts.isLoading ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-48" />)}</div>
        ) : accounts.error ? (
          <Card><EmptyState title="Channels could not be loaded" description={errorText(accounts.error)} /></Card>
        ) : items.length === 0 ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            {(Object.keys(CHANNEL) as Channel[]).map((k) => {
              const C = CHANNEL[k];
              return (
                <Card key={k} className="flex flex-col p-5">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary"><C.icon className="h-5 w-5" /></div>
                  <h3 className="mt-4 text-[15px] font-semibold">{C.label}</h3>
                  <p className="mt-1 flex-1 text-[13px] text-muted-fg">{C.blurb}</p>
                  {isAdmin ? <Button variant="secondary" className="mt-4 self-start" onClick={() => setEditing({ kind: k })}><Plus className="h-4 w-4" />Add {C.noun}</Button>
                    : <p className="mt-4 text-[12.5px] text-muted-fg">A tenant admin can add one.</p>}
                </Card>
              );
            })}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {items.map((a) => {
              const C = CHANNEL[a.kind];
              const h = HEALTH[a.status] ?? HEALTH.unchecked;
              const queue = get(a.config, "queue_name") as string | undefined;
              const bot = get(a.config, "bot.enabled") === true;
              const where = whereText(a);
              return (
                <Card key={a.id} className={cn("flex flex-col p-5", !a.enabled && "opacity-70")}>
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><C.icon className="h-5 w-5" /></div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[15px] font-semibold">{a.name}</div>
                      <div className="truncate text-[12.5px] text-muted-fg">{C.label} · {where}</div>
                    </div>
                    {isAdmin && <Switch checked={a.enabled} onCheckedChange={() => toggle.mutate(a)} />}
                  </div>
                  <div className="mt-4 flex flex-wrap gap-1.5">
                    {!a.enabled ? <Badge>Off</Badge> : a.kind !== "chat" && <Badge tone={h.tone}>{h.label}</Badge>}
                    {queue && <Badge>Queue {queue}</Badge>}
                    {bot && <Badge tone="info"><Bot className="mr-1 h-3 w-3" />AI first</Badge>}
                  </div>
                  {a.status_detail && a.status !== "ok" && <p className="mt-2 line-clamp-2 text-[12px] text-danger">{a.status_detail}</p>}
                  <div className="mt-auto flex items-center gap-2 pt-4 text-[12px] text-muted-fg">
                    <span className="flex-1">{a.kind !== "chat" && a.last_checked_at ? `Checked ${relative(a.last_checked_at)}` : ""}</span>
                    {a.kind !== "chat" && <Button size="sm" variant="ghost" loading={check.isPending && check.variables?.id === a.id} onClick={() => check.mutate(a)}><Activity className="h-3.5 w-3.5" />Check</Button>}
                    {a.kind !== "email" && <Button size="sm" variant="ghost" onClick={() => setSetup(a)}>{a.kind === "chat" ? <Code2 className="h-3.5 w-3.5" /> : <Globe className="h-3.5 w-3.5" />}{a.kind === "chat" ? "Embed" : "Webhook"}</Button>}
                    {isAdmin && (
                      <Menu>
                        <MenuTrigger asChild><Button size="iconSm" variant="ghost" aria-label={`More for ${a.name}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                        <MenuContent>
                          <MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={() => setEditing({ kind: a.kind, account: a })}>Edit</MenuItem>
                          <MenuItem icon={<Power className="h-4 w-4" />} onSelect={() => toggle.mutate(a)}>{a.enabled ? "Turn off" : "Turn on"}</MenuItem>
                          <MenuSeparator />
                          <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={() => setDeleting(a)}>Delete</MenuItem>
                        </MenuContent>
                      </Menu>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
        {!accounts.isLoading && !accounts.error && items.some((a) => a.kind === "chat") && <ChatLinksSection tid={tid} isAdmin={isAdmin} accounts={items} />}
        {!accounts.isLoading && !accounts.error && items.some((a) => (REMINDER_KINDS as readonly string[]).includes(a.kind)) && <RemindersSection tid={tid} isAdmin={isAdmin} accounts={items} />}
        {editing && <AccountDialog tid={tid} kind={editing.kind} account={editing.account} onClose={(saved) => { setEditing(null); if (saved && !editing.account && saved.kind !== "email") setSetup(saved); }} />}
        {setup && <SetupDialog account={setup} onClose={() => setSetup(null)} />}
        <ConfirmDelete
          open={!!deleting}
          title={`Delete ${deleting?.name}?`}
          description="It stops receiving messages at once. A channel that already has conversations can only be turned off, so its history stays."
          busy={remove.isPending}
          onCancel={() => setDeleting(null)}
          onConfirm={() => deleting && remove.mutate(deleting)}
        />
      </ServiceGate>
    </div>
  );
}

const SETUP: Partial<Record<Channel, { title: string; steps: string }>> = {
  whatsapp: { title: "Connect the WhatsApp webhook", steps: "In your Meta app, open WhatsApp > Configuration > Webhook, paste these, and subscribe to the messages field." },
  messenger: { title: "Connect the Messenger webhook", steps: "In your Meta app, open Messenger > Settings > Webhooks, paste these, add your Page, and subscribe to messages, message_deliveries, message_reads and message_echoes." },
  instagram: { title: "Connect the Instagram webhook", steps: "In your Meta app, open Instagram > Webhooks (or Messenger > Instagram settings), paste these and subscribe to messages. Allow access to messages in the Instagram app's privacy settings." },
  telegram: { title: "Connect the Telegram bot", steps: "Press Check on the card. It tells Telegram to send this bot's messages to the address below, so this system must be reachable over HTTPS from the internet." },
  sms: { title: "Connect your SMS number", steps: "Twilio: Phone Numbers > your number > Messaging > A message comes in: Webhook, HTTP POST. Telnyx: Messaging > your profile > Inbound webhook URL. Delivery reports are set per message." },
};

function SetupDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const chat = account.kind === "chat";
  const meta = account.kind === "whatsapp" || account.kind === "messenger" || account.kind === "instagram";
  const info = SETUP[account.kind];
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title={chat ? "Put the chat on your website" : info?.title ?? "Set up"}
      description={chat ? "Paste this before </body> on every page that should show the chat button." : info?.steps}
      footer={<Button onClick={onClose}>Done</Button>}>
      <div className="space-y-4">
        {chat && account.embed_code && (
          <div>
            <div className="mb-1 text-[12px] font-medium text-muted-fg">Embed code</div>
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-border bg-subtle p-3 font-mono text-[12.5px] leading-relaxed">{account.embed_code}</pre>
            <Button size="sm" variant="secondary" className="mt-2" onClick={() => navigator.clipboard?.writeText(account.embed_code!).then(() => toast.success("Embed code copied"), () => {})}><Copy className="h-3.5 w-3.5" />Copy code</Button>
          </div>
        )}
        {!chat && account.webhook_url && <CopyField label={account.kind === "sms" ? "Inbound message URL" : account.kind === "telegram" ? "Webhook address" : "Callback URL"} value={account.webhook_url} />}
        {meta && <p className="text-[12.5px] text-muted-fg">Verify token: the one you entered for this channel{account.secret_fields.includes("verify_token") ? "" : " (none is set yet; edit the channel to add one)"}.</p>}
        {!chat && account.webhook_url?.startsWith("http://") && <p className="text-[12.5px] text-warning">This address is not HTTPS. Meta, Telegram and SMS providers only deliver to a public HTTPS address; set the system's public URL first.</p>}
      </div>
    </Dialog>
  );
}

function AccountDialog({ tid, kind, account, onClose }: { tid: string; kind: Channel; account?: Account; onClose: (saved?: Account) => void }) {
  const qc = useQueryClient();
  const C = CHANNEL[kind];
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
  const queueOptions = (queues.data?.items ?? []).filter((q) => !q.channels || q.channels.includes(kind)).map((q) => ({ value: q.name, label: q.display_name || q.name }));
  const all = [...KIND_FIELDS[kind].fields, ...ROUTING, ...MESSAGES, ...BOT];
  // Published registry agents (ADR 0026); "auto" saves as no agent (the built-in assistant).
  const registry = useRegistryAgents(tid);
  const agentOptions = [{ value: "auto", label: "Built-in assistant" },
    ...(registry.data?.items ?? []).filter((a) => a.status === "published" || a.published_version !== null).map((a) => ({ value: a.agent_id, label: a.name }))];
  const [name, setName] = useState(account?.name ?? (kind === "chat" ? "Website chat" : kind === "email" ? "Support mailbox" : C.label));
  const [queue, setQueue] = useState((account && (get(account.config, "queue_name") as string)) ?? "");
  const [vals, setVals] = useState<Record<string, unknown>>(() => {
    const v: Record<string, unknown> = {};
    for (const f of all) if (!f.secret) v[f.key] = account ? get(account.config, f.key) : undefined;
    if (!account && kind === "chat") Object.assign(v, { position: "right", color: "#2563eb", ask_name: true });
    if (!account && kind === "sms") Object.assign(v, { provider: "twilio" });
    if (!account && kind === "email") Object.assign(v, { imap_tls: "tls", smtp_tls: "starttls", imap_port: 993, smtp_port: 587, mark_seen: true });
    return v;
  });
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const set = (k: string, v: unknown) => setVals((s) => ({ ...s, [k]: v }));

  const save = useMutation({
    mutationFn: async () => {
      const config: Record<string, unknown> = { queue_name: queue || null };
      for (const f of all) {
        if (f.secret) continue;
        let v = vals[f.key];
        if (f.type === "lines" && typeof v === "string") v = v.split("\n").map((s) => s.trim()).filter(Boolean);
        if (f.type === "list" && typeof v === "string") v = v.split(",").map((s) => s.trim()).filter(Boolean);
        if (f.type === "number" && v !== undefined && v !== "" && v !== null) v = Number(v);
        if (v === "" || v === "auto" || (Array.isArray(v) && v.length === 0)) v = null;
        const path = f.key.split(".");
        let o = config;
        for (const p of path.slice(0, -1)) o = (o[p] ??= {}) as Record<string, unknown>;
        // Creating: leave unset keys out. Editing: null removes them (JSON merge patch).
        if (v === undefined || v === null) { if (account) o[path.at(-1)!] = null; }
        else o[path.at(-1)!] = v;
      }
      const sec = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== ""));
      const body = { name, config, ...(Object.keys(sec).length ? { secrets: sec } : {}), ...(account ? {} : { kind, enabled: true }) };
      return account
        ? svc<Account>("channels", `tenants/${tid}/channel_accounts/${account.id}`, { method: "PATCH", body })
        : svc<Account>("channels", `tenants/${tid}/channel_accounts`, { method: "POST", body });
    },
    onSuccess: (a) => { toast.success(account ? "Channel saved" : `${C.label} added`); qc.invalidateQueries({ queryKey: ["channels", tid] }); onClose(a); },
  });
  const err = (k: string) => fe(save.error, k) ?? fe(save.error, `config.${k}`) ?? fe(save.error, `secrets.${k}`);
  const generalError = save.error && !(save.error instanceof ApiError && save.error.errors.length) ? errorText(save.error) : null;

  const field = (f: Spec) => {
    const id = `ch-${f.key.replace(/\./g, "-")}`;
    const v = vals[f.key];
    let input: ReactNode;
    if (f.secret) {
      const isSet = account?.secret_fields.includes(f.key);
      input = <Input id={id} type="password" autoComplete="new-password" value={secrets[f.key] ?? ""} placeholder={isSet ? "Saved. Type to replace it." : ""} onChange={(e) => setSecrets((s) => ({ ...s, [f.key]: e.target.value }))} />;
    } else if (f.type === "bool") {
      return (
        <div key={f.key} className={cn("flex items-start justify-between gap-3 rounded-lg border border-border px-3 py-2.5", !f.half && "sm:col-span-2")}>
          <div><label htmlFor={id} className="text-[13px] font-medium">{f.label}</label>{f.hint && <p className="mt-0.5 text-[12px] text-muted-fg">{f.hint}</p>}</div>
          <Switch id={id} checked={v === true} onCheckedChange={(c) => set(f.key, c)} />
        </div>
      );
    } else if (f.type === "select") {
      input = <Select id={id} value={(v as string) ?? ""} onValueChange={(x) => set(f.key, x)} options={f.options!} placeholder="Choose…" />;
    } else if (f.type === "textarea") {
      input = <Textarea id={id} rows={f.key === "bot.system_prompt" ? 4 : 2} value={(v as string) ?? ""} placeholder={f.placeholder} onChange={(e) => set(f.key, e.target.value)} />;
    } else if (f.type === "lines") {
      input = <Textarea id={id} rows={2} value={Array.isArray(v) ? v.join("\n") : ((v as string) ?? "")} placeholder={f.placeholder} onChange={(e) => set(f.key, e.target.value)} />;
    } else if (f.type === "color") {
      input = (
        <div className="flex items-center gap-2">
          <input type="color" aria-label={f.label} value={(v as string) || "#2563eb"} onChange={(e) => set(f.key, e.target.value)} className="h-9 w-11 cursor-pointer rounded-md border border-border bg-card p-1" />
          <Input id={id} value={(v as string) ?? ""} onChange={(e) => set(f.key, e.target.value)} className="font-mono" />
        </div>
      );
    } else {
      input = <Input id={id} type={f.type === "number" ? "number" : "text"} value={Array.isArray(v) ? v.join(", ") : v === undefined || v === null ? "" : String(v)} placeholder={f.placeholder} onChange={(e) => set(f.key, e.target.value)} />;
    }
    return (
      <div key={f.key} className={cn(!f.half && "sm:col-span-2")}>
        <Field label={f.required ? `${f.label} *` : f.label} htmlFor={id} hint={f.hint} error={err(f.key)}>{input}</Field>
      </div>
    );
  };
  const section = (title: string, fields: Spec[], extra?: ReactNode) => (
    <section className="border-t border-border pt-4 first:border-0 first:pt-0">
      <h3 className="mb-3 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">{title}</h3>
      <div className="grid gap-3 sm:grid-cols-2">{extra}{fields.map(field)}</div>
    </section>
  );

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={account ? `Edit ${account.name}` : `Add ${C.noun}`}
      description={C.blurb}
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button type="submit" form="channel-form" loading={save.isPending}>{account ? "Save" : "Add"}</Button></>}
    >
      <form id="channel-form" className="max-h-[62vh] space-y-5 overflow-y-auto pr-1" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {generalError && <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[13px] text-danger">{generalError}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name *" htmlFor="ch-name" error={err("name")}><Input id="ch-name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Queue" htmlFor="ch-queue" error={err("queue_name")} hint={queueOptions.length === 0 && !queues.isLoading ? `No queue takes ${C.label.toLowerCase()} yet. Add it to a queue's channels in Queues.` : undefined}>
            <Select id="ch-queue" value={queue} onValueChange={setQueue} options={queueOptions} placeholder={queues.isLoading ? "Loading…" : "Choose a queue"} />
          </Field>
        </div>
        {section(KIND_FIELDS[kind].title, KIND_FIELDS[kind].fields.filter((f) => kind !== "sms" || !SMS_ONLY[f.key] || SMS_ONLY[f.key] === vals.provider))}
        {section("Routing", ROUTING)}
        {section("Automatic messages", MESSAGES)}
        {section("AI agent", BOT.filter((f) => kind === "email" || f.key !== "bot.email_auto_send").map((f) => (f.key === "bot.agent_id" ? { ...f, options: agentOptions } : f)))}
      </form>
    </Dialog>
  );
}
