import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle, AlertTriangle, AtSign, Bold, Code, FileText, Italic, Link2, List, ListOrdered, Loader2, Paperclip, Pencil, Quote, Reply,
  Send, Smile, Strikethrough, Type, X,
} from "lucide-react";
import * as Popover from "@radix-ui/react-popover";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import {
  byActivity, collab, pageKey, plainText, uploadFile, useCollab, type Conversation, type FileRef, type Message, type MessagePage, type Person, type Priority,
} from "@/lib/collab";
import { PresenceAvatar, presenceText } from "./presence";
import { decodeMentions, encodeMentions, fileSize } from "./text";
import { EmojiButton } from "./bits";

/**
 * The rich message box for chats, channel posts and thread replies: a formatting bar (bold, italic,
 * strikethrough, lists, quote, code, link; written as light markdown that MessageText renders),
 * @mentions, emoji, files (pick, paste or drop), importance (important, urgent) and, for a new channel
 * post, a subject. Drafts are kept per conversation and thread while the page is open.
 */

export interface ComposerHandle { focus: () => void; addFiles: (f: File[]) => void; retry: (m: Message) => void }

interface Upload { key: string; file: File; preview: string | null; ref: FileRef | null; error: string | null }

const drafts = new Map<string, string>();

export type ComposerMode = "chat" | "post" | "reply";

