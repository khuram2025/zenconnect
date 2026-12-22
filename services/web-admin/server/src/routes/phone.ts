import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Principal, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid } from "../lib/db.js";
import { Problem, badRequest, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { parseRange } from "./recordings.js";
import { serviceUrl } from "./services.js";

/**
 * What a phone user needs beyond the softphone, for the console's Phone page, the desktop app and the
 * Chrome extension (bearer token):
 *  - the tenant directory (extensions and who has them) for click-to-call;
 *  - their OWN voicemail box (list, play, mark read or unread, delete), through pbx-control
 *    (zc.<tid>.pbx.cmd.vm_list|vm_update) and the read-only zc_voicemail mount;
 *  - their call-center profile (queues, availability, wrap-up) from the ACD, only for people the ACD
 *    knows as agents.
 * Every query runs under the tenant's RLS; nothing here takes an extension or user id from the request.
 */
type P = { Params: { tid: string; id: string }; Querystring: { q?: string; limit?: string; download?: string } };

const MEMBERS: Role[] = ["tenant_admin", "supervisor", "agent", "developer"];
/** How long one company's list of signed-in phones is reused (GET agent/phones). */
export const PHONES_TTL_MS = 5000;
const CALL_CENTER: Role[] = ["agent", "supervisor", "tenant_admin"];

const VmAction = z.object({ action: z.enum(["read", "unread"]) });
const AgentState = z.object({
  state: z.enum(["available", "away", "logged_out"]),
  reason: z.enum(["break", "lunch", "meeting", "training", "outbound", "other"]).optional(),
});

/** One voicemail message as pbx-control lists it. */
export interface VmMessage {
  id: string;
  folder: string;
  created_at: string | null;
  read_at: string | null;
  caller_name: string | null;
  caller_number: string | null;
  duration_seconds: number;
  path: string | null;
}

/**
 * A voicemail file path from pbx-control (relative to the voicemail root: <profile>/<domain>/<ext>/<file>)
 * that is really in this extension's box, or null.
 */
export function ownVoicemailPath(rel: string | null | undefined, domain: string, ext: string): string | null {
  if (!rel) return null;
  const parts = rel.split("/");
  if (parts.length !== 4) return null;
  if (parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === "." || p === "..")) return null;
  const [, dom, box, file] = parts;
  if (dom !== domain || box !== ext || !/^msg_[A-Za-z0-9-]+\.(wav|mp3)$/.test(file!)) return null;
  return rel;
}

/** Voicemail to text (migration 156): text only when status is done. */
interface VmText { status: "pending" | "done" | "no_speech" | "failed"; text: string | null; language: string | null }

/** Public shape of a message: no file path. */
const publicMessage = (m: VmMessage, transcript: VmText | null) => ({
  id: m.id,
  folder: m.folder,
  created_at: m.created_at,
  read_at: m.read_at,
  caller_name: m.caller_name,
  caller_number: m.caller_number,
  duration_seconds: m.duration_seconds,
  audio: !!m.path,
  transcript,
});

