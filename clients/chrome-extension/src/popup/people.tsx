// People: the company directory (extensions, from the console) joined with presence, favourites
// and profiles from services/collab when it is installed. Without collab it is the plain
// directory. Rows: favourite star, presence dot, status message, Chat and Call buttons, and a
// profile card on click.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExtensionState, Person, Presence } from "../core/collab";
import { lineText, statusMessage } from "../core/collab";
import type { DirectoryEntry, DirectoryResult } from "../core/types";
import type { Collab } from "./collab-store";
import * as I from "./icons";
import { Avatar, CLIENT_NAMES, presenceText } from "./presence";
import { cls, ErrorState, errCode, errText, listKeys, send, Skeleton } from "./shared";

interface Row {
  key: string;
  userId: string | null;
  name: string;
  extension: string | null;
  label: string | null;
  isMe: boolean;
  person: Person | null;
  presence: Presence | null | undefined;
  blf: ExtensionState | null;
}

const matches = (p: Person, q: string) => {
  if (!q) return true;
  const s = q.toLowerCase();
  return [p.display_name, p.email, p.title ?? "", p.department ?? ""].some((x) => x.toLowerCase().includes(s)) || (p.extension ?? "").startsWith(s);
};

type Filter = "all" | "favorites" | "available";

export function PeopleView({ ready, hasExtension, onDial, onChat, autoFocus, collab, onError }: {
  ready: boolean;
  hasExtension: boolean;
  onDial: (n: string) => void;
  onChat: (userId: string) => void;
  autoFocus: boolean;
  collab: Collab;
  onError: (m: string) => void;
}) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<DirectoryResult | null>(null);
  /** The query the shown directory results answer; Enter acts only on results for what is typed now. */
  const [resQ, setResQ] = useState<string | null>(null);
  /** Enter pressed before the results for this query arrived. */
  const [pending, setPending] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<{ text: string; denied: boolean } | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [card, setCard] = useState<string | null>(null);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const live = collab.status === "ready";

  const load = useCallback((query: string) => {
    const n = ++seq.current;
    setLoading(true);
    send<DirectoryResult>({ to: "background", type: "directory", q: query }).then(
      (r) => { if (n === seq.current) { setRes(r); setResQ(query); setErr(null); } },
      (e) => { if (n === seq.current) { setPending(null); setErr({ text: errText(e), denied: errCode(e) === "forbidden" }); } },
    ).finally(() => { if (n === seq.current) setLoading(false); });
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load]);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo<Row[]>(() => {
    const dir: DirectoryEntry[] = res?.items ?? [];
    if (!live) {
      return dir.map((d) => ({ key: `x${d.extension}`, userId: d.user_id, name: d.name, extension: d.extension, label: d.label, isMe: d.is_me, person: null, presence: undefined, blf: null }));
    }
    const out: Row[] = [];
    const seen = new Set<string>();
    for (const d of dir) {
      const p = d.user_id ? collab.people.get(d.user_id) ?? null : null;
      if (d.user_id) seen.add(d.user_id);
      out.push({
        key: `x${d.extension}`, userId: d.user_id, name: p?.display_name ?? d.name, extension: d.extension, label: d.label, isMe: d.is_me, person: p,
        presence: d.user_id ? (d.is_me ? collab.me?.presence ?? null : p?.presence ?? null) : undefined,
        blf: d.user_id ? null : collab.ext.get(d.extension) ?? { extension: d.extension, state: "idle", user_id: null, since: null },
      });
    }
    // People without an extension (chat only), or not in this page of the directory.
    for (const p of collab.people.values()) {
      if (seen.has(p.user_id) || !matches(p, q.trim())) continue;
      if (p.extension && !res) continue;
      out.push({ key: `u${p.user_id}`, userId: p.user_id, name: p.display_name, extension: p.extension, label: null, isMe: p.user_id === collab.meId, person: p, presence: p.user_id === collab.meId ? collab.me?.presence ?? null : p.presence, blf: null });
    }
    const byName = (a: Row, b: Row) => Number(b.isMe) - Number(a.isMe) || a.name.localeCompare(b.name);
    return out.sort(byName);
  }, [res, live, collab.people, collab.ext, collab.me, collab.meId, q]);

  const shown = useMemo(() => {
    if (!live || filter === "all") return rows;
    if (filter === "favorites") return rows.filter((r) => r.person?.favorite);
    return rows.filter((r) => !r.isMe && r.presence?.availability === "available");
  }, [rows, filter, live]);
  const favorites = live && filter === "all" && !q.trim() ? rows.filter((r) => r.person?.favorite && !r.isMe) : [];
  const rest = favorites.length ? shown.filter((r) => !r.person?.favorite || r.isMe) : shown;

  const canCall = (r: Row) => ready && !r.isMe && !!r.extension;
  const callFirst = () => {
    const r = shown.find(canCall);
    if (r?.extension) onDial(r.extension);
  };
  // Enter on a query whose results have not arrived yet waits for them, so it never calls the
  // first match of an older search. No match: nothing is called.
  const enter = () => {
    if (!loading && resQ === q) return callFirst();
    setPending(q);
    load(q);
  };
  useEffect(() => {
    if (pending === null || loading || resQ !== pending) return;
    setPending(null);
    if (pending === q) callFirst();
  }, [pending, loading, resQ]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleFav = (r: Row) => {
    if (!r.userId || !r.person) return;
    collab.setFavorite(r.userId, !r.person.favorite).catch((e) => onError(errText(e)));
  };

  const cardRow = card ? rows.find((r) => r.key === card) ?? null : null;
  const counts = useMemo(() => ({ favorites: rows.filter((r) => r.person?.favorite).length, available: rows.filter((r) => !r.isMe && r.presence?.availability === "available").length }), [rows]);

  const item = (r: Row) => {
    const msg = statusMessage(r.presence);
    const sub = r.presence !== undefined && r.userId
      ? presenceText(r.presence) || "Offline"
      : r.blf ? `Ext ${r.extension} · ${lineText(r.blf, collab.regKnown)}` : `Ext ${r.extension}${r.label ? ` · ${r.label}` : ""}`;
    return (
      <li key={r.key} data-ext={r.extension ?? undefined} data-user={r.userId ?? undefined} className={cls(live && "rich")}>
        {live ? (
          <button className="row-main" data-row onClick={() => setCard(r.key)} aria-label={`${r.name}${r.isMe ? " (you)" : ""}. ${sub}${msg ? `. ${msg}` : ""}. Open profile`}>
            <Avatar name={r.name} presence={r.userId ? r.presence ?? null : undefined} blf={r.blf} regKnown={collab.regKnown} />
            <span className="who-text">
              <span className="name">{r.name}{r.isMe && <span className="tag">You</span>}{!r.userId && <span className="tag" title="No one signs in with this extension: call only">Phone only</span>}{r.person?.favorite && !r.isMe && <I.Star filled className="fav-mark" width={12} height={12} />}</span>
              <span className="sub muted">{sub}{r.extension && r.userId ? <span className="ext"> · {r.extension}</span> : null}</span>
              {msg && <span className="sub status-msg">{msg}</span>}
            </span>
          </button>
        ) : (
          <>
            <div className="mini-avatar" aria-hidden="true">{r.name.split(/\s+/).map((x) => x[0]).slice(0, 2).join("").toUpperCase()}</div>
            <div className="who-text">
              <div className="name">{r.name}{r.isMe && <span className="tag">You</span>}</div>
              <div className="sub muted">{sub}</div>
            </div>
          </>
        )}
        {!r.isMe && live && r.userId && (
          <button className="icon-btn chat-btn" title={`Chat with ${r.name}`} aria-label={`Chat with ${r.name}`} onClick={() => onChat(r.userId!)} data-testid="chat-person">
            <I.Chat width={16} height={16} />
          </button>
        )}
        {!r.isMe && r.extension && (
          // aria-disabled, not disabled: rows stay reachable with the arrow keys while the phone is offline.
          <button
            data-row={live ? undefined : true}
            className="icon-btn call-back"
            aria-disabled={!canCall(r)}
            title={ready ? `Call ${r.name}` : "The phone is not ready"}
            aria-label={`Call ${r.name}, extension ${r.extension}`}
            onClick={() => canCall(r) && onDial(r.extension!)}
          >
            <I.Phone width={16} height={16} />
          </button>
        )}
      </li>
    );
  };

  return (
    <div className="people">
      <div className="search">
        <input
          ref={input}
          type="search"
          aria-label={live ? "Search people by name, extension, title or e-mail" : "Search people by name or extension"}
          placeholder={live ? "Search people" : "Search name or extension"}
          data-testid="people-search"
          value={q}
          onChange={(e) => { setQ(e.target.value); setPending(null); }}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); enter(); }
            if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector<HTMLElement>("[data-row]")?.focus(); }
          }}
        />
      </div>
      {live && (
        <div className="seg" role="group" aria-label="Show">
          {(["all", "favorites", "available"] as Filter[]).map((f) => (
            <button key={f} className={cls(filter === f && "on")} aria-pressed={filter === f} onClick={() => setFilter(f)} data-filter={f}>
              {f === "all" ? "Everyone" : f === "favorites" ? `Favourites${counts.favorites ? ` ${counts.favorites}` : ""}` : `Available${counts.available ? ` ${counts.available}` : ""}`}
            </button>
          ))}
        </div>
      )}
      {!hasExtension && <p className="fine muted pad">Your account has no extension, so you cannot place calls from here.</p>}
      {err && !live ? (
        <ErrorState text={err.text} denied={err.denied} onRetry={() => load(q)} />
      ) : loading && !res && !live ? (
        <Skeleton label="Loading people" />
      ) : shown.length === 0 && !(loading && !res) ? (
        <div className="empty muted" data-testid="people-empty">
          {q.trim() ? `No one matches "${q.trim()}".` : filter === "favorites" ? "No favourites yet. Open someone's profile and tap the star to keep them here." : filter === "available" ? "No one is available right now." : "No one in your company has an extension yet."}
        </div>
      ) : (
        <ul className="calls people-list" ref={list} onKeyDown={(e) => listKeys(e, input.current)} aria-busy={loading} data-testid="people-list" aria-label="People">
          {favorites.length > 0 && <li className="section" aria-hidden="true">Favourites</li>}
          {favorites.map(item)}
          {favorites.length > 0 && rest.length > 0 && <li className="section" aria-hidden="true">Everyone</li>}
          {rest.map(item)}
        </ul>
      )}
      {err && live && <p className="fine muted pad">The phone directory could not be loaded ({err.text}). Showing chat contacts only.</p>}
      {res?.truncated && <p className="fine muted pad">Showing the first {res.items.length}. Type to narrow the list.</p>}
      {cardRow && (
        <ProfileCard
          row={cardRow}
          ready={ready}
          regKnown={collab.regKnown}
          onClose={() => setCard(null)}
          onDial={(n) => { setCard(null); onDial(n); }}
          onChat={(id) => { setCard(null); onChat(id); }}
          onFavorite={() => toggleFav(cardRow)}
        />
      )}
    </div>
  );
}