export const Composer = forwardRef<ComposerHandle, {
  conv: Conversation;
  people: Map<string, Person>;
  myId: string;
  /** Who or where the message goes, for the placeholder ("Message Sara", "Reply"). */
  placeholder: string;
  mode: ComposerMode;
  threadRoot?: string;
  replyTo?: Message | null;
  editing?: Message | null;
  names: (id: string) => string;
  onCancelReply?: () => void;
  onCancelEdit?: () => void;
  onEditLast?: () => void;
  /** After a send (a new post closes its box). */
  onSent?: () => void;
  onCancel?: () => void;
  autoFocus?: boolean;
  compact?: boolean;
}>(function Composer({ conv, people, myId, placeholder, mode, threadRoot, replyTo = null, editing = null, names, onCancelReply, onCancelEdit, onEditLast, onSent, onCancel, autoFocus, compact }, ref) {
  const c = useCollab()!;
  const tid = c.tid;
  const qc = useQueryClient();
  const draftKey = `${conv.id}:${threadRoot ?? mode}`;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [subject, setSubject] = useState("");
  const [priority, setPriority] = useState<Priority>("normal");
  const [format, setFormat] = useState(mode === "post");
  const picked = useRef(new Map<string, string>());
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [mention, setMention] = useState<{ q: string; start: number; index: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);
  const [saving, setSaving] = useState(false);
  // In a new post, Enter makes a new line and Ctrl+Enter posts (a post is usually longer).
  const enterSends = mode !== "post";

  useEffect(() => {
    drafts.set(draftKey, text);
  }, [text, draftKey]);
  useEffect(() => {
    if (autoFocus) setTimeout(() => area.current?.focus());
  }, [autoFocus]);

  // Editing loads the message into the box.
  const beforeEdit = useRef<string | null>(null);
  useEffect(() => {
    if (editing) {
      beforeEdit.current = text;
      const d = decodeMentions(editing.body, names);
      picked.current = d.picked;
      setText(d.text);
      setSubject(editing.subject ?? "");
      setTimeout(() => {
        area.current?.focus();
        area.current?.setSelectionRange(d.text.length, d.text.length);
      });
    } else if (beforeEdit.current !== null) {
      setText(beforeEdit.current);
      beforeEdit.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.id]);

  // Grow with the text, up to about ten lines.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(mode === "post" ? 300 : 220, Math.max(el.scrollHeight, mode === "post" ? 72 : 0))}px`;
  }, [text, mode]);

  const members = useMemo(
    () => conv.members.map((m) => people.get(m.user_id)).filter((p): p is Person => !!p && p.user_id !== myId),
    [conv.members, people, myId],
  );
  const matches = useMemo(() => {
    if (!mention) return [];
    const q = mention.q.toLowerCase();
    return members.filter((p) => p.display_name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) || p.display_name.toLowerCase().startsWith(q)).slice(0, 6);
  }, [mention, members]);

  const addFiles = useCallback(
    (files: File[]) => {
      for (const file of files.slice(0, 10)) {
        if (file.size > 10 * 1024 * 1024) {
          toast.error(`${file.name} is larger than 10 MB`);
          continue;
        }
        const k = crypto.randomUUID();
        const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
        setUploads((u) => [...u, { key: k, file, preview, ref: null, error: null }]);
        uploadFile(tid, conv.id, file)
          .then((r) => setUploads((u) => u.map((x) => (x.key === k ? { ...x, ref: r } : x))))
          .catch((e: Error) => setUploads((u) => u.map((x) => (x.key === k ? { ...x, error: e.message } : x))));
      }
    },
    [tid, conv.id],
  );

  const send = useCallback(
    async (v: { body: string; fileIds: string[]; clientId: string; reply: Message | null; subject: string | null; priority: Priority }) => {
      const optimistic: Message = {
        id: `pending-${v.clientId}`, conversation_id: conv.id, seq: Number.MAX_SAFE_INTEGER, sender_id: myId, kind: "text", body: v.body,
        reply_to: v.reply ? { id: v.reply.id, sender_id: v.reply.sender_id, preview: v.reply.body.slice(0, 160), deleted: false } : null,
        mentions: [], meta: {}, client_id: v.clientId, files: [], reactions: [], created_at: new Date().toISOString(), edited_at: null, deleted_at: null,
        pending: "sending", thread_root: threadRoot ?? null, subject: v.subject, priority: v.priority, activity_seq: Number.MAX_SAFE_INTEGER, thread: null,
      };
      const key = pageKey(tid, optimistic);
      qc.setQueryData<MessagePage>(key, (old) => (old ? { ...old, items: [...old.items.filter((m) => m.client_id !== v.clientId), optimistic] } : old));
      try {
        const m = await collab<Message>(tid, `conversations/${conv.id}/messages`, {
          method: "POST",
          body: {
            body: v.body, client_id: v.clientId,
            ...(v.fileIds.length ? { file_ids: v.fileIds } : {}),
            ...(v.reply ? { reply_to: v.reply.id } : {}),
            ...(threadRoot ? { thread_root: threadRoot } : {}),
            ...(v.subject ? { subject: v.subject } : {}),
            ...(v.priority !== "normal" ? { priority: v.priority } : {}),
          },
        });
        qc.setQueryData<MessagePage>(key, (old) => {
          if (!old) return old;
          const items = old.items.filter((x) => x.client_id !== v.clientId && x.id !== m.id);
          items.push(m);
          items.sort(byActivity);
          return { ...old, items };
        });
      } catch (e) {
        qc.setQueryData<MessagePage>(key, (old) =>
          old ? { ...old, items: old.items.map((x) => (x.client_id === v.clientId ? { ...x, pending: "failed" as const, meta: { _files: v.fileIds, _reply: v.reply?.id ?? null } } : x)) } : old);
        toast.error(errorText(e));
      }
    },
    [conv.id, myId, qc, tid, threadRoot],
  );

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    addFiles,
    retry: (m) => {
      const meta = m.meta as { _files?: string[] };
      void send({ body: m.body, fileIds: meta._files ?? [], clientId: m.client_id ?? crypto.randomUUID(), reply: null, subject: m.subject ?? null, priority: m.priority ?? "normal" });
    },
  }), [addFiles, send]);

  const submit = async () => {
    const raw = text.trim();
    const body = encodeMentions(raw, picked.current);
    if (editing) {
      if (!raw) return;
      setSaving(true);
      try {
        await collab(tid, `conversations/${conv.id}/messages/${editing.id}`, {
          method: "PATCH",
          body: { body, ...(mode === "post" || (editing.subject !== undefined && !editing.thread_root && conv.kind === "channel") ? { subject: subject.trim() } : {}) },
        });
        beforeEdit.current = "";
        onCancelEdit?.();
        setText("");
        setSubject("");
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        setSaving(false);
      }
      return;
    }
    if (uploads.some((u) => !u.ref && !u.error)) {
      toast.message("Wait for the files to finish uploading");
      return;
    }
    const fileIds = uploads.filter((u) => u.ref).map((u) => u.ref!.id);
    if (!raw && !fileIds.length) return;
    const reply = replyTo;
    const subj = mode === "post" && subject.trim() ? subject.trim() : null;
    const prio = priority;
    setText("");
    setSubject("");
    setPriority("normal");
    picked.current = new Map();
    uploads.forEach((u) => u.preview && URL.revokeObjectURL(u.preview));
    setUploads([]);
    onCancelReply?.();
    drafts.delete(draftKey);
    onSent?.();
    await send({ body, fileIds, clientId: crypto.randomUUID(), reply, subject: subj, priority: prio });
  };

  const pickMention = (p: Person) => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(area.current?.selectionStart ?? text.length);
    const ins = `@${p.display_name} `;
    picked.current.set(p.display_name, p.user_id);
    setText(before + ins + after);
    setMention(null);
    setTimeout(() => {
      const pos = (before + ins).length;
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  const onChange = (v: string, caret: number) => {
    setText(v);
    const upto = v.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(upto);
    setMention(m ? { q: m[2]!, start: caret - m[2]!.length - 1, index: 0 } : null);
    if (v && Date.now() - lastTyping.current > 3000 && !editing) {
      lastTyping.current = Date.now();
      void collab(tid, `conversations/${conv.id}/typing`, { method: "POST" }).catch(() => {});
    }
  };

  // ---- formatting (light markdown) ----
  const edit = (fn: (s: string, a: number, b: number) => { text: string; a: number; b: number }) => {
    const el = area.current;
    const a = el?.selectionStart ?? text.length;
    const b = el?.selectionEnd ?? text.length;
    const r = fn(text, a, b);
    setText(r.text);
    setTimeout(() => {
      el?.focus();
      el?.setSelectionRange(r.a, r.b);
    });
  };
  const wrap = (mark: string, placeholderText: string) =>
    edit((s, a, b) => {
      const sel = s.slice(a, b) || placeholderText;
      return { text: s.slice(0, a) + mark + sel + mark + s.slice(b), a: a + mark.length, b: a + mark.length + sel.length };
    });
  const linePrefix = (kind: "ul" | "ol" | "quote") =>
    edit((s, a, b) => {
      const start = s.lastIndexOf("\n", a - 1) + 1;
      const endIdx = s.indexOf("\n", b);
      const end = endIdx === -1 ? s.length : endIdx;
      const lines = s.slice(start, end).split("\n");
      const out = lines.map((l, i) => (kind === "ul" ? `- ${l}` : kind === "ol" ? `${i + 1}. ${l}` : `> ${l}`)).join("\n");
      return { text: s.slice(0, start) + out + s.slice(end), a: start, b: start + out.length };
    });
  const codeBlock = () =>
    edit((s, a, b) => {
      const sel = s.slice(a, b);
      if (sel.includes("\n") || !sel) {
        const ins = "```\n" + (sel || "code") + "\n```";
        return { text: s.slice(0, a) + ins + s.slice(b), a: a + 4, b: a + 4 + (sel || "code").length };
      }
      return { text: s.slice(0, a) + "`" + sel + "`" + s.slice(b), a: a + 1, b: a + 1 + sel.length };
    });
  const link = () =>
    edit((s, a, b) => {
      const sel = s.slice(a, b) || "link text";
      const ins = `[${sel}](https://)`;
      const urlAt = a + sel.length + 3;
      return { text: s.slice(0, a) + ins + s.slice(b), a: urlAt, b: urlAt + 8 };
    });

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, index: (mention.index + d + matches.length) % matches.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(matches[mention.index]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && e.key.toLowerCase() === "b") { e.preventDefault(); wrap("**", "bold"); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === "i") { e.preventDefault(); wrap("_", "italic"); return; }
    if (mod && e.shiftKey && e.key.toLowerCase() === "x") { e.preventDefault(); wrap("~~", "text"); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); link(); return; }
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      const sendNow = enterSends ? !e.shiftKey : mod;
      if (sendNow) {
        e.preventDefault();
        void submit();
        return;
      }
      // Continue a list on a new line.
      const el = e.currentTarget;
      const a = el.selectionStart;
      const lineStart = text.lastIndexOf("\n", a - 1) + 1;
      const line = text.slice(lineStart, a);
      const bullet = /^(\s*)([-*•]|\d{1,3}[.)])\s+(.*)$/.exec(line);
      if (bullet && a === el.selectionEnd) {
        e.preventDefault();
        if (!bullet[3]) {
          // An empty item ends the list.
          const next = text.slice(0, lineStart) + text.slice(a);
          setText(next);
          setTimeout(() => el.setSelectionRange(lineStart, lineStart));
          return;
        }
        const num = /^\d+/.exec(bullet[2]!);
        const mark = num ? `${Number(num[0]) + 1}${bullet[2]!.slice(num[0].length)}` : bullet[2]!;
        const ins = `\n${bullet[1]}${mark} `;
        setText(text.slice(0, a) + ins + text.slice(a));
        setTimeout(() => el.setSelectionRange(a + ins.length, a + ins.length));
      }
      return;
    }
    if (e.key === "Escape") {
      if (editing) onCancelEdit?.();
      else if (replyTo) onCancelReply?.();
      else if (onCancel && !text) onCancel();
      return;
    }
    if (e.key === "ArrowUp" && !text && !editing && onEditLast) {
      e.preventDefault();
      onEditLast();
    }
  };

  const canSend = !!text.trim() || uploads.some((u) => u.ref);
  const tool = (label: string, icon: ReactNode, fn: () => void, keys?: string) => (
    <Tip label={keys ? `${label} (${keys})` : label}>
      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={fn} aria-label={label} className="flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg">
        {icon}
      </button>
    </Tip>
  );

  return (
    <div className={cn("shrink-0", compact ? "" : "px-4 pb-4 pt-2")} data-testid={`composer-${mode}`}>
      {(replyTo || editing) && (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-muted/70 px-3 py-1.5 text-[12.5px]">
          {editing ? <Pencil className="h-3.5 w-3.5 text-primary" /> : <Reply className="h-3.5 w-3.5 text-primary" />}
          <span className="min-w-0 flex-1 truncate">
            {editing ? (
              <span className="font-medium">Editing your message</span>
            ) : (
              <>
                Quoting <span className="font-medium">{replyTo!.sender_id ? names(replyTo!.sender_id) : "Someone"}</span>
                <span className="text-muted-fg"> · {plainText(replyTo!.body, names).slice(0, 80) || "attachment"}</span>
              </>
            )}
          </span>
          <span className="hidden text-[11px] text-muted-fg sm:inline">Esc to cancel</span>
          <button onClick={editing ? onCancelEdit : onCancelReply} aria-label="Cancel" className="rounded p-0.5 hover:bg-muted"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}
      <div
        className={cn(
          "relative rounded-xl border bg-card shadow-sm transition-colors focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/15",
          priority === "urgent" ? "border-rose-400" : priority === "important" ? "border-amber-400" : "border-input",
        )}
      >
        {priority !== "normal" && (
          <div className={cn("flex items-center gap-1.5 rounded-t-xl px-3 pt-2 text-[11.5px] font-semibold uppercase tracking-wide", priority === "urgent" ? "text-rose-600 dark:text-rose-300" : "text-amber-700 dark:text-amber-300")}>
            {priority === "urgent" ? <AlertTriangle className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
            {priority === "urgent" ? "Urgent: notifies everyone here" : "Marked as important"}
            <button className="ml-auto rounded p-0.5 text-muted-fg hover:bg-muted" onClick={() => setPriority("normal")} aria-label="Remove importance"><X className="h-3 w-3" /></button>
          </div>
        )}
        {(mode === "post" || (editing && editing.subject !== undefined && !editing.thread_root && conv.kind === "channel")) && (
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            maxLength={120}
            placeholder="Add a subject"
            aria-label="Subject"
            className="w-full rounded-t-xl border-b border-border bg-transparent px-3 pb-2 pt-2.5 text-[15px] font-semibold outline-none placeholder:font-medium placeholder:text-muted-fg/80"
          />
        )}
        {format && !editing && (
          <div className="flex flex-wrap items-center gap-0.5 border-b border-border px-1.5 py-1" role="toolbar" aria-label="Formatting">
            {tool("Bold", <Bold className="h-4 w-4" />, () => wrap("**", "bold"), "Ctrl+B")}
            {tool("Italic", <Italic className="h-4 w-4" />, () => wrap("_", "italic"), "Ctrl+I")}
            {tool("Strikethrough", <Strikethrough className="h-4 w-4" />, () => wrap("~~", "text"), "Ctrl+Shift+X")}
            <span className="mx-1 h-5 w-px bg-border" aria-hidden />
            {tool("Bulleted list", <List className="h-4 w-4" />, () => linePrefix("ul"))}
            {tool("Numbered list", <ListOrdered className="h-4 w-4" />, () => linePrefix("ol"))}
            {tool("Quote", <Quote className="h-4 w-4" />, () => linePrefix("quote"))}
            {tool("Code", <Code className="h-4 w-4" />, codeBlock)}
            {tool("Link", <Link2 className="h-4 w-4" />, link, "Ctrl+K")}
          </div>
        )}
        {uploads.length > 0 && (
          <div className="flex flex-wrap gap-2 px-2.5 pt-2">
            {uploads.map((u) => (
              <div key={u.key} className={cn("relative flex items-center gap-2 rounded-lg border bg-subtle py-1 pl-1 pr-7 text-[12px]", u.error ? "border-danger/50" : "border-border")}>
                {u.preview ? <img src={u.preview} alt="" className="h-9 w-9 rounded object-cover" /> : <span className="flex h-9 w-9 items-center justify-center rounded bg-card"><FileText className="h-4 w-4 text-primary" /></span>}
                <span className="max-w-[160px]">
                  <span className="block truncate font-medium">{u.file.name}</span>
                  <span className={cn("block", u.error ? "text-danger" : "text-muted-fg")}>{u.error ?? (u.ref ? fileSize(u.file.size) : "Uploading…")}</span>
                </span>
                {!u.ref && !u.error && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-fg" />}
                <button
                  className="absolute right-1 top-1 rounded p-0.5 text-muted-fg hover:bg-muted hover:text-fg"
                  aria-label={`Remove ${u.file.name}`}
                  onClick={() => {
                    if (u.preview) URL.revokeObjectURL(u.preview);
                    setUploads((x) => x.filter((y) => y.key !== u.key));
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          value={text}
          onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length && !editing) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          placeholder={editing ? "Edit your message" : placeholder}
          aria-label={editing ? "Edit message" : placeholder}
          className="block max-h-[300px] min-h-[38px] w-full resize-none bg-transparent px-3 py-2 text-[14px] leading-[1.45] outline-none placeholder:text-muted-fg/80"
          maxLength={8000}
        />
        <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
          {!editing && (
            <>
              <Tip label={format ? "Hide formatting" : "Format"}>
                <button type="button" onClick={() => setFormat((v) => !v)} aria-pressed={format} aria-label="Format" className={cn("flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted", format ? "bg-primary/10 text-primary" : "text-muted-fg hover:text-fg")}>
                  <Type className="h-4 w-4" />
                </button>
              </Tip>
              <EmojiButton
                label="Insert emoji"
                icon={<Smile className="h-4 w-4" />}
                onPick={(em) => {
                  const el = area.current;
                  const pos = el?.selectionStart ?? text.length;
                  setText(text.slice(0, pos) + em + text.slice(pos));
                  setTimeout(() => {
                    el?.focus();
                    el?.setSelectionRange(pos + em.length, pos + em.length);
                  });
                }}
              />
              <Tip label="Attach files (or paste, or drag here)">
                <button type="button" onClick={() => fileInput.current?.click()} className="flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg" aria-label="Attach files">
                  <Paperclip className="h-4 w-4" />
                </button>
              </Tip>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  addFiles([...(e.target.files ?? [])]);
                  e.target.value = "";
                }}
              />
              {conv.kind !== "direct" && (
                <Tip label="Mention someone">
                  <button
                    type="button"
                    aria-label="Mention someone"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-muted hover:text-fg"
                    onClick={() => {
                      const el = area.current;
                      const pos = el?.selectionStart ?? text.length;
                      const pre = pos > 0 && !/\s$/.test(text.slice(0, pos)) ? " @" : "@";
                      const next = text.slice(0, pos) + pre + text.slice(pos);
                      setText(next);
                      setMention({ q: "", start: pos + pre.length - 1, index: 0 });
                      setTimeout(() => {
                        el?.focus();
                        el?.setSelectionRange(pos + pre.length, pos + pre.length);
                      });
                    }}
                  >
                    <AtSign className="h-4 w-4" />
                  </button>
                </Tip>
              )}
              {mode !== "reply" && <PriorityMenu value={priority} onChange={setPriority} />}
            </>
          )}
          <span className="ml-auto hidden truncate pr-2 text-[11px] text-muted-fg lg:inline">
            {enterSends ? <><b>Enter</b> to send · <b>Shift+Enter</b> new line</> : <><b>Ctrl+Enter</b> to post</>}
          </span>
          {onCancel && !editing && (
            <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          )}
          <Button
            size={mode === "post" ? "sm" : "iconSm"}
            className={cn("shrink-0 rounded-lg", mode !== "post" && "ml-auto lg:ml-0")}
            onClick={() => void submit()}
            loading={saving}
            disabled={!canSend}
            aria-label={editing ? "Save edit" : mode === "post" ? "Post" : "Send"}
          >
            {!saving && (editing ? <Pencil className="h-4 w-4" /> : <Send className="h-4 w-4" />)}
            {mode === "post" && !editing && "Post"}
          </Button>
        </div>
        {mention && matches.length > 0 && (
          <ul className="absolute bottom-full left-0 z-30 mb-2 w-72 rounded-xl border border-border bg-card p-1 shadow-pop" role="listbox" aria-label="Mention someone">
            {matches.map((p, i) => (
              <li key={p.user_id}>
                <button
                  role="option"
                  aria-selected={i === mention.index}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(p);
                  }}
                  className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px]", i === mention.index && "bg-muted")}
                >
                  <PresenceAvatar userId={p.user_id} name={p.display_name} size={24} />
                  <span className="min-w-0 flex-1 truncate font-medium">{p.display_name}</span>
                  <span className="text-[11.5px] text-muted-fg">{p.presence ? presenceText(p.presence).slice(0, 24) : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
});

function PriorityMenu({ value, onChange }: { value: Priority; onChange: (p: Priority) => void }) {
  const opts: Array<{ v: Priority; label: string; hint: string; icon: ReactNode }> = [
    { v: "normal", label: "Standard", hint: "A regular message", icon: <span className="h-4 w-4" /> },
    { v: "important", label: "Important", hint: "Flagged so it stands out", icon: <AlertCircle className="h-4 w-4 text-amber-600" /> },
    { v: "urgent", label: "Urgent", hint: "Flagged, and everyone here gets a pop-up", icon: <AlertTriangle className="h-4 w-4 text-rose-600" /> },
  ];
  return (
    <Popover.Root>
      <Tip label="Set importance">
        <Popover.Trigger aria-label="Set importance" className={cn("flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted", value === "normal" ? "text-muted-fg hover:text-fg" : value === "urgent" ? "text-rose-600" : "text-amber-600")}>
          <AlertCircle className="h-4 w-4" />
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Content sideOffset={6} align="start" className="z-[60] w-64 rounded-xl border border-border bg-card p-1 shadow-pop">
          {opts.map((o) => (
            <Popover.Close key={o.v} onClick={() => onChange(o.v)} aria-pressed={value === o.v} className={cn("flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-muted", value === o.v && "bg-muted")}>
              <span className="mt-0.5">{o.icon}</span>
              <span>
                <span className="block text-[13px] font-medium">{o.label}</span>
                <span className="block text-[11.5px] text-muted-fg">{o.hint}</span>
              </span>
            </Popover.Close>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
