// Avatars with presence dots, and the status menu behind the header avatar (pick a status, set a
// status message with an emoji, clear either after a while).
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Clear, ExtensionState, PickedStatus, Presence } from "../core/collab";
import { AVAILABILITY_LABEL, CLEAR_CHOICES, clearUntil, dotClass, EMOJI, lineText, MESSAGE_PRESETS, presenceLine, STATUS_CHOICES, statusMessage } from "../core/collab";
import { initialsOf } from "../core/sip-utils";
import type { Collab } from "./collab-store";
import * as I from "./icons";
import { cls, errText } from "./shared";

/** A stable, readable colour per name (same person, same colour, in every list). */
export function hue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

export function presenceText(p: Presence | null | undefined): string {
  return p ? presenceLine(p) : "";
}

export function Avatar({ name, presence, blf, regKnown = false, size = "md", group, icon }: {
  name: string;
  /** Every registered phone is known, so an idle line without `registered` has no phone signed in. */
  regKnown?: boolean;
  presence?: Presence | null;
  /** A phone-only extension's call state (no person behind it). */
  blf?: ExtensionState | null;
  size?: "sm" | "md" | "lg" | "xl";
  group?: boolean;
  icon?: ReactNode;
}) {
  const h = hue(name);
  const phoneOff = blf?.state === "idle" && (blf.registered ?? (regKnown ? false : null)) === false;
  const dot = presence !== undefined ? dotClass(presence) : blf ? (phoneOff ? "pr-blf-off" : `pr-blf-${blf.state}`) : null;
  const label = presence ? presence.label || AVAILABILITY_LABEL[presence.availability] : blf ? lineText(blf, regKnown) : "";
  return (
    <span className={cls("av", `av-${size}`, group && "av-group")} style={{ "--h": h } as CSSProperties} aria-hidden="true">
      {icon ?? initialsOf(name)}
      {dot && <span className={cls("pdot", dot)} title={label} data-presence={presence?.availability ?? blf?.state} />}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Status menu
// ---------------------------------------------------------------------------------------------

export function StatusMenu({ collab, onClose, onError, anchor }: { collab: Collab; onClose: () => void; onError: (m: string) => void; anchor: HTMLElement | null }) {
  const me = collab.me!;
  const p = me.presence;
  const [clear, setClear] = useState<Clear>("never");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(me.profile.message ?? "");
  const [emoji, setEmoji] = useState(me.profile.message_emoji || "💬");
  const [msgClear, setMsgClear] = useState<Clear>("today");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    box.current?.querySelector<HTMLElement>("[data-first]")?.focus();
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onClose, anchor]);

  const run = async (fn: () => Promise<void>, close = true) => {
    setBusy(true);
    try {
      await fn();
      if (close) {
        onClose();
        anchor?.focus();
      }
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const pick = (s: PickedStatus) => run(() => collab.setStatus(s, s === "auto" ? undefined : clearUntil(clear)));
  const saveMessage = () => run(async () => {
    if (!text.trim()) await collab.clearMessage();
    else await collab.setMessage(text.trim(), emoji, clearUntil(msgClear));
    setEditing(false);
  }, false);
  const current = me.profile.status ?? "auto";
  const until = me.profile.status_until ? new Date(me.profile.status_until) : null;
  const msg = statusMessage(p);

  return (
    <div
      className="status-menu"
      role="dialog"
      aria-label="Your status"
      ref={box}
      data-testid="status-menu"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (emojiOpen) setEmojiOpen(false);
          else {
            onClose();
            anchor?.focus();
          }
        }
      }}
    >
      <div className="sm-me">
        <Avatar name={me.user.display_name} presence={p} size="lg" />
        <div className="who-text">
          <div className="name">{me.user.display_name}</div>
          <div className="sub" data-testid="my-presence">{presenceText(p)}{current !== "auto" && until ? ` · until ${until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}</div>
          {p.clients.length > 0 && <div className="fine muted">Online in {p.clients.map((c) => CLIENT_NAMES[c] ?? c).join(", ")}</div>}
        </div>
      </div>

      {!editing ? (
        <button className="sm-msg" onClick={() => setEditing(true)} data-first data-testid="edit-status-message">
          <span className="sm-emoji">{msg ? (p.message_emoji || "💬") : "💬"}</span>
          <span className={cls("sm-msg-text", !msg && "muted")}>{p.message || "Set a status message"}</span>
          {msg && <I.Pencil width={14} height={14} />}
        </button>
      ) : (
        <div className="sm-edit" data-testid="status-message-editor">
          <div className="sm-edit-row">
            <button className="sm-emoji-btn" aria-label={`Emoji ${emoji}. Change`} aria-expanded={emojiOpen} onClick={() => setEmojiOpen((o) => !o)}>{emoji}</button>
            <input autoFocus value={text} maxLength={140} onChange={(e) => setText(e.target.value)} placeholder="What's your status?" aria-label="Status message" data-testid="status-message-input"
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveMessage(); } }} />
          </div>
          {emojiOpen && (
            <div className="emoji-grid" role="listbox" aria-label="Pick an emoji">
              {EMOJI.map((x) => <button key={x} role="option" aria-selected={x === emoji} onClick={() => { setEmoji(x); setEmojiOpen(false); }}>{x}</button>)}
            </div>
          )}
          {!text.trim() && (
            <ul className="presets" aria-label="Suggestions">
              {MESSAGE_PRESETS.map((m) => (
                <li key={m.text}><button onClick={() => { setText(m.text); setEmoji(m.emoji); setMsgClear(m.clear); }}><span>{m.emoji}</span>{m.text}<span className="muted fine">{CLEAR_CHOICES.find((c) => c.id === m.clear)?.label}</span></button></li>
              ))}
            </ul>
          )}
          <label className="field inline">
            <span>Clear after</span>
            <select value={msgClear} onChange={(e) => setMsgClear(e.target.value as Clear)} data-testid="message-clear">
              {CLEAR_CHOICES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
          <div className="sm-edit-actions">
            {me.profile.message && <button className="btn sm" disabled={busy} onClick={() => run(async () => { await collab.clearMessage(); setText(""); setEditing(false); }, false)}>Clear message</button>}
            <button className="btn sm" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn sm primary" disabled={busy} onClick={saveMessage} data-testid="save-status-message">Save</button>
          </div>
        </div>
      )}

      <div className="sm-list" role="menu" aria-label="Status">
        {STATUS_CHOICES.filter((s) => s.id !== "auto").map((s) => (
          <button key={s.id} role="menuitemradio" aria-checked={current === s.id} className={cls("sm-item", current === s.id && "on")} disabled={busy} onClick={() => pick(s.id)} data-status={s.id}>
            <span className={cls("pdot static", `pr-${s.id}`)} aria-hidden="true" />
            <span className="sm-label">{s.label}{s.hint && <span className="fine muted">{s.hint}</span>}</span>
            {current === s.id && <I.Check width={15} height={15} />}
          </button>
        ))}
        {current !== "auto" && (
          <button role="menuitem" className="sm-item" disabled={busy} onClick={() => pick("auto")} data-status="auto">
            <I.Refresh width={15} height={15} />
            <span className="sm-label">Reset status<span className="fine muted">Follow your apps, calls and queue again</span></span>
          </button>
        )}
      </div>
      <label className="field inline sm-clear">
        <span>Reset status after</span>
        <select value={clear} onChange={(e) => setClear(e.target.value as Clear)} data-testid="status-clear">
          {CLEAR_CHOICES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </label>
    </div>
  );
}

export const CLIENT_NAMES: Record<string, string> = { web: "the web app", desktop: "the desktop app", chrome: "Chrome", android: "Android", ios: "iPhone", other: "another app" };