function ProfileCard({ row, ready, regKnown, onClose, onDial, onChat, onFavorite }: {
  row: Row;
  regKnown: boolean;
  ready: boolean;
  onClose: () => void;
  onDial: (n: string) => void;
  onChat: (id: string) => void;
  onFavorite: () => void;
}) {
  const p = row.person;
  const pres = row.presence;
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("button")?.focus();
    const back = opener.current;
    return () => back?.focus();
  }, []);
  const msg = statusMessage(pres);
  return (
    <div className="sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="sheet profile" role="dialog" aria-modal="true" aria-label={`${row.name}'s profile`} ref={box} data-testid="profile-card"
        onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
        <button className="icon-btn sheet-close" aria-label="Close" onClick={onClose}><I.X width={16} height={16} /></button>
        <Avatar name={row.name} presence={row.userId ? pres ?? null : undefined} blf={row.blf} regKnown={regKnown} size="xl" />
        <div className="pc-name">{row.name}</div>
        {(p?.title || p?.department) && <div className="muted pc-title">{[p.title, p.department].filter(Boolean).join(" · ")}</div>}
        {row.userId && <div className={cls("pc-presence", pres && `tx-${pres.availability}`)} data-testid="profile-presence">{presenceText(pres) || "Offline"}</div>}
        {!row.userId && row.extension && (
          <>
            <div className="pc-presence" data-testid="profile-presence">{lineText(row.blf, regKnown)}</div>
            <div className="muted fine">No one signs in with this extension, so it can be called but not chatted with.</div>
          </>
        )}
        {msg && <div className="pc-msg">{msg}{pres?.message_until ? <span className="muted fine"> · until {new Date(pres.message_until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span> : null}</div>}
        {!row.isMe && (
          <div className="pc-actions">
            {row.userId && p && <button className="btn sm" onClick={() => onChat(row.userId!)} data-testid="profile-chat"><I.Chat width={14} height={14} /> Chat</button>}
            {row.extension && <button className="btn sm call-btn" disabled={!ready} onClick={() => onDial(row.extension!)} data-testid="profile-call"><I.Phone width={14} height={14} /> Call</button>}
            {p && <button className="btn sm" aria-pressed={p.favorite} onClick={onFavorite} data-testid="profile-favorite"><I.Star filled={p.favorite} width={14} height={14} /> {p.favorite ? "Favourite" : "Add to favourites"}</button>}
          </div>
        )}
        <dl className="about pc-about">
          {row.extension && <><dt>Extension</dt><dd>{row.extension}</dd></>}
          {p?.email && <><dt>E-mail</dt><dd><button className="link" onClick={() => navigator.clipboard?.writeText(p.email).then(() => setCopied(true), () => {})}>{p.email}</button>{copied && <span className="muted fine"> copied</span>}</dd></>}
          {pres?.agent_state && <><dt>Queue</dt><dd>{AGENT_TEXT[pres.agent_state] ?? pres.agent_state}{pres.agent_reason ? ` · ${pres.agent_reason}` : ""}</dd></>}
          {pres?.clients && pres.clients.length > 0 && <><dt>Online in</dt><dd>{pres.clients.map((c) => CLIENT_NAMES[c] ?? c).join(", ")}</dd></>}
          {pres?.availability === "offline" && pres.last_seen_at && <><dt>Last seen</dt><dd>{new Date(pres.last_seen_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</dd></>}
        </dl>
      </div>
    </div>
  );
}

const AGENT_TEXT: Record<string, string> = { available: "Taking calls", reserved: "Being offered a call", on_call: "On a queue call", wrap_up: "Wrap-up", away: "Away" };
