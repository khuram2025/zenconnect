import { useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  AlertCircle, AlertTriangle, Bookmark, BookmarkCheck, Copy, Download, FileText, Image as ImageIcon, Link2, Megaphone, MoreHorizontal,
  Pencil, Phone, PhoneCall, PhoneIncoming, PhoneOutgoing, Reply, SmilePlus, Trash2, Video,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { fileUrl, plainText, type Conversation, type FileRef, type Message, type Priority, type SharedFile, type TeamColor } from "@/lib/collab";
import { openMeeting } from "@/lib/meetings";
import { clock, fileSize, listTime } from "./text";

/** Shared pieces of the Team page's chat and channel views (bubbles, cards, reactions, actions). */

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🎉"];
export const EMOJI_GRID = [
  "😀", "😄", "😊", "😉", "😍", "🤔", "😅", "😂", "🙏", "👍", "👎", "👏", "🙌", "💪", "🎉", "🔥", "✅", "❌", "⚠️", "❤️",
  "👀", "☕", "📞", "📅", "⏰", "💡", "📌", "🚀", "🤝", "💯", "😮", "😢", "🙂", "😎",
];

// ---- team avatars -----------------------------------------------------------------

const TEAM_BG: Record<TeamColor, string> = {
  indigo: "from-indigo-500 to-blue-600",
  violet: "from-violet-500 to-fuchsia-600",
  sky: "from-sky-500 to-cyan-600",
  teal: "from-teal-500 to-emerald-600",
  emerald: "from-emerald-500 to-green-600",
  amber: "from-amber-500 to-orange-600",
  rose: "from-rose-500 to-pink-600",
  slate: "from-slate-500 to-slate-700",
};
export const TEAM_COLORS = Object.keys(TEAM_BG) as TeamColor[];

export function teamInitials(name: string) {
  const w = name.trim().split(/\s+/).filter(Boolean);
  return ((w[0]?.[0] ?? "") + (w.length > 1 ? w[w.length - 1]![0] : w[0]?.[1] ?? "")).toUpperCase();
}

/** A team's square avatar: its initials on its colour. */
export function TeamAvatar({ name, color, size = 32, className }: { name: string; color: TeamColor | undefined; size?: number; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center bg-gradient-to-br font-semibold text-white shadow-sm", TEAM_BG[color ?? "indigo"], className)}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.26), fontSize: Math.round(size * 0.38) }}
    >
      {teamInitials(name)}
    </span>
  );
}

// ---- importance ---------------------------------------------------------------------

/** "Important!" or "Urgent!" above a message, in words and colour. */
export function PriorityFlag({ p }: { p: Priority | undefined }) {
  if (!p || p === "normal") return null;
  return p === "urgent" ? (
    <span className="mb-0.5 inline-flex items-center gap-1 text-[11.5px] font-semibold uppercase tracking-wide text-rose-600 dark:text-rose-300">
      <AlertTriangle className="h-3.5 w-3.5" /> Urgent
    </span>
  ) : (
    <span className="mb-0.5 inline-flex items-center gap-1 text-[11.5px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
      <AlertCircle className="h-3.5 w-3.5" /> Important
    </span>
  );
}

export const priorityEdge = (p: Priority | undefined) =>
  p === "urgent" ? "border-l-[3px] border-l-rose-500" : p === "important" ? "border-l-[3px] border-l-amber-500" : "";

// ---- cards ----------------------------------------------------------------------------

export function CallCard({ m, onCall }: { m: Message; onCall: (ext: string) => void }) {
  const meta = m.meta as { number?: string; name?: string; direction?: string; queue?: string; duration_sec?: number };
  const Icon = meta.direction === "inbound" ? PhoneIncoming : meta.direction === "outbound" ? PhoneOutgoing : PhoneCall;
  return (
    <div className="my-1 flex max-w-md items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-sm">
      <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"><Icon className="h-[18px] w-[18px]" /></span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-semibold">{meta.name || meta.number || "Call"}</div>
        <div className="truncate text-[12px] text-muted-fg">
          {[meta.name && meta.number, meta.direction && `${meta.direction[0]!.toUpperCase()}${meta.direction.slice(1)} call`, meta.queue, meta.duration_sec ? `${Math.floor(meta.duration_sec / 60)}m ${meta.duration_sec % 60}s` : null].filter(Boolean).join(" · ")}
        </div>
      </div>
      {meta.number && <Button size="sm" variant="secondary" onClick={() => onCall(meta.number!)}><Phone className="h-3.5 w-3.5" /> Call</Button>}
    </div>
  );
}

/** A "Meet now" card: who started it and a Join button that opens the meeting in the workspace. */
export function MeetingCard({ m, who }: { m: Message; who: string }) {
  const meta = m.meta as { code?: string; title?: string };
  const code = meta.code ?? "";
  const pretty = code.length === 10 ? `${code.slice(0, 3)}-${code.slice(3, 7)}-${code.slice(7)}` : code;
  return (
    <div className="my-1 flex max-w-md items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-sm" data-testid="meeting-card">
      <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-sky-500/10 text-sky-700 dark:text-sky-300"><Video className="h-5 w-5" /></span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-semibold">{meta.title || "Meeting"}</div>
        <div className="truncate text-[12px] text-muted-fg">{who} started a meeting · {pretty}</div>
      </div>
      <Button size="sm" onClick={() => openMeeting(code)} aria-label={`Join ${meta.title || "the meeting"}`}>
        <Video className="h-3.5 w-3.5" /> Join
      </Button>
    </div>
  );
}

export function Attachments({ files, tid, cid }: { files: FileRef[]; tid: string; cid: string }) {
  const images = files.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.content_type));
  const others = files.filter((f) => !images.includes(f));
  return (
    <div className="mt-1 space-y-1.5">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {images.map((f) => {
            const w = f.width && f.height ? Math.min(320, f.width) : 240;
            const h = f.width && f.height ? Math.round((w / f.width) * f.height) : undefined;
            return (
              <a key={f.id} href={fileUrl(tid, cid, f.id)} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-lg border border-border bg-muted" title={f.filename}>
                <img src={fileUrl(tid, cid, f.id)} alt={f.filename} loading="lazy" style={{ width: w, height: h && h > 320 ? 320 : h, objectFit: "cover" }} />
              </a>
            );
          })}
        </div>
      )}
      {others.map((f) => (
        <a key={f.id} href={fileUrl(tid, cid, f.id, true)} className="flex max-w-sm items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 hover:bg-muted" download={f.filename}>
          <FileIcon type={f.content_type} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium">{f.filename}</span>
            <span className="block text-[11.5px] text-muted-fg">{fileSize(f.size)}</span>
          </span>
          <Download className="h-4 w-4 text-muted-fg" />
        </a>
      ))}
    </div>
  );
}