export async function phoneRoutes(api: FastifyInstance, ctx: Ctx) {
  /** The caller's own extension and the tenant's SIP domain. */
  const ownLine = async (tid: string, p: Principal) => {
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<{ username: string | null; sip_domain: string | null }>(
        `SELECT s.username, t.sip_domain FROM tenants t LEFT JOIN sip_subscribers s ON s.id = $2 AND s.tenant_id = t.id WHERE t.id = $1`,
        [tid, p.sip_subscriber_id],
      ),
    );
    return { ext: r.rows[0]?.username ?? null, domain: r.rows[0]?.sip_domain ?? null };
  };

  // ---- directory ---------------------------------------------------------------------------------
  // Everyone in the tenant may look up colleagues to call them: extension and name only (no e-mail).
  api.get<P>("/tenants/:tid/directory", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const q = (req.query.q ?? "").trim().slice(0, 60);
    const n = Number(req.query.limit);
    const limit = Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 200;
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<{ extension: string; name: string | null; person: string | null; id: string; user_id: string | null }>(
        `SELECT s.username AS extension, s.display_name AS name, u.display_name AS person, s.id::text AS id, u.id::text AS user_id
           FROM sip_subscribers s
           LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
          WHERE NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)
            AND ($1 = '' OR s.username LIKE $1 || '%' OR s.display_name ILIKE '%' || $1 || '%' OR u.display_name ILIKE '%' || $1 || '%')
          ORDER BY s.username
          LIMIT $2`,
        [q.replace(/[%_\\]/g, ""), limit + 1],
      ),
    );
    const rows = r.rows.slice(0, limit);
    return {
      items: rows.map((x) => ({
        extension: x.extension,
        name: x.person ?? x.name ?? `Extension ${x.extension}`,
        label: x.person && x.name && x.name !== x.person ? x.name : null,
        is_me: x.id === principal.sip_subscriber_id,
        // The colleague's web_users id (null for an extension with no user), for presence and chat.
        user_id: x.user_id,
      })),
      truncated: r.rows.length > limit,
    };
  });

  // ---- phones online -----------------------------------------------------------------------------
  // Which colleagues have a phone signed in (desk phone, softphone or app), so the dialer can say
  // "phone online/offline" before a call. Extensions only, the same people the directory lists (hidden
  // staff left out). pbx-control answers from the phone system's registrations; the answer is kept for
  // a few seconds per company so a room of open dialers asks the phone system once.
  const phonesCache = new Map<string, { at: number; online: string[] }>();
  api.get<P>("/tenants/:tid/agent/phones", async (req, reply) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, MEMBERS);
    reply.header("Cache-Control", "no-store");
    const hit = phonesCache.get(tid);
    if (hit && Date.now() - hit.at < PHONES_TTL_MS) return { online: hit.online, checked_at: new Date(hit.at).toISOString() };
    if (!ctx.bus.hasNats) throw new Problem(503, "phone_system_unavailable", "Phone system not connected", "This console is not connected to the phone system.");
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "cmd.registrations", data: {} });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 4000);
    } catch {
      throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Try again in a moment.");
    }
    // A company whose extensions the phone system has not been given yet has no phone signed in.
    if (res.ok !== true && res.code === "unknown_tenant") res = { ok: true, extensions: [] };
    if (res.ok !== true || !Array.isArray(res.extensions)) {
      throw new Problem(502, "phone_system_failed", "Phone system error", "The phone system could not list signed-in phones.");
    }
    const registered = (res.extensions as unknown[]).filter((x): x is string => typeof x === "string" && /^[0-9]{2,8}$/.test(x));
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<{ extension: string }>(
        `SELECT s.username AS extension FROM sip_subscribers s
          WHERE s.username = ANY($1::text[])
            AND NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)
          ORDER BY s.username`,
        [registered],
      ),
    );
    const at = Date.now();
    const online = r.rows.map((x) => x.extension);
    phonesCache.set(tid, { at, online });
    return { online, checked_at: new Date(at).toISOString() };
  });

  // ---- voicemail ---------------------------------------------------------------------------------
  const pbx = async (tid: string, action: "vm_list" | "vm_update", data: Record<string, unknown>) => {
    if (!ctx.bus.hasNats) throw new Problem(503, "voicemail_unavailable", "Voicemail unavailable", "This console is not connected to the phone system.");
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: `cmd.${action}`, data });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 5000);
    } catch {
      throw new Problem(503, "voicemail_unavailable", "Voicemail unavailable", "The phone system did not answer. Try again in a moment.");
    }
    if (res.ok !== true) {
      const code = String(res.code ?? "failed");
      if (code === "not_found") throw notFound("Message");
      if (code === "unknown_extension") throw new Problem(404, "no_mailbox", "No mailbox", "Your extension has no voicemail box on the phone system.");
      if (code === "invalid") throw badRequest(String(res.message ?? "Invalid request"));
      throw new Problem(502, "voicemail_failed", "Voicemail error", "The phone system could not do that. Try again in a moment.");
    }
    return res;
  };

  const mailbox = async (req: FastifyRequest<P>) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const line = await ownLine(tid, principal);
    if (!line.ext || !line.domain) throw new Problem(409, "no_extension", "No extension", "Your account has no extension, so it has no voicemail. Ask an admin to link one in Users.");
    return { tid, principal, ext: line.ext, domain: line.domain };
  };

  api.get<P>("/tenants/:tid/me/voicemail", async (req, reply) => {
    const { tid, ext } = await mailbox(req);
    const res = await pbx(tid, "vm_list", { extension: ext });
    const msgs = (Array.isArray(res.messages) ? res.messages : []) as VmMessage[];
    // The texts of this box, for the messages the phone system just listed.
    const texts = new Map((await ctx.db.tenant(tid, (c) => c.query<VmText & { id: string }>(
      `SELECT message_id::text AS id, status, text, language FROM voicemail_transcripts
        WHERE tenant_id = $1 AND extension = $2 AND message_id::text = ANY($3::text[])`,
      [tid, ext, msgs.map((m) => m.id)]))).rows.map(({ id, ...t }) => [id, t]));
    reply.header("Cache-Control", "no-store");
    return { extension: ext, new: msgs.filter((m) => !m.read_at).length, total: msgs.length,
      items: msgs.map((m) => publicMessage(m, texts.get(m.id) ?? null)) };
  });

  // Plays (or downloads) one of the caller's own messages: the id is looked up again in their box,
  // and the file must resolve under <voicemail root>/<profile>/<tenant domain>/<extension>/.
  const recent = new Map<string, number>();
  api.get<P>("/tenants/:tid/me/voicemail/:id/audio", async (req, reply) => {
    const { tid, principal, ext, domain } = await mailbox(req);
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Message");
    const dir = ctx.cfg.voicemailDir;
    if (!dir) throw new Problem(503, "voicemail_unavailable", "Voicemail unavailable", "This console cannot reach the voicemail storage.");
    const res = await pbx(tid, "vm_list", { extension: ext });
    const msg = ((res.messages ?? []) as VmMessage[]).find((m) => m.id === id);
    if (!msg) throw notFound("Message");
    const rel = ownVoicemailPath(msg.path, domain, ext);
    if (!rel) throw new Problem(404, "audio_missing", "Recording not found", "This message has no audio file.");
    let file: string;
    let size: number;
    try {
      const root = await realpath(dir);
      file = await realpath(`${root}/${rel}`);
      if (!file.startsWith(`${root}${sep}${rel.split("/")[0]}${sep}${domain}${sep}${ext}${sep}`)) throw new Error("outside");
      const st = await stat(file);
      if (!st.isFile()) throw new Error("not a file");
      size = st.size;
    } catch {
      throw new Problem(404, "audio_missing", "Recording not found", "The audio for this message is not on this system.");
    }
    const range = parseRange(req.headers.range, size);
    if (range === "invalid") {
      reply.header("Content-Range", `bytes */${size}`);
      throw new Problem(416, "range_not_satisfiable", "Range not satisfiable");
    }
    if (!range || range.start === 0) {
      const key = `${principal.id}:${id}`;
      const now = Date.now();
      if ((recent.get(key) ?? 0) < now - 60_000) {
        recent.set(key, now);
        if (recent.size > 5000) for (const [k, at] of recent) if (at < now - 60_000) recent.delete(k);
        await ctx.db.tenant(tid, (c) => audit(c, tid, principal.id, "voicemail.played", `voicemail:${ext}/${id}`, {}));
      }
    }
    const type = rel.endsWith(".mp3") ? "audio/mpeg" : "audio/wav";
    reply
      .header("Content-Type", type)
      .header("Accept-Ranges", "bytes")
      .header("Cache-Control", "private, no-store")
      .header("Content-Disposition", `${req.query.download === "1" ? "attachment" : "inline"}; filename="voicemail-${id.slice(0, 8)}.${rel.endsWith(".mp3") ? "mp3" : "wav"}"`);
    if (range) {
      reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${size}`).header("Content-Length", String(range.end - range.start + 1));
      return reply.send(createReadStream(file, { start: range.start, end: range.end }));
    }
    reply.header("Content-Length", String(size));
    return reply.send(createReadStream(file));
  });

  api.post<P>("/tenants/:tid/me/voicemail/:id", async (req) => {
    const { tid, ext } = await mailbox(req);
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Message");
    const b = parse(VmAction, req.body);
    const res = await pbx(tid, "vm_update", { extension: ext, id, action: b.action });
    return { id, action: b.action, new: res.new ?? null, total: res.total ?? null };
  });

  api.delete<P>("/tenants/:tid/me/voicemail/:id", async (req, reply) => {
    const { tid, principal, ext } = await mailbox(req);
    const { id } = req.params;
    if (!isUuid(id)) throw notFound("Message");
    await pbx(tid, "vm_update", { extension: ext, id, action: "delete" });
    await ctx.db.tenant(tid, (c) => audit(c, tid, principal.id, "voicemail.deleted", `voicemail:${ext}/${id}`, {}));
    return reply.status(204).send();
  });

  // ---- call center (ACD) -------------------------------------------------------------------------
  const acd = async (tid: string, p: Principal, roles: Role[], method: string, path: string, body?: unknown, asService = false) => {
    const base = serviceUrl("acd");
    if (!base) throw new Problem(503, "service_not_installed", "Not installed", "The contact center is not part of this installation.");
    const line = await ownLine(tid, p);
    const token = asService
      ? await ctx.issuer.mint({ sub: "service:web-admin", aud: "acd", tid, roles: [], act: { sub: p.id }, ttlSeconds: 60 })
      : await ctx.issuer.mint({ sub: p.id, aud: "acd", tid, roles, ext: line.ext });
    let res: Response;
    try {
      res = await fetch(`${base}/api/v1/tenants/${tid}/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new Problem(503, "service_unavailable", "Contact center unavailable", "The contact center did not answer. Try again in a moment.");
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };

  // The caller's call-center profile. `eligible` is false (and nothing else is returned) for people the
  // contact center does not know as agents, so clients show call-center controls only to eligible users.
  api.get<P>("/tenants/:tid/agent/profile", async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, MEMBERS);
    reply.header("Cache-Control", "no-store");
    if (!roles.some((r) => CALL_CENTER.includes(r))) return { eligible: false, reason: "not_an_agent" };
    if (!serviceUrl("acd")) return { eligible: false, reason: "no_contact_center" };
    const me = await acd(tid, principal, roles, "GET", "agents/me");
    if (me.status === 404) return { eligible: false, reason: "not_an_agent" };
    if (me.status !== 200 || !me.json) throw new Problem(502, "service_error", "Contact center error", `The contact center answered ${me.status}.`);
    const agent = me.json as { queue_ids?: string[]; enabled?: boolean } & Record<string, unknown>;
    const ids = new Set(agent.queue_ids ?? []);
    let queues: Array<{ id: string; name: string; display_name: string | null; number: string | null }> = [];
    let queuesError = false;
    if (ids.size) {
      // Agents may not list queues themselves; web-admin asks as itself and returns only their own.
      const q = await acd(tid, principal, roles, "GET", "queues", undefined, true).catch(() => null);
      if (q?.status === 200 && Array.isArray((q.json as { items?: unknown[] })?.items)) {
        queues = ((q.json as { items: Array<Record<string, unknown>> }).items)
          .filter((x) => ids.has(String(x.id)))
          .map((x) => ({ id: String(x.id), name: String(x.name ?? ""), display_name: (x.display_name as string) || null, number: (x.number as string) || null }));
      } else queuesError = true;
    }
    return {
      eligible: true,
      agent: {
        state: agent.state ?? null,
        reason: agent.reason ?? null,
        pending_state: agent.pending_state ?? null,
        since: agent.since ?? null,
        enabled: agent.enabled !== false,
        extension: agent.extension ?? null,
        answered_today: agent.answered_today ?? 0,
      },
      queues,
      queues_unavailable: queuesError,
    };
  });

  // Availability and finishing wrap-up early (state available ends wrap-up; ACD rules apply: on a call
  // the change waits until the call ends, `pending`).
  api.put<P>("/tenants/:tid/agent/state", async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, CALL_CENTER);
    const b = parse(AgentState, req.body);
    const res = await acd(tid, principal, roles, "PUT", "agents/me/state", b.state === "away" ? { state: "away", reason: b.reason ?? "other" } : { state: b.state });
    if (res.status === 404) throw new Problem(404, "not_an_agent", "Not an agent", "The contact center does not know you as an agent.");
    if (res.status === 422 || res.status === 409) {
      throw new Problem(422, "state_refused", "Status not changed", String((res.json as { detail?: string })?.detail ?? "That status is not possible right now."));
    }
    if (res.status !== 200 || !res.json) throw new Problem(502, "service_error", "Contact center error", `The contact center answered ${res.status}.`);
    const r = res.json as { pending?: boolean; agent?: Record<string, unknown> };
    return { ok: true, pending: !!r.pending, state: r.agent?.state ?? null, pending_state: r.agent?.pending_state ?? null };
  });
}
