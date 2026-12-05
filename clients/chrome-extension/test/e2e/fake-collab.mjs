// A stand-in for services/collab (presence and team chat) behind the console's proxy
// (/api/v1/svc/collab/tenants/{tid}/...), following services/collab/openapi.yaml and the
// presence rules of services/collab/internal/presence: same paths, shapes, status codes and live
// stream frames ({type, data}). Kept in memory; the test drives the "other people" through the
// helpers returned by createCollab (post as someone, type, set a call state, drop streams).
import { randomUUID } from "node:crypto";

const PEOPLE_ROLES = ["tenant_admin", "supervisor", "agent", "developer"];
const REASONS = { break: "On a break", lunch: "At lunch", meeting: "In a meeting", training: "In training" };

export function createCollab({ tenant, users, graceMs = 300 }) {
  const people = () => users.filter((u) => !u.disabled && u.roles.some((r) => PEOPLE_ROLES.includes(r)));
  const byId = (id) => people().find((u) => u.id === id);
  const profiles = new Map(); // user id -> profile
  const favorites = new Map(); // user id -> Set
  const conns = new Map(); // connection id -> { id, userId, client, res, idle }
  const calls = new Map(); // extension -> { state, since }
  const agents = new Map(); // user id -> { state, reason }
  const lastSeen = new Map();
  const offlineTimers = new Map();
  const lastPresence = new Map(); // user id -> JSON of the last presence sent
  const convs = new Map();
  const messages = new Map(); // conversation id -> Message[]
  const files = new Map(); // file id -> { meta, bytes, owner, conv, sent }
  const log = { activity: [], typing: [], reads: [], streams: 0 };

  const profile = (id) => {
    if (!profiles.has(id)) profiles.set(id, { status: "auto", status_until: null, message: "", message_emoji: "", message_until: null, title: null, department: null, prefs: {} });
    const p = profiles.get(id);
    const now = Date.now();
    if (p.status_until && Date.parse(p.status_until) <= now) Object.assign(p, { status: "auto", status_until: null });
    if (p.message_until && Date.parse(p.message_until) <= now) Object.assign(p, { message: "", message_emoji: "", message_until: null });
    return p;
  };

  function presence(u) {
    const p = profile(u.id);
    const mine = [...conns.values()].filter((c) => c.userId === u.id);
    const connected = mine.length > 0 || offlineTimers.has(u.id);
    const allIdle = mine.length > 0 && mine.every((c) => c.idle);
    const call = u.extension ? calls.get(u.extension) : null;
    const agent = agents.get(u.id) ?? null;
    const v = {
      user_id: u.id, extension: u.extension ?? null, availability: "available", activity: null, label: "Available",
      status: p.status, status_until: p.status_until, message: p.message || null, message_emoji: p.message_emoji || null, message_until: p.message_until,
      agent_state: agent?.state ?? null, agent_reason: agent?.reason ?? null, clients: [...new Set(mine.map((c) => c.client))].sort(),
      on_call_since: null, since: new Date().toISOString(), last_seen_at: connected ? null : lastSeen.get(u.id) ?? null,
    };
    const set = (av, act, label) => Object.assign(v, { availability: av, activity: act, label });
    const st = p.status;
    const cs = call?.state ?? "idle";
    if (st === "offline") { set("offline", null, "Offline"); v.clients = []; v.agent_state = null; v.agent_reason = null; v.last_seen_at = null; }
    else if (cs === "on_call" || cs === "on_hold") { set(st === "dnd" ? "dnd" : "busy", cs, cs === "on_hold" ? "On hold" : "On a call"); v.on_call_since = call.since; }
    else if (st === "dnd") set("dnd", null, "Do not disturb");
    else if (cs === "ringing" || agent?.state === "reserved") set("available", "ringing", "Ringing");
    else if (agent?.state === "on_call") set("busy", "on_call", "On a call");
    else if (st === "busy") set("busy", null, "Busy");
    else if (agent?.state === "wrap_up") set("busy", "wrap_up", "Wrap-up");
    else if (st === "away") set("away", null, "Be right back");
    else if (agent?.state === "away") set("away", "break", REASONS[agent.reason] ?? "Away");
    else if (st === "available") set("available", null, "Available");
    else if (!connected) set("offline", null, "Offline");
    else if (allIdle) set("away", "idle", "Away");
    return v;
  }

  const person = (u, viewer) => {
    const p = profile(u.id);
    return { user_id: u.id, display_name: u.display_name, email: u.email, extension: u.extension ?? null, roles: u.roles, title: p.title ?? u.title ?? null, department: p.department ?? u.department ?? null, favorite: favorites.get(viewer)?.has(u.id) ?? false, presence: presence(u) };
  };
  const meView = (u) => ({ user: person(u, u.id), profile: { ...profile(u.id) }, presence: presence(u) });

  // ---------------------------------------------------------------------------------------
  // Live stream
  // ---------------------------------------------------------------------------------------
  function frame(c, type, data) {
    try {
      c.res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
    } catch {
      /* closed */
    }
  }
  const toUsers = (ids, type, data) => { for (const c of conns.values()) if (ids.includes(c.userId)) frame(c, type, data); };
  const toAll = (type, data) => { for (const c of conns.values()) frame(c, type, data); };

  /** Sends presence.changed for anyone whose presence differs from the last one sent. */
  function publishPresence() {
    for (const u of people()) {
      const p = presence(u);
      const key = JSON.stringify({ ...p, since: undefined });
      if (lastPresence.get(u.id) === key) continue;
      const first = !lastPresence.has(u.id);
      lastPresence.set(u.id, key);
      if (!first) toAll("presence.changed", p);
    }
  }
  for (const u of people()) lastPresence.set(u.id, JSON.stringify({ ...presence(u), since: undefined }));

  function openStream(req, res, u, client) {
    const id = randomUUID();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const c = { id, userId: u.id, client, res, idle: false };
    conns.set(id, c);
    log.streams++;
    clearTimeout(offlineTimers.get(u.id));
    offlineTimers.delete(u.id);
    frame(c, "hello", { connection_id: id, user_id: u.id, client, server_time: new Date().toISOString() });
    publishPresence();
    const keep = setInterval(() => { try { res.write(": keep-alive\n\n"); } catch { /* closed */ } }, 20_000);
    const close = () => {
      clearInterval(keep);
      if (!conns.delete(id)) return;
      // A short grace before "offline" so a reload does not flicker.
      if (![...conns.values()].some((x) => x.userId === u.id)) {
        offlineTimers.set(u.id, setTimeout(() => {
          offlineTimers.delete(u.id);
          lastSeen.set(u.id, new Date().toISOString());
          publishPresence();
        }, graceMs));
      }
      publishPresence();
    };
    req.on("close", close);
    res.on("close", close);
  }

  // ---------------------------------------------------------------------------------------
  // Conversations and messages
  // ---------------------------------------------------------------------------------------
  const isMember = (c, uid) => c.members.some((m) => m.user_id === uid);
  const memberIds = (c) => c.members.map((m) => m.user_id);
  const counted = (m, uid) => m.sender_id !== uid && m.kind !== "system" && !m.deleted_at;
  function convView(c, uid) {
    const me = c.members.find((m) => m.user_id === uid);
    const list = messages.get(c.id) ?? [];
    const last = list[list.length - 1] ?? null;
    const unread = list.filter((m) => m.seq > me.last_read_seq && counted(m, uid));
    return {
      id: c.id, kind: c.kind, title: c.title, topic: c.topic, created_by: c.created_by, created_at: c.created_at, updated_at: c.updated_at,
      last_seq: c.last_seq, last_message_at: last?.created_at ?? null,
      last_message: last ? { id: last.id, seq: last.seq, sender_id: last.sender_id, kind: last.kind, preview: last.deleted_at ? "" : last.body.slice(0, 140), has_files: last.files.length > 0, deleted: !!last.deleted_at, created_at: last.created_at } : null,
      members: c.members.map((m) => ({ user_id: m.user_id, role: m.role, last_read_seq: m.last_read_seq, last_read_at: m.last_read_at })),
      me: { role: me.role, last_read_seq: me.last_read_seq, muted: me.muted, pinned: me.pinned, hidden: me.hidden, unread: unread.length, mention_unread: unread.filter((m) => m.mentions.includes(uid)).length },
    };
  }
  const member = (user_id, role = "member") => ({ user_id, role, last_read_seq: 0, last_read_at: null, muted: false, pinned: false, hidden: false });
  function createConv(kind, creator, others, title = null, topic = null) {
    const now = new Date().toISOString();
    const c = { id: randomUUID(), kind, title, topic, created_by: creator, created_at: now, updated_at: now, last_seq: 0, members: [member(creator, kind === "direct" ? "member" : "owner"), ...others.map((o) => member(o))] };
    convs.set(c.id, c);
    messages.set(c.id, []);
    return c;
  }
  function insert(c, sender, fields) {
    c.last_seq++;
    const m = {
      id: randomUUID(), conversation_id: c.id, seq: c.last_seq, sender_id: sender, kind: fields.kind ?? "text", body: fields.body ?? "",
      reply_to: fields.reply_to ?? null, mentions: fields.mentions ?? [], meta: fields.meta ?? {}, client_id: fields.client_id ?? null,
      files: fields.files ?? [], reactions: [], created_at: new Date().toISOString(), edited_at: null, deleted_at: null,
    };
    messages.get(c.id).push(m);
    c.updated_at = m.created_at;
    // A new message re-opens a closed direct chat for everyone.
    for (const x of c.members) x.hidden = false;
    // The sender has read their own message.
    const s = c.members.find((x) => x.user_id === sender);
    if (s && m.kind !== "system") Object.assign(s, { last_read_seq: m.seq, last_read_at: m.created_at });
    return m;
  }
  const mentionsIn = (c, body) => [...new Set([...body.matchAll(/<@([0-9a-f-]{36})>/g)].map((x) => x[1]).filter((id) => isMember(c, id)))];
  function send(c, sender, { body = "", reply_to = null, client_id = null, file_ids = [], kind = "text", meta = {} }) {
    if (client_id) {
      const dup = messages.get(c.id).find((m) => m.client_id === client_id && m.sender_id === sender);
      if (dup) return { m: dup, retry: true };
    }
    const rt = reply_to ? messages.get(c.id).find((m) => m.id === reply_to) : null;
    const fl = file_ids.map((id) => files.get(id)).filter((f) => f && f.owner === sender && f.conv === c.id && !f.sent);
    fl.forEach((f) => { f.sent = true; });
    const m = insert(c, sender, {
      body, kind, meta, client_id, mentions: mentionsIn(c, body), files: fl.map((f) => f.meta),
      reply_to: rt ? { id: rt.id, sender_id: rt.sender_id, preview: rt.deleted_at ? "" : rt.body.slice(0, 140), deleted: !!rt.deleted_at } : null,
    });
    toUsers(memberIds(c), "message.created", { conversation_id: c.id, message: m });
    return { m, retry: false };
  }

  // ---------------------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------------------
  function sendJson(res, status, body) {
    res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }
  const problem = (res, status, code, detail) => sendJson(res, status, { type: "about:blank", status, code, title: code, detail });
  const noContent = (res) => { res.writeHead(204).end(); };

  /** Handles /svc/collab/tenants/{tid}/<rest>. Returns false for paths it does not know. */
  function handle(req, res, u, rest, url, raw) {
    if (!u.roles.some((r) => PEOPLE_ROLES.includes(r))) { problem(res, 403, "forbidden", "Not a person of this tenant"); return true; }
    const m = req.method;
    let json = {};
    if (raw.length && (req.headers["content-type"] ?? "").includes("json")) {
      try { json = JSON.parse(raw.toString("utf8")); } catch { problem(res, 400, "bad_json", "Not JSON"); return true; }
    }
    const q = url.searchParams;
    let x;

    if (m === "GET" && rest === "stream") { openStream(req, res, u, q.get("client") ?? "other"); return true; }
    if (m === "GET" && rest === "me") { sendJson(res, 200, meView(u)); return true; }
    if (m === "PATCH" && rest === "me") {
      const p = profile(u.id);
      if (json.title !== undefined) p.title = json.title || null;
      if (json.department !== undefined) p.department = json.department || null;
      if (json.prefs) p.prefs = { ...p.prefs, ...json.prefs };
      sendJson(res, 200, meView(u));
      toUsers([u.id], "me.updated", meView(u));
      return true;
    }
    if (m === "PUT" && rest === "me/status") {
      if (!["auto", "available", "busy", "dnd", "away", "offline"].includes(json.status)) { problem(res, 422, "validation", "status"); return true; }
      const until = json.until ?? (json.minutes ? new Date(Date.now() + json.minutes * 60_000).toISOString() : null);
      Object.assign(profile(u.id), { status: json.status, status_until: json.status === "auto" ? null : until });
      sendJson(res, 200, meView(u));
      toUsers([u.id], "me.updated", meView(u));
      publishPresence();
      return true;
    }
    if (rest === "me/status_message" && (m === "PUT" || m === "DELETE")) {
      const p = profile(u.id);
      if (m === "DELETE") Object.assign(p, { message: "", message_emoji: "", message_until: null });
      else {
        if ((json.message ?? "").length > 140) { problem(res, 422, "validation", "message"); return true; }
        const until = json.until ?? (json.minutes ? new Date(Date.now() + json.minutes * 60_000).toISOString() : null);
        Object.assign(p, { message: json.message ?? "", message_emoji: json.emoji ?? "", message_until: until });
      }
      sendJson(res, 200, meView(u));
      toUsers([u.id], "me.updated", meView(u));
      publishPresence();
      return true;
    }
    if (m === "POST" && rest === "me/activity") {
      log.activity.push({ user: u.id, ...json, at: Date.now() });
      for (const c of conns.values()) if (c.userId === u.id && (!json.connection_id || c.id === json.connection_id)) c.idle = !!json.idle;
      publishPresence();
      noContent(res);
      return true;
    }
    if (m === "GET" && rest === "presence") {
      sendJson(res, 200, { items: people().map(presence), extensions: [...calls.entries()].filter(([, v]) => v.state !== "idle").map(([ext, v]) => ({ extension: ext, state: v.state, user_id: users.find((y) => y.extension === ext)?.id ?? null, since: v.since })) });
      return true;
    }
    if (m === "GET" && rest === "people") {
      const s = (q.get("q") ?? "").toLowerCase();
      const items = people()
        .filter((p) => !s || [p.display_name, p.email, p.title ?? "", p.department ?? ""].some((v) => v.toLowerCase().includes(s)) || (p.extension ?? "").startsWith(s))
        .map((p) => person(p, u.id))
        .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.display_name.localeCompare(b.display_name))
        .slice(0, Number(q.get("limit") ?? 200));
      sendJson(res, 200, { items, next_cursor: null });
      return true;
    }
    if ((x = /^people\/([0-9a-f-]{36})$/.exec(rest)) && m === "GET") {
      const p = byId(x[1]);
      if (!p) problem(res, 404, "not_found", "Unknown person");
      else sendJson(res, 200, person(p, u.id));
      return true;
    }
    if ((x = /^favorites\/([0-9a-f-]{36})$/.exec(rest)) && (m === "PUT" || m === "DELETE")) {
      if (!byId(x[1])) { problem(res, 404, "not_found", "Unknown person"); return true; }
      if (!favorites.has(u.id)) favorites.set(u.id, new Set());
      if (m === "PUT") favorites.get(u.id).add(x[1]);
      else favorites.get(u.id).delete(x[1]);
      noContent(res);
      toUsers([u.id], "favorite.changed", { user_id: x[1], favorite: m === "PUT" });
      return true;
    }
    if (rest === "conversations" && m === "GET") {
      const hidden = q.get("include_hidden") === "true";
      const items = [...convs.values()].filter((c) => isMember(c, u.id)).map((c) => convView(c, u.id)).filter((c) => hidden || !c.me.hidden)
        .sort((a, b) => Number(b.me.pinned) - Number(a.me.pinned) || Date.parse(b.last_message_at ?? b.updated_at) - Date.parse(a.last_message_at ?? a.updated_at));
      sendJson(res, 200, { items });
      return true;
    }
    if (rest === "conversations" && m === "POST") {
      const kind = json.kind;
      const others = [...new Set((json.user_ids ?? []).filter((id) => id !== u.id))];
      if (!["direct", "group", "announcement"].includes(kind) || !others.length || others.some((id) => !byId(id))) { problem(res, 422, "validation", "user_ids"); return true; }
      if (kind === "direct") {
        if (others.length !== 1) { problem(res, 422, "validation", "A direct chat has one other person"); return true; }
        const found = [...convs.values()].find((c) => c.kind === "direct" && isMember(c, u.id) && isMember(c, others[0]));
        if (found) { sendJson(res, 200, convView(found, u.id)); return true; }
        const c = createConv("direct", u.id, others);
        sendJson(res, 201, convView(c, u.id));
        toUsers(memberIds(c), "conversation.created", { conversation_id: c.id });
        return true;
      }
      if (!json.title?.trim()) { problem(res, 422, "validation", "title"); return true; }
      if (kind === "announcement" && !u.roles.some((r) => r === "supervisor" || r === "tenant_admin")) { problem(res, 403, "forbidden", "Only supervisors create announcement channels"); return true; }
      const c = createConv(kind, u.id, others, json.title.trim(), json.topic ?? null);
      insert(c, u.id, { kind: "system", meta: { action: "created", title: c.title } });
      sendJson(res, 201, convView(c, u.id));
      toUsers(memberIds(c), "conversation.created", { conversation_id: c.id });
      return true;
    }
    if (!(x = /^conversations\/([0-9a-f-]{36})(?:\/(.+))?$/.exec(rest))) return false;
    const c = convs.get(x[1]);
    if (!c || !isMember(c, u.id)) { problem(res, 404, "not_found", "No such conversation"); return true; }
    const sub = x[2] ?? "";
    const mine = c.members.find((y) => y.user_id === u.id);

    if (!sub && m === "GET") { sendJson(res, 200, convView(c, u.id)); return true; }
    if (!sub && m === "PATCH") {
      if (c.kind === "direct") { problem(res, 422, "validation", "Direct chats have no title"); return true; }
      if (json.title !== undefined) { c.title = json.title; insert(c, u.id, { kind: "system", meta: { action: "renamed", title: json.title } }); }
      else if (json.topic !== undefined) { c.topic = json.topic || null; insert(c, u.id, { kind: "system", meta: { action: "topic_changed", ...(json.topic ? { topic: json.topic } : {}) } }); }
      sendJson(res, 200, convView(c, u.id));
      toUsers(memberIds(c), "conversation.updated", { conversation_id: c.id });
      return true;
    }
    if (sub === "me" && m === "PATCH") {
      for (const k of ["muted", "pinned", "hidden"]) if (typeof json[k] === "boolean") mine[k] = json[k];
      sendJson(res, 200, convView(c, u.id));
      toUsers([u.id], "conversation.updated", { conversation_id: c.id });
      return true;
    }
    if (sub === "members" && m === "POST") {
      const add = (json.user_ids ?? []).filter((id) => byId(id) && !isMember(c, id));
      c.members.push(...add.map((id) => member(id)));
      if (add.length) insert(c, u.id, { kind: "system", meta: { action: "members_added", user_ids: add } });
      sendJson(res, 200, convView(c, u.id));
      toUsers(memberIds(c), "conversation.updated", { conversation_id: c.id });
      return true;
    }
    if ((x = /^members\/([0-9a-f-]{36})$/.exec(sub)) && m === "DELETE") {
      const target = x[1];
      if (target !== u.id && mine.role !== "owner") { problem(res, 403, "forbidden", "Owners remove people"); return true; }
      c.members = c.members.filter((y) => y.user_id !== target);
      insert(c, u.id, { kind: "system", meta: { action: target === u.id ? "member_left" : "member_removed", user_id: target } });
      noContent(res);
      toUsers([target], "conversation.removed", { conversation_id: c.id });
      toUsers(memberIds(c), "conversation.updated", { conversation_id: c.id });
      return true;
    }
    if (sub === "read" && m === "POST") {
      const seq = Math.min(Number(json.seq), c.last_seq);
      log.reads.push({ user: u.id, conv: c.id, seq });
      if (seq > mine.last_read_seq) {
        Object.assign(mine, { last_read_seq: seq, last_read_at: new Date().toISOString() });
        toUsers(memberIds(c), "read.updated", { conversation_id: c.id, user_id: u.id, last_read_seq: seq, last_read_at: mine.last_read_at });
      }
      noContent(res);
      return true;
    }
    if (sub === "typing" && m === "POST") {
      log.typing.push({ user: u.id, conv: c.id, at: Date.now() });
      for (const k of conns.values()) if (k.userId !== u.id && memberIds(c).includes(k.userId)) frame(k, "typing", { conversation_id: c.id, user_id: u.id });
      noContent(res);
      return true;
    }
    if (sub === "messages" && m === "GET") {
      const list = messages.get(c.id);
      const limit = Math.min(Number(q.get("limit") ?? 50), 200);
      const before = q.get("before") ? Number(q.get("before")) : null;
      const after = q.get("after") ? Number(q.get("after")) : null;
      let items;
      let has_more;
      if (after !== null) {
        const newer = list.filter((y) => y.seq > after);
        items = newer.slice(0, limit);
        has_more = newer.length > limit;
      } else {
        const older = before !== null ? list.filter((y) => y.seq < before) : list;
        items = older.slice(-limit);
        has_more = older.length > limit;
      }
      sendJson(res, 200, { items, has_more });
      return true;
    }
    if (sub === "messages" && m === "POST") {
      if (c.kind === "announcement" && mine.role !== "owner") { problem(res, 403, "forbidden", "Only owners post in this channel"); return true; }
      if (!json.body?.trim() && !(json.file_ids ?? []).length && json.kind !== "call") { problem(res, 422, "validation", "body"); return true; }
      const r = send(c, u.id, json);
      sendJson(res, r.retry ? 200 : 201, r.m);
      return true;
    }
    if ((x = /^messages\/([0-9a-f-]{36})$/.exec(sub))) {
      const msg = messages.get(c.id).find((y) => y.id === x[1]);
      if (!msg) { problem(res, 404, "not_found", "No such message"); return true; }
      if (m === "PATCH") {
        if (msg.sender_id !== u.id || msg.deleted_at) { problem(res, 403, "forbidden", "Only your own messages"); return true; }
        Object.assign(msg, { body: json.body, mentions: mentionsIn(c, json.body), edited_at: new Date().toISOString() });
        sendJson(res, 200, msg);
        toUsers(memberIds(c), "message.updated", { conversation_id: c.id, message: msg });
        return true;
      }
      if (m === "DELETE") {
        const lead = u.roles.some((r) => r === "supervisor" || r === "tenant_admin");
        if (msg.sender_id !== u.id && !(c.kind === "group" && (mine.role === "owner" || lead))) { problem(res, 403, "forbidden", "Only your own messages"); return true; }
        Object.assign(msg, { body: "", files: [], reactions: [], mentions: [], deleted_at: new Date().toISOString() });
        noContent(res);
        toUsers(memberIds(c), "message.deleted", { conversation_id: c.id, message: msg });
        return true;
      }
    }
    if ((x = /^messages\/([0-9a-f-]{36})\/reactions\/([^/]+)$/.exec(sub)) && (m === "PUT" || m === "DELETE")) {
      const msg = messages.get(c.id).find((y) => y.id === x[1]);
      if (!msg || msg.deleted_at) { problem(res, 404, "not_found", "No such message"); return true; }
      const emoji = decodeURIComponent(x[2]);
      let r = msg.reactions.find((y) => y.emoji === emoji);
      if (m === "PUT") {
        if (!r) msg.reactions.push((r = { emoji, user_ids: [] }));
        if (!r.user_ids.includes(u.id)) r.user_ids.push(u.id);
      } else if (r) {
        r.user_ids = r.user_ids.filter((id) => id !== u.id);
        msg.reactions = msg.reactions.filter((y) => y.user_ids.length);
      }
      noContent(res);
      toUsers(memberIds(c), "reaction.changed", { conversation_id: c.id, message_id: msg.id, reactions: msg.reactions, user_id: u.id, emoji, added: m === "PUT" });
      return true;
    }
    if (sub === "files" && m === "POST") {
      if (raw.length > 10 * 1024 * 1024) { problem(res, 413, "too_large", "Up to 10 MB"); return true; }
      const name = q.get("filename");
      if (!name) { problem(res, 422, "validation", "filename"); return true; }
      const type = (req.headers["content-type"] ?? "application/octet-stream").split(";")[0];
      const meta = { id: randomUUID(), filename: name, content_type: type, size: raw.length, width: null, height: null };
      if (type === "image/png" && raw.length > 24) Object.assign(meta, { width: raw.readUInt32BE(16), height: raw.readUInt32BE(20) });
      files.set(meta.id, { meta, bytes: raw, owner: u.id, conv: c.id, sent: false });
      sendJson(res, 201, meta);
      return true;
    }
    if ((x = /^files\/([0-9a-f-]{36})$/.exec(sub)) && m === "GET") {
      const f = files.get(x[1]);
      if (!f || f.conv !== c.id || (!f.sent && f.owner !== u.id)) { problem(res, 404, "not_found", "No such file"); return true; }
      const inline = /^image\/(png|jpeg|gif|webp)$/.test(f.meta.content_type) && q.get("download") !== "1";
      res.writeHead(200, { "content-type": f.meta.content_type, "content-disposition": `${inline ? "inline" : "attachment"}; filename="${f.meta.filename}"` });
      res.end(f.bytes);
      return true;
    }
    return false;
  }

  function handleSearch(res, u, url) {
    const s = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    if (s.length < 2) return problem(res, 422, "validation", "q");
    const items = [];
    for (const c of convs.values()) {
      if (!isMember(c, u.id)) continue;
      for (const m of messages.get(c.id)) if (!m.deleted_at && m.kind !== "system" && m.body.toLowerCase().includes(s)) items.push(m);
    }
    sendJson(res, 200, { items: items.reverse().slice(0, 30) });
  }

  return {
    handle(req, res, u, rest, url, raw) {
      if (req.method === "GET" && rest === "search") { handleSearch(res, u, url); return true; }
      return handle(req, res, u, rest, url, raw);
    },
    log,
    conns,
    convs,
    messages,
    profiles,
    /** Someone else posts (as if from their own app). */
    post(fromId, convId, body, extra = {}) {
      return send(convs.get(convId), fromId, { body, ...extra }).m;
    },
    /** Someone starts a direct chat with `toId` and sends a message. */
    directFrom(fromId, toId, body) {
      let c = [...convs.values()].find((x) => x.kind === "direct" && isMember(x, fromId) && isMember(x, toId));
      if (!c) {
        c = createConv("direct", fromId, [toId]);
        toUsers([fromId, toId], "conversation.created", { conversation_id: c.id });
      }
      return { conv: c, message: send(c, fromId, { body }).m };
    },
    /** Someone creates a group or (supervisors) an announcement channel. */
    group(fromId, ids, title, kind = "group") {
      const c = createConv(kind, fromId, ids, title);
      insert(c, fromId, { kind: "system", meta: { action: "created", title } });
      toUsers(memberIds(c), "conversation.created", { conversation_id: c.id });
      return c;
    },
    typing(fromId, convId) {
      const c = convs.get(convId);
      for (const k of conns.values()) if (k.userId !== fromId && memberIds(c).includes(k.userId)) frame(k, "typing", { conversation_id: c.id, user_id: fromId });
    },
    read(userId, convId) {
      const c = convs.get(convId);
      const x = c.members.find((y) => y.user_id === userId);
      Object.assign(x, { last_read_seq: c.last_seq, last_read_at: new Date().toISOString() });
      toUsers(memberIds(c), "read.updated", { conversation_id: c.id, user_id: userId, last_read_seq: c.last_seq, last_read_at: x.last_read_at });
    },
    react(userId, convId, messageId, emoji) {
      const c = convs.get(convId);
      const msg = messages.get(convId).find((y) => y.id === messageId);
      let r = msg.reactions.find((y) => y.emoji === emoji);
      if (!r) msg.reactions.push((r = { emoji, user_ids: [] }));
      r.user_ids.push(userId);
      toUsers(memberIds(c), "reaction.changed", { conversation_id: c.id, message_id: msg.id, reactions: msg.reactions, user_id: userId, emoji, added: true });
    },
    /** A phone call state on an extension (the phone system's call.* facts). */
    setCall(ext, state) {
      if (state === "idle") calls.delete(ext);
      else calls.set(ext, { state, since: calls.get(ext)?.since ?? new Date().toISOString() });
      toAll("extension.changed", { extension: ext, state, user_id: users.find((y) => y.extension === ext)?.id ?? null, since: calls.get(ext)?.since ?? null });
      publishPresence();
    },
    setStatus(userId, status, message) {
      Object.assign(profile(userId), { status, ...(message ? { message: message.text, message_emoji: message.emoji } : {}) });
      publishPresence();
    },
    /** A colleague's app connects (so they show online) without a real stream. */
    online(userId, client = "web") {
      const id = randomUUID();
      conns.set(id, { id, userId, client, res: { write() {} }, idle: false });
      publishPresence();
      return id;
    },
    setFavorite(viewer, id) {
      if (!favorites.has(viewer)) favorites.set(viewer, new Set());
      favorites.get(viewer).add(id);
    },
    /** Ends every live stream (a network drop); apps reconnect by themselves. */
    dropStreams() {
      for (const c of [...conns.values()]) if (c.res.destroy) c.res.destroy();
    },
    streamsOf(userId) {
      return [...conns.values()].filter((c) => c.userId === userId && c.res.destroy);
    },
  };
}