function FileIcon({ type }: { type: string }) {
  const Icon = type.startsWith("image/") ? ImageIcon : FileText;
  return <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"><Icon className="h-4 w-4" /></span>;
}

/** The Files tab: everything shared in a chat or channel. */
export function FilesTable({ files, tid, cid, names, loading }: { files: SharedFile[] | undefined; tid: string; cid: string; names: (id: string) => string; loading: boolean }) {
  if (loading) return <div className="p-6 text-[13px] text-muted-fg">Loading files…</div>;
  if (!files?.length) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-6 py-16 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary"><FileText className="h-6 w-6" /></span>
        <div className="text-[14px] font-semibold">No files yet</div>
        <p className="max-w-xs text-[12.5px] text-muted-fg">Files and pictures sent here show up in this list. Drag a file onto the conversation to share it.</p>
      </div>
    );
  }
  return (
    <div className="p-4">
      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" data-testid="files-list">
        {files.map((f) => (
          <li key={f.id} className="flex items-center gap-3 px-3 py-2.5">
            <FileIcon type={f.content_type} />
            <div className="min-w-0 flex-1">
              <a href={fileUrl(tid, cid, f.id, !f.content_type.startsWith("image/"))} target="_blank" rel="noopener noreferrer" className="block truncate text-[13px] font-medium hover:text-primary hover:underline">{f.filename}</a>
              <div className="truncate text-[11.5px] text-muted-fg">{f.sender_id ? names(f.sender_id) : "Someone"} · {listTime(f.sent_at)} · {fileSize(f.size)}</div>
            </div>
            <Tip label="Download">
              <a href={fileUrl(tid, cid, f.id, true)} download={f.filename} className="flex h-8 w-8 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg" aria-label={`Download ${f.filename}`}>
                <Download className="h-4 w-4" />
              </a>
            </Tip>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- reactions and actions ---------------------------------------------------------------

export function Reactions({ m, myId, names, onReact, className }: { m: Message; myId: string; names: (id: string) => string; onReact: (m: Message, e: string) => void; className?: string }) {
  if (!m.reactions.length) return null;
  return (
    <div className={cn("flex flex-wrap gap-1", className)}>
      {m.reactions.map((r) => {
        const meToo = r.user_ids.includes(myId);
        return (
          <Tip key={r.emoji} label={r.user_ids.map((u) => (u === myId ? "You" : names(u))).join(", ")}>
            <button
              onClick={() => onReact(m, r.emoji)}
              aria-pressed={meToo}
              aria-label={`${r.emoji} ${r.user_ids.length}, ${meToo ? "remove your reaction" : "react"}`}
              className={cn("inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[12.5px] shadow-sm", meToo ? "border-primary/40 bg-primary/10 text-primary dark:text-blue-200" : "border-border bg-card hover:bg-muted")}
            >
              <span>{r.emoji}</span>
              <span className="tabular text-[11.5px] font-medium">{r.user_ids.length}</span>
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

export function EmojiButton({ onPick, label, icon, className }: { onPick: (e: string) => void; label: string; icon: ReactNode; className?: string }) {
  return (
    <Popover.Root>
      <Popover.Trigger aria-label={label} title={label} className={cn("flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg", className)}>{icon}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={6} className="z-[60] grid w-[260px] grid-cols-7 gap-0.5 rounded-xl border border-border bg-card p-2 shadow-pop">
          {EMOJI_GRID.map((e) => (
            <Popover.Close key={e} onClick={() => onPick(e)} className="flex h-8 w-8 items-center justify-center rounded-md text-[18px] hover:bg-muted" aria-label={e}>{e}</Popover.Close>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface MessageActionsProps {
  m: Message;
  names: (id: string) => string;
  canReply: boolean;
  canEdit: boolean;
  canDelete: boolean;
  saved: boolean;
  replyLabel?: string;
  onReact: (m: Message, e: string) => void;
  onReply: (m: Message) => void;
  onEdit: (m: Message) => void;
  onDelete: (m: Message) => void;
  onSave: (m: Message, on: boolean) => void;
  onCopyLink?: (m: Message) => void;
  className?: string;
}

/** The hover bar on a message: quick reactions, reply, and a menu with edit, save, copy, delete. */
export function MessageActions({ m, names, canReply, canEdit, canDelete, saved, replyLabel = "Reply", onReact, onReply, onEdit, onDelete, onSave, onCopyLink, className }: MessageActionsProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cn("z-[3] flex items-center gap-0.5 rounded-xl border border-border bg-card p-0.5 shadow-pop", className)} data-open={open || undefined}>
      {QUICK_REACTIONS.slice(0, 5).map((e) => (
        <button key={e} onClick={() => onReact(m, e)} className="flex h-7 w-7 items-center justify-center rounded-md text-[15px] transition-transform hover:scale-110 hover:bg-muted" aria-label={`React ${e}`}>{e}</button>
      ))}
      <EmojiButton onPick={(e) => onReact(m, e)} label="More reactions" icon={<SmilePlus className="h-4 w-4" />} />
      <span className="mx-0.5 h-5 w-px bg-border" aria-hidden />
      {canReply && <IconAction label={replyLabel} onClick={() => onReply(m)}><Reply className="h-4 w-4" /></IconAction>}
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger aria-label="More actions" className="flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg">
          <MoreHorizontal className="h-4 w-4" />
        </MenuTrigger>
        <MenuContent>
          {canEdit && <MenuItem icon={<Pencil />} onSelect={() => onEdit(m)}>Edit</MenuItem>}
          <MenuItem icon={saved ? <BookmarkCheck /> : <Bookmark />} onSelect={() => onSave(m, !saved)}>{saved ? "Unsave" : "Save this message"}</MenuItem>
          {m.body && (
            <MenuItem icon={<Copy />} onSelect={() => { void navigator.clipboard?.writeText(plainText(m.body, names)); toast.success("Copied"); }}>Copy text</MenuItem>
          )}
          {onCopyLink && <MenuItem icon={<Link2 />} onSelect={() => onCopyLink(m)}>Copy link</MenuItem>}
          {canDelete && (
            <>
              <MenuSeparator />
              <MenuItem icon={<Trash2 />} danger onSelect={() => onDelete(m)}>Delete</MenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
    </div>
  );
}

export function IconAction({ label, onClick, children, danger }: { label: string; onClick: () => void; children: ReactNode; danger?: boolean }) {
  return (
    <Tip label={label}>
      <button onClick={onClick} aria-label={label} className={cn("flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg", danger && "hover:text-danger")}>
        {children}
      </button>
    </Tip>
  );
}

// ---- system lines -------------------------------------------------------------------

export function SystemLine({ m, names, myId, conv }: { m: Message; names: (id: string) => string; myId: string; conv: Pick<Conversation, "kind"> }) {
  const who = (id: string | null | undefined) => (!id ? "Someone" : id === myId ? "You" : names(id));
  const meta = m.meta as { action?: string; title?: string; topic?: string; user_ids?: string[]; user_id?: string };
  const noun = conv.kind === "channel" ? "channel" : "group";
  let text = "";
  switch (meta.action) {
    case "team_created": text = `${who(m.sender_id)} created the team “${meta.title}”`; break;
    case "created": text = conv.kind === "channel" ? `${who(m.sender_id)} created the channel “${meta.title}”` : `${who(m.sender_id)} created “${meta.title}”`; break;
    case "members_added": text = `${who(m.sender_id)} added ${(meta.user_ids ?? []).map((u) => (u === myId ? "you" : names(u))).join(", ")}`; break;
    case "renamed": text = `${who(m.sender_id)} renamed the ${noun} to “${meta.title}”`; break;
    case "topic_changed": text = meta.topic ? `${who(m.sender_id)} set the description: ${meta.topic}` : `${who(m.sender_id)} cleared the description`; break;
    case "member_removed": text = `${who(m.sender_id)} removed ${meta.user_id === myId ? "you" : names(meta.user_id ?? "")}`; break;
    case "member_left": text = `${who(m.sender_id)} left`; break;
    default: text = "The conversation changed";
  }
  return (
    <div className="my-3 flex items-center gap-3 text-[12px] text-muted-fg" role="note">
      <span className="h-px flex-1 bg-border" />
      <span className="flex items-center gap-1.5">{conv.kind === "announcement" && <Megaphone className="h-3 w-3" />}{text} · {clock(m.created_at)}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export function TypingDots() {
  return (
    <span className="inline-flex gap-0.5" aria-hidden>
      {[0, 1, 2].map((i) => <span key={i} className="h-1 w-1 animate-bounce rounded-full bg-muted-fg" style={{ animationDelay: `${i * 120}ms` }} />)}
    </span>
  );
}

/** A tab in a conversation header (Chat, Posts, Files, About). */
export function HeaderTab({ active, onClick, children, count }: { active: boolean; onClick: () => void; children: ReactNode; count?: number }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "relative -mb-px inline-flex h-10 items-center gap-1.5 border-b-2 px-1 text-[13px] font-medium transition-colors",
        active ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg",
      )}
    >
      {children}
      {count !== undefined && count > 0 && <span className="rounded-full bg-muted px-1.5 text-[11px] leading-[18px] text-muted-fg">{count}</span>}
    </button>
  );
}
