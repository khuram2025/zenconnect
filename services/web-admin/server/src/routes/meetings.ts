import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Ctx } from "../app.js";
import { requireTenant, requireUser, type Principal, type Role } from "../auth/principal.js";
import type { Tx } from "../lib/db.js";
import { isUuid } from "../lib/db.js";
import { limitOf } from "../lib/audit.js";
import { Problem, badRequest, forbidden, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { LiveKit } from "../meetings/livekit.js";
import { meetingIcs } from "../meetings/ics.js";

/**
 * Meetings (migration 037): scheduled and instant video meetings on the appliance's LiveKit SFU.
 *
 * web-admin owns the meeting records, who may join and with which rights, the lobby, and every host
 * action; LiveKit only forwards media. Browsers get a 10-minute join token with no admin rights, so
 * muting someone, removing them, admitting from the lobby or ending the meeting always comes through
 * here, where the caller's role in the meeting is checked.
 *
 * Roles in a meeting: host (the organizer), cohost (invited as or made co-host), attendee (anyone else
 * in the company) and guest (joined by link without an account, always through the lobby rules).
 * Guests use the /public/meet/... routes; they have no session.
 */

type P = { Params: { tid: string; id: string; lid: string; identity: string; code: string } };
type Q = { Querystring: { scope?: string; limit?: string; cursor?: string; q?: string; ticket?: string; wait?: string } };

const MEMBERS: Role[] = ["tenant_admin", "supervisor", "agent", "developer"];
export type MeetingRole = "host" | "cohost" | "attendee" | "guest";
const HOSTS: MeetingRole[] = ["host", "cohost"];

const CODE_LETTERS = "abcdefghijkmnopqrstuvwxyz"; // no "l": it reads like 1 and I in many fonts
export const newCode = () => Array.from({ length: 10 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
export const prettyCode = (c: string) => `${c.slice(0, 3)}-${c.slice(3, 7)}-${c.slice(7)}`;
const normCode = (c: string) => c.toLowerCase().replace(/[^a-z]/g, "");
const newPasscode = () => String(randomInt(100000, 1000000));
const sha256 = (s: string) => createHash("sha256").update(s).digest();
export const roomName = (meetingId: string) => `m-${meetingId}`;

const Invitee = z.union([
  z.object({ user_id: z.string().uuid(), role: z.enum(["cohost", "attendee"]).optional() }).strict(),
  z.object({ email: z.string().trim().toLowerCase().email().max(200), name: z.string().trim().min(1).max(120).optional(), role: z.enum(["cohost", "attendee"]).optional() }).strict(),
]);

const Settings = {
  title: z.string().trim().min(1).max(120),
  description: z.string().max(4000).nullable(),
  starts_at: z.string().datetime({ offset: true }).nullable(),
  duration_minutes: z.number().int().min(5).max(1440),
  time_zone: z.string().max(64).nullable(),
  recurrence: z.enum(["daily", "weekdays", "weekly", "monthly"]).nullable(),
  recurrence_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lobby: z.enum(["nobody", "guests", "everyone"]),
  allow_guests: z.boolean(),
  // true = make one up, a string = this one, null = none.
  passcode: z.union([z.literal(true), z.string().regex(/^[0-9]{4,10}$/, "4 to 10 digits"), z.null()]),
  mute_on_entry: z.boolean(),
  camera_off_on_entry: z.boolean(),
  chat_enabled: z.boolean(),
  attendees_can_share: z.boolean(),
};

const Create = z.object({
  kind: z.enum(["instant", "scheduled", "call"]).default("scheduled"),
  title: Settings.title.optional(),
  description: Settings.description.optional(),
  starts_at: Settings.starts_at.optional(),
  duration_minutes: Settings.duration_minutes.optional(),
  time_zone: Settings.time_zone.optional(),
  recurrence: Settings.recurrence.optional(),
  recurrence_until: Settings.recurrence_until.optional(),
  lobby: Settings.lobby.optional(),
  allow_guests: Settings.allow_guests.optional(),
  passcode: Settings.passcode.optional(),
  mute_on_entry: Settings.mute_on_entry.optional(),
  camera_off_on_entry: Settings.camera_off_on_entry.optional(),
  chat_enabled: Settings.chat_enabled.optional(),
  attendees_can_share: Settings.attendees_can_share.optional(),
  invitees: z.array(Invitee).max(300).optional(),
  /** Ring the invited colleagues now (Meet now, video call from a person). */
  ring: z.boolean().optional(),
}).strict();

const Patch = z.object({
  title: Settings.title.optional(),
  description: Settings.description.optional(),
  starts_at: Settings.starts_at.optional(),
  duration_minutes: Settings.duration_minutes.optional(),
  time_zone: Settings.time_zone.optional(),
  recurrence: Settings.recurrence.optional(),
  recurrence_until: Settings.recurrence_until.optional(),
  lobby: Settings.lobby.optional(),
  allow_guests: Settings.allow_guests.optional(),
  passcode: Settings.passcode.optional(),
  mute_on_entry: Settings.mute_on_entry.optional(),
  camera_off_on_entry: Settings.camera_off_on_entry.optional(),
  chat_enabled: Settings.chat_enabled.optional(),
  attendees_can_share: Settings.attendees_can_share.optional(),
  invitees: z.array(Invitee).max(300).optional(),
}).strict();

const GuestJoin = z.object({
  name: z.string().trim().min(1, "Enter your name").max(80),
  passcode: z.string().trim().max(10).optional(),
}).strict();

const Mute = z.object({ kind: z.enum(["audio", "video", "screen", "all"]).default("audio") }).strict();
const RoleBody = z.object({ role: z.enum(["cohost", "attendee"]) }).strict();
const Ring = z.object({ user_ids: z.array(z.string().uuid()).min(1).max(50) }).strict();
const Respond = z.object({ response: z.enum(["accepted", "tentative", "declined"]) }).strict();
const Lock = z.object({ locked: z.boolean() }).strict();

interface MeetingRow {
  id: string;
  tenant_id: string;
  code: string;
  title: string;
  description: string | null;
  kind: "instant" | "scheduled" | "call";
  organizer_id: string | null;
  organizer_name: string | null;
  starts_at: Date | null;
  duration_minutes: number;
  time_zone: string | null;
  recurrence: string | null;
  recurrence_until: string | null;
  lobby: "nobody" | "guests" | "everyone";
  allow_guests: boolean;
  passcode: string | null;
  mute_on_entry: boolean;
  camera_off_on_entry: boolean;
  chat_enabled: boolean;
  attendees_can_share: boolean;
  locked: boolean;
  status: "scheduled" | "live" | "ended" | "cancelled";
  started_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const MEETING_COLS = `m.id, m.tenant_id, m.code, m.title, m.description, m.kind, m.organizer_id, o.display_name AS organizer_name,
  m.starts_at, m.duration_minutes, m.time_zone, m.recurrence, to_char(m.recurrence_until, 'YYYY-MM-DD') AS recurrence_until,
  m.lobby, m.allow_guests, m.passcode, m.mute_on_entry, m.camera_off_on_entry, m.chat_enabled, m.attendees_can_share,
  m.locked, m.status, m.started_at, m.ended_at, m.created_at, m.updated_at`;
const MEETING_FROM = "meetings m LEFT JOIN web_users o ON o.id = m.organizer_id";

/** The origin people open links on: the console's own address (behind the TLS proxy on 9443). */
export function publicOrigin(req: FastifyRequest): string {
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost").split(",")[0]!.trim();
  const proto = String(req.headers["x-forwarded-proto"] ?? (req.protocol || "https")).split(",")[0]!.trim();
  return `${proto}://${host}`;
}

/** Where links that leave the browser point (invites, .ics): PUBLIC_URL when set, else the request's address. */
function linkOrigin(ctx: Ctx, req: FastifyRequest): string {
  return ctx.cfg.publicUrl ?? publicOrigin(req);
}

function liveKitUrl(ctx: Ctx, req: FastifyRequest): string {
  const pub = ctx.cfg.livekit?.publicUrl;
  if (pub) return pub;
  return `${publicOrigin(req).replace(/^http/, "ws")}/lk`;
}

async function loadMeeting(c: Tx, id: string): Promise<MeetingRow | null> {
  const r = await c.query<MeetingRow>(`SELECT ${MEETING_COLS} FROM ${MEETING_FROM} WHERE m.id = $1`, [id]);
  return r.rows[0] ?? null;
}

/** My role in a meeting, or null when I was not invited (any colleague may still join as attendee). */
async function roleOf(c: Tx, m: MeetingRow, userId: string): Promise<MeetingRole> {
  if (m.organizer_id === userId) return "host";
  const r = await c.query<{ role: string }>("SELECT role FROM meeting_invitees WHERE meeting_id = $1 AND user_id = $2", [m.id, userId]);
  return r.rows[0]?.role === "cohost" ? "cohost" : "attendee";
}

function endsAt(m: Pick<MeetingRow, "starts_at" | "duration_minutes">): Date | null {
  return m.starts_at ? new Date(m.starts_at.getTime() + m.duration_minutes * 60_000) : null;
}

/** The next start of a recurring meeting that has not ended yet (or the one start of a single meeting). */
export function nextOccurrence(m: Pick<MeetingRow, "starts_at" | "duration_minutes" | "recurrence" | "recurrence_until">, now = new Date()): Date | null {
  if (!m.starts_at) return null;
  const first = new Date(m.starts_at);
  if (!m.recurrence) return first;
  const until = m.recurrence_until ? new Date(`${m.recurrence_until}T23:59:59Z`) : null;
  const dur = m.duration_minutes * 60_000;
  let d = new Date(first);
  for (let i = 0; i < 2000; i++) {
    if (until && d > until) return null;
    const weekday = d.getUTCDay();
    const ok = m.recurrence !== "weekdays" || (weekday !== 0 && weekday !== 6);
    if (ok && d.getTime() + dur > now.getTime()) return d;
    d = new Date(d);
    if (m.recurrence === "daily" || m.recurrence === "weekdays") d.setUTCDate(d.getUTCDate() + 1);
    else if (m.recurrence === "weekly") d.setUTCDate(d.getUTCDate() + 7);
    else d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return null;
}

function view(ctx: Ctx, m: MeetingRow, req: FastifyRequest, extra: Record<string, unknown> = {}) {
  const next = nextOccurrence(m);
  return {
    id: m.id,
    code: m.code,
    code_display: prettyCode(m.code),
    join_url: `${linkOrigin(ctx, req)}/m/${m.code}`,
    title: m.title,
    description: m.description,
    kind: m.kind,
    organizer: m.organizer_id ? { user_id: m.organizer_id, name: m.organizer_name } : null,
    starts_at: m.starts_at?.toISOString() ?? null,
    next_start: next?.toISOString() ?? null,
    duration_minutes: m.duration_minutes,
    time_zone: m.time_zone,
    recurrence: m.recurrence,
    recurrence_until: m.recurrence_until,
    lobby: m.lobby,
    allow_guests: m.allow_guests,
    mute_on_entry: m.mute_on_entry,
    camera_off_on_entry: m.camera_off_on_entry,
    chat_enabled: m.chat_enabled,
    attendees_can_share: m.attendees_can_share,
    locked: m.locked,
    status: m.status,
    started_at: m.started_at?.toISOString() ?? null,
    ended_at: m.ended_at?.toISOString() ?? null,
    created_at: m.created_at.toISOString(),
    ...extra,
  };
}

async function invitees(c: Tx, meetingId: string) {
  const r = await c.query(
    `SELECT i.id, i.user_id, i.email, COALESCE(u.display_name, i.name, i.email) AS name, i.role, i.response, s.username AS extension
       FROM meeting_invitees i
       LEFT JOIN web_users u ON u.id = i.user_id
       LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
      WHERE i.meeting_id = $1 ORDER BY i.role = 'cohost' DESC, name`,
    [meetingId],
  );
  return r.rows;
}

async function setInvitees(c: Tx, tid: string, meetingId: string, organizerId: string | null, list: z.infer<typeof Invitee>[]) {
  const userIds = [...new Set(list.flatMap((i) => ("user_id" in i ? [i.user_id] : [])))].filter((u) => u !== organizerId);
  if (userIds.length) {
    const ok = await c.query<{ id: string }>("SELECT id FROM web_users WHERE id = ANY($1::uuid[]) AND NOT disabled", [userIds]);
    const found = new Set(ok.rows.map((r) => r.id));
    const missing = userIds.filter((u) => !found.has(u));
    if (missing.length) throw badRequest("Some people could not be found", [{ field: "invitees", message: `Unknown people: ${missing.length}` }]);
  }
  const keepUsers: string[] = [];
  const keepEmails: string[] = [];
  for (const i of list) {
    if ("user_id" in i) {
      if (i.user_id === organizerId) continue;
      keepUsers.push(i.user_id);
      await c.query(
        `INSERT INTO meeting_invitees (tenant_id, meeting_id, user_id, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, meeting_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET role = EXCLUDED.role`,
        [tid, meetingId, i.user_id, i.role ?? "attendee"],
      );
    } else {
      keepEmails.push(i.email);
      await c.query(
        `INSERT INTO meeting_invitees (tenant_id, meeting_id, email, name, role) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, meeting_id, email) WHERE email IS NOT NULL DO UPDATE SET name = COALESCE(EXCLUDED.name, meeting_invitees.name), role = EXCLUDED.role`,
        [tid, meetingId, i.email, i.name ?? null, i.role ?? "attendee"],
      );
    }
  }
  await c.query(
    `DELETE FROM meeting_invitees WHERE meeting_id = $1
       AND ((user_id IS NOT NULL AND NOT (user_id = ANY($2::uuid[]))) OR (email IS NOT NULL AND NOT (email = ANY($3::text[]))))`,
    [meetingId, keepUsers, keepEmails],
  );
}

export async function meetingRoutes(api: FastifyInstance, ctx: Ctx) {
  const lk = ctx.cfg.livekit ? new LiveKit(ctx.cfg.livekit) : null;
  const need = () => {
    if (!lk) throw new Problem(503, "meetings_not_installed", "Meetings are not set up", "This installation has no meeting server yet (LiveKit). Ask your administrator.");
    return lk;
  };

  /** Tells a meeting's room (all, or just the hosts) that something changed, so screens refresh at once. */
  const notifyRoom = async (meetingId: string, payload: Record<string, unknown>, destinationIdentities?: string[]) => {
    if (!lk) return;
    try {
      await lk.sendData(roomName(meetingId), payload, { topic: "zc.meeting", destinationIdentities });
    } catch {
      // The room may not exist yet (nobody joined); screens poll as well.
    }
  };

  const publish = (tid: string, event: string, data: Record<string, unknown>) => {
    const { subject, envelope } = makeEvent({ tenantId: tid, domain: "meeting", event: event.replace(/^meeting\./, ""), data, subject: `meeting/${data.meeting_id}` });
    return ctx.bus.publish(subject, envelope);
  };

  /** Issues the LiveKit join token for someone allowed in, marks the meeting live and records attendance. */
  async function admit(c: Tx, req: FastifyRequest, m: MeetingRow, who: { identity: string; name: string; role: MeetingRole; user_id: string | null; ext?: string | null }) {
    const sources = HOSTS.includes(who.role) || m.attendees_can_share
      ? ["camera", "microphone", "screen_share", "screen_share_audio"]
      : ["camera", "microphone"];
    const token = await need().token({
      identity: who.identity,
      name: who.name,
      video: {
        room: roomName(m.id), roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true,
        canPublishSources: sources, canUpdateOwnMetadata: true,
      },
      metadata: JSON.stringify({ role: who.role, user_id: who.user_id, ext: who.ext ?? null, guest: who.role === "guest" }),
      ttlSeconds: 600,
    });
    if (m.status !== "live") {
      await c.query("UPDATE meetings SET status = 'live', started_at = COALESCE(started_at, now()), ended_at = NULL, updated_at = now() WHERE id = $1", [m.id]);
      // Create the room up front, so the room settings (empty timeout) are ours rather than LiveKit's defaults.
      try {
        await need().createRoom(roomName(m.id), { emptyTimeout: 300, departureTimeout: 60 });
      } catch (e) {
        req.log.warn({ err: (e as Error).message }, "livekit create room failed");
      }
      await publish(m.tenant_id, "meeting.started", { meeting_id: m.id });
    }
    await c.query(
      "INSERT INTO meeting_attendance (tenant_id, meeting_id, identity, user_id, name, guest) VALUES ($1, $2, $3, $4, $5, $6)",
      [m.tenant_id, m.id, who.identity, who.user_id, who.name, who.role === "guest"],
    );
    return {
      status: "admitted" as const,
      url: liveKitUrl(ctx, req),
      token,
      identity: who.identity,
      role: who.role,
      meeting: view(ctx, m, req, { passcode: HOSTS.includes(who.role) ? m.passcode : undefined }),
    };
  }

  async function myExtension(c: Tx, p: Principal): Promise<string | null> {
    if (!p.sip_subscriber_id) return null;
    const r = await c.query<{ username: string }>("SELECT username FROM sip_subscribers WHERE id = $1", [p.sip_subscriber_id]);
    return r.rows[0]?.username ?? null;
  }

  async function hostOf(req: FastifyRequest, tid: string, id: string) {
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    if (!isUuid(id)) throw notFound("Meeting");
    return ctx.db.tenant(tid, async (c) => {
      const m = await loadMeeting(c, id);
      if (!m) throw notFound("Meeting");
      const role = await roleOf(c, m, principal.id);
      if (!HOSTS.includes(role)) throw forbidden("Only the organizer and co-hosts can do this");
      return { m, principal, role };
    });
  }

  // ---- signed-in people ----------------------------------------------------------------------------

  api.get("/meetings/config", async (req) => {
    requireUser(req);
    return { installed: !!lk };
  });

  // My meetings: ones I organise or was invited to. upcoming (default) = not ended yet; past = ended.
  api.get<P & Q>("/tenants/:tid/meetings", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const scope = req.query.scope === "past" ? "past" : "upcoming";
    const limit = limitOf(req.query.limit, 50);
    const q = (req.query.q ?? "").trim().slice(0, 80);
    return ctx.db.tenant(tid, async (c) => {
      const params: unknown[] = [principal.id];
      const where = [`(m.organizer_id = $1 OR EXISTS (SELECT 1 FROM meeting_invitees i WHERE i.meeting_id = m.id AND i.user_id = $1)
                       OR EXISTS (SELECT 1 FROM meeting_attendance a WHERE a.meeting_id = m.id AND a.user_id = $1))`];
      if (q) {
        params.push(`%${q.replace(/[%_\\]/g, (x) => `\\${x}`)}%`);
        where.push(`m.title ILIKE $${params.length}`);
      }
      if (scope === "upcoming") {
        where.push(`m.status IN ('scheduled', 'live')`);
        where.push(`(m.status = 'live' OR m.recurrence IS NOT NULL OR (m.kind = 'scheduled' AND m.starts_at + make_interval(mins => m.duration_minutes) > now() - interval '1 hour')
                     OR (m.kind <> 'scheduled' AND m.created_at > now() - interval '12 hours'))`);
      } else {
        where.push(`(m.status IN ('ended', 'cancelled') OR (m.recurrence IS NULL AND m.kind = 'scheduled' AND m.starts_at + make_interval(mins => m.duration_minutes) <= now() - interval '1 hour')
                     OR (m.kind <> 'scheduled' AND m.status <> 'live' AND m.created_at <= now() - interval '12 hours'))`);
      }
      params.push(limit + 1);
      const order = scope === "upcoming" ? "COALESCE(m.starts_at, m.created_at) ASC, m.id" : "COALESCE(m.ended_at, m.starts_at, m.created_at) DESC, m.id";
      const r = await c.query<MeetingRow & { my_role: string; invitee_count: number; attended: number; response: string | null }>(
        `SELECT ${MEETING_COLS},
                (SELECT count(*)::int FROM meeting_invitees i WHERE i.meeting_id = m.id) AS invitee_count,
                (SELECT count(DISTINCT COALESCE(a.user_id::text, a.identity))::int FROM meeting_attendance a WHERE a.meeting_id = m.id) AS attended,
                (SELECT i.response FROM meeting_invitees i WHERE i.meeting_id = m.id AND i.user_id = $1) AS response,
                CASE WHEN m.organizer_id = $1 THEN 'host'
                     WHEN EXISTS (SELECT 1 FROM meeting_invitees i WHERE i.meeting_id = m.id AND i.user_id = $1 AND i.role = 'cohost') THEN 'cohost'
                     ELSE 'attendee' END AS my_role
           FROM ${MEETING_FROM} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $${params.length}`,
        params,
      );
      let rows = r.rows;
      if (scope === "upcoming") {
        // Recurring meetings sort by their next start; series that are over drop out.
        rows = rows
          .map((m) => ({ m, next: m.recurrence ? nextOccurrence(m) : m.starts_at }))
          .filter((x) => !x.m.recurrence || x.next)
          .sort((a, b) => (a.m.status === "live" ? -1 : 0) - (b.m.status === "live" ? -1 : 0) || (a.next ?? a.m.created_at).getTime() - (b.next ?? b.m.created_at).getTime())
          .map((x) => x.m);
      }
      const more = rows.length > limit;
      return {
        items: rows.slice(0, limit).map((m) => view(ctx, m, req, { my_role: m.my_role, invitee_count: m.invitee_count, attended: m.attended, response: m.response })),
        next_cursor: more ? "more" : null,
      };
    });
  });

  api.post<P>("/tenants/:tid/meetings", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const b = parse(Create, req.body);
    if (b.kind === "scheduled" && !b.starts_at) throw badRequest("Pick a start time", [{ field: "starts_at", message: "Pick a start time" }]);
    if (b.recurrence && !b.starts_at) throw badRequest("A repeating meeting needs a start time", [{ field: "recurrence", message: "Needs a start time" }]);
    const title = b.title ?? (b.kind === "scheduled" ? "Meeting" : `${principal.display_name}'s meeting`);
    const passcode = b.passcode === true ? newPasscode() : b.passcode ?? null;
    const m = await ctx.db.tenant(tid, async (c) => {
      let id = "";
      for (let attempt = 0; ; attempt++) {
        try {
          await c.query("SAVEPOINT code");
          const r = await c.query<{ id: string }>(
            `INSERT INTO meetings (tenant_id, code, title, description, kind, organizer_id, starts_at, duration_minutes, time_zone,
                                   recurrence, recurrence_until, lobby, allow_guests, passcode, mute_on_entry, camera_off_on_entry,
                                   chat_enabled, attendees_can_share)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
            [tid, newCode(), title, b.description ?? null, b.kind, principal.id, b.starts_at ?? (b.kind === "scheduled" ? null : new Date().toISOString()),
              b.duration_minutes ?? (b.kind === "scheduled" ? 30 : 60), b.time_zone ?? null, b.recurrence ?? null, b.recurrence_until ?? null,
              b.lobby ?? "guests", b.allow_guests ?? true, passcode, b.mute_on_entry ?? false, b.camera_off_on_entry ?? false,
              b.chat_enabled ?? true, b.attendees_can_share ?? true],
          );
          id = r.rows[0]!.id;
          break;
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT code");
          if ((e as { code?: string }).code !== "23505" || attempt > 4) throw e;
        }
      }
      if (b.invitees?.length) await setInvitees(c, tid, id, principal.id, b.invitees);
      return (await loadMeeting(c, id))!;
    });
    const inv = await ctx.db.tenant(tid, (c) => invitees(c, m.id));
    await publish(tid, "meeting.created", { meeting_id: m.id, kind: m.kind });
    const ringIds = inv.filter((i) => i.user_id).map((i) => i.user_id as string);
    if (b.ring && ringIds.length) await publish(tid, "meeting.ring", { meeting_id: m.id, user_ids: ringIds, from_user_id: principal.id });
    reply.status(201);
    return view(ctx, m, req, { my_role: "host", passcode: m.passcode, invitees: inv });
  });

  api.get<P>("/tenants/:tid/meetings/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    if (!isUuid(id)) throw notFound("Meeting");
    return ctx.db.tenant(tid, async (c) => {
      const m = await loadMeeting(c, id);
      if (!m) throw notFound("Meeting");
      const role = await roleOf(c, m, principal.id);
      const att = await c.query(
        `SELECT identity, user_id, name, guest, min(joined_at) AS joined_at, max(COALESCE(left_at, now())) AS last_seen,
                sum(extract(epoch FROM COALESCE(left_at, now()) - joined_at))::int AS seconds, bool_or(left_at IS NULL) AS present
           FROM meeting_attendance WHERE meeting_id = $1 GROUP BY identity, user_id, name, guest ORDER BY min(joined_at)`,
        [id],
      );
      return view(ctx, m, req, {
        my_role: role,
        passcode: HOSTS.includes(role) ? m.passcode : m.passcode ? "required" : null,
        invitees: await invitees(c, id),
        attendance: att.rows,
      });
    });
  });

  // Resolve a join code typed into "Join with a code".
  api.get<P>("/tenants/:tid/meetings/by-code/:code", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, MEMBERS);
    const code = normCode(req.params.code);
    if (code.length !== 10) throw notFound("Meeting");
    const r = await ctx.db.tenant(tid, (c) => c.query<{ id: string }>("SELECT id FROM meetings WHERE code = $1 AND status <> 'cancelled'", [code]));
    if (!r.rows[0]) throw notFound("Meeting");
    return { id: r.rows[0].id, code, join_path: `/m/${code}` };
  });

  api.patch<P>("/tenants/:tid/meetings/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await hostOf(req, tid, id);
    const b = parse(Patch, req.body);
    const sets: string[] = [];
    const vals: unknown[] = [];
    const col = (name: string, v: unknown) => {
      vals.push(v);
      sets.push(`${name} = $${vals.length}`);
    };
    for (const k of ["title", "description", "starts_at", "duration_minutes", "time_zone", "recurrence", "recurrence_until", "lobby",
      "allow_guests", "mute_on_entry", "camera_off_on_entry", "chat_enabled", "attendees_can_share"] as const) {
      if (b[k] !== undefined) col(k, b[k]);
    }
    if (b.passcode !== undefined) col("passcode", b.passcode === true ? newPasscode() : b.passcode);
    const m = await ctx.db.tenant(tid, async (c) => {
      if (sets.length) {
        vals.push(id);
        await c.query(`UPDATE meetings SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
      }
      const cur = (await loadMeeting(c, id))!;
      if (b.invitees) await setInvitees(c, tid, id, cur.organizer_id, b.invitees);
      if (cur.kind === "scheduled" && !cur.starts_at) throw badRequest("Pick a start time", [{ field: "starts_at", message: "Pick a start time" }]);
      return cur;
    });
    await publish(tid, "meeting.updated", { meeting_id: id, by_user_id: principal.id });
    await notifyRoom(id, { type: "settings" });
    return ctx.db.tenant(tid, async (c) => view(ctx, m, req, { my_role: await roleOf(c, m, principal.id), passcode: m.passcode, invitees: await invitees(c, id) }));
  });

  // Cancel (organizer): everyone in it is disconnected, and it leaves everyone's list.
  api.delete<P>("/tenants/:tid/meetings/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { m, role } = await hostOf(req, tid, id);
    if (role !== "host") throw forbidden("Only the organizer can cancel the meeting");
    await ctx.db.tenant(tid, (c) => c.query("UPDATE meetings SET status = 'cancelled', ended_at = COALESCE(ended_at, now()), updated_at = now() WHERE id = $1", [m.id]));
    if (lk) await lk.deleteRoom(roomName(m.id)).catch(() => {});
    await publish(tid, "meeting.cancelled", { meeting_id: m.id });
    return reply.status(204).send();
  });

  api.post<P>("/tenants/:tid/meetings/:id/respond", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const b = parse(Respond, req.body);
    if (!isUuid(id)) throw notFound("Meeting");
    const r = await ctx.db.tenant(tid, (c) =>
      c.query("UPDATE meeting_invitees SET response = $3 WHERE meeting_id = $1 AND user_id = $2 RETURNING id", [id, principal.id, b.response]));
    if (!r.rowCount) throw notFound("Invitation");
    await publish(tid, "meeting.responded", { meeting_id: id, user_id: principal.id, response: b.response });
    // A declined ring: tell the people in the meeting.
    if (b.response === "declined") await notifyRoom(id, { type: "declined", name: principal.display_name });
    return { response: b.response };
  });

  api.get<P>("/tenants/:tid/meetings/:id/invite.ics", async (req, reply) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, MEMBERS);
    if (!isUuid(id)) throw notFound("Meeting");
    const { m, inv } = await ctx.db.tenant(tid, async (c) => {
      const m = await loadMeeting(c, id);
      if (!m) throw notFound("Meeting");
      return { m, inv: await invitees(c, id) };
    });
    const ics = meetingIcs({
      uid: `${m.id}@zenconnect`, title: m.title, description: m.description, url: `${linkOrigin(ctx, req)}/m/${m.code}`,
      code: prettyCode(m.code), passcode: m.passcode, start: m.starts_at ?? m.created_at, minutes: m.duration_minutes,
      recurrence: m.recurrence, until: m.recurrence_until, organizer: m.organizer_name ?? "ZenConnect",
      attendees: inv.map((i) => ({ name: i.name as string, email: i.email as string | null })), cancelled: m.status === "cancelled",
      sequence: Math.floor(m.updated_at.getTime() / 1000) - Math.floor(m.created_at.getTime() / 1000),
    });
    return reply
      .type("text/calendar; charset=utf-8")
      .header("content-disposition", `attachment; filename="meeting-${m.code}.ics"`)
      .send(ics);
  });

  // Join as a signed-in colleague.
  api.post<P>("/tenants/:tid/meetings/:id/join", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    if (!isUuid(id)) throw notFound("Meeting");
    need();
    const res = await ctx.db.tenant(tid, async (c) => {
      const m = await loadMeeting(c, id);
      if (!m || m.status === "cancelled") throw notFound("Meeting");
      const role = await roleOf(c, m, principal.id);
      const host = HOSTS.includes(role);
      if (m.locked && !host) throw new Problem(423, "meeting_locked", "The meeting is locked", "The organizer locked this meeting. Ask them to unlock it.");
      const identity = `u:${principal.id}:${randomBytes(3).toString("hex")}`;
      if (m.lobby === "everyone" && !host) {
        return { kind: "lobby" as const, m, ticket: await enterLobby(c, m, principal.display_name, principal.id) };
      }
      return { kind: "in" as const, r: await admit(c, req, m, { identity, name: principal.display_name, role, user_id: principal.id, ext: await myExtension(c, principal) }) };
    });
    if (res.kind === "lobby") {
      await notifyRoom(id, { type: "lobby" });
      await publish(tid, "meeting.lobby.changed", { meeting_id: id });
      return { status: "waiting", ticket: res.ticket.ticket, lobby_id: res.ticket.id, meeting: view(ctx, res.m, req) };
    }
    return res.r;
  });

  // Ring colleagues into a running meeting ("Add people").
  api.post<P>("/tenants/:tid/meetings/:id/ring", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    const b = parse(Ring, req.body);
    if (!isUuid(id)) throw notFound("Meeting");
    await ctx.db.tenant(tid, async (c) => {
      const m = await loadMeeting(c, id);
      if (!m || m.status === "cancelled") throw notFound("Meeting");
      const role = await roleOf(c, m, principal.id);
      // Anyone in the company may invite colleagues, unless the meeting is locked.
      if (m.locked && !HOSTS.includes(role)) throw new Problem(423, "meeting_locked", "The meeting is locked", "Only hosts can add people to a locked meeting.");
      await setInvitees(c, tid, id, m.organizer_id, [
        ...(await invitees(c, id)).map((i) => (i.user_id ? { user_id: i.user_id as string, role: i.role as "cohost" | "attendee" } : { email: i.email as string, role: i.role as "cohost" | "attendee" })),
        ...b.user_ids.filter((u) => u !== m.organizer_id).map((u) => ({ user_id: u })),
      ]);
    });
    await publish(tid, "meeting.ring", { meeting_id: id, user_ids: b.user_ids.filter((u) => u !== principal.id), from_user_id: principal.id });
    return { rung: b.user_ids.length };
  });

  // ---- lobby (hosts) -----------------------------------------------------------------------------------

  api.get<P>("/tenants/:tid/meetings/:id/lobby", async (req) => {
    const { tid, id } = req.params;
    await hostOf(req, tid, id);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(
        `SELECT id, name, user_id IS NULL AS guest, created_at FROM meeting_lobby
          WHERE meeting_id = $1 AND status = 'waiting' AND seen_at > now() - interval '60 seconds' ORDER BY created_at`,
        [id],
      ));
    return { items: r.rows };
  });

  const decide = async (req: FastifyRequest, tid: string, id: string, lid: string | null, status: "admitted" | "denied") => {
    const { principal } = await hostOf(req, tid, id);
    if (lid !== null && !isUuid(lid)) throw notFound("Lobby entry");
    const r = await ctx.db.tenant(tid, (c) =>
      c.query<{ id: string }>(
        `UPDATE meeting_lobby SET status = $3, decided_at = now(), decided_by = $4
          WHERE meeting_id = $1 AND status = 'waiting' AND ($2::uuid IS NULL OR id = $2) RETURNING id`,
        [id, lid, status, principal.id],
      ));
    if (lid && !r.rowCount) throw notFound("Lobby entry");
    for (const row of r.rows) await publish(tid, "meeting.lobby.decided", { meeting_id: id, lobby_id: row.id, status });
    await notifyRoom(id, { type: "lobby" });
    return { [status]: r.rowCount };
  };
  api.post<P>("/tenants/:tid/meetings/:id/lobby/:lid/admit", (req) => decide(req, req.params.tid, req.params.id, req.params.lid, "admitted"));
  api.post<P>("/tenants/:tid/meetings/:id/lobby/:lid/deny", (req) => decide(req, req.params.tid, req.params.id, req.params.lid, "denied"));
  api.post<P>("/tenants/:tid/meetings/:id/lobby/admit-all", (req) => decide(req, req.params.tid, req.params.id, null, "admitted"));

  // ---- host controls ----------------------------------------------------------------------------------

  const participant = async (m: MeetingRow, identity: string) => {
    const list = await need().listParticipants(roomName(m.id));
    const p = list.find((x) => x.identity === identity);
    if (!p) throw notFound("Participant");
    return p;
  };
  const SOURCE: Record<string, (number | string)[]> = {
    audio: [2, "MICROPHONE"], video: [1, "CAMERA"], screen: [3, "SCREEN_SHARE", 4, "SCREEN_SHARE_AUDIO"],
  };
  const muteTracks = async (m: MeetingRow, p: { identity: string; tracks?: Array<{ sid: string; source?: string | number; muted?: boolean }> }, kind: string) => {
    const wanted = kind === "all" ? [...SOURCE.audio!, ...SOURCE.video!, ...SOURCE.screen!] : SOURCE[kind]!;
    let n = 0;
    for (const t of p.tracks ?? []) {
      if (t.source !== undefined && wanted.includes(t.source) && !t.muted) {
        await need().mutePublishedTrack(roomName(m.id), p.identity, t.sid, true);
        n++;
      }
    }
    return n;
  };

  api.post<P>("/tenants/:tid/meetings/:id/participants/:identity/mute", async (req) => {
    const { tid, id, identity } = req.params;
    const { m } = await hostOf(req, tid, id);
    const b = parse(Mute, req.body);
    const p = await participant(m, identity);
    const muted = await muteTracks(m, p, b.kind);
    await notifyRoom(id, { type: "muted_by_host", kind: b.kind }, [identity]);
    return { muted };
  });

  api.post<P>("/tenants/:tid/meetings/:id/participants/:identity/ask-unmute", async (req) => {
    const { tid, id, identity } = req.params;
    const { principal } = await hostOf(req, tid, id);
    await notifyRoom(id, { type: "ask_unmute", by: principal.display_name }, [identity]);
    return { asked: true };
  });

  api.post<P>("/tenants/:tid/meetings/:id/participants/:identity/lower-hand", async (req) => {
    const { tid, id, identity } = req.params;
    const { m } = await hostOf(req, tid, id);
    const p = await participant(m, identity);
    await need().updateParticipant(roomName(m.id), identity, { attributes: { ...(p.attributes ?? {}), hand: "" } });
    return { lowered: true };
  });

  api.post<P>("/tenants/:tid/meetings/:id/participants/:identity/remove", async (req) => {
    const { tid, id, identity } = req.params;
    const { m } = await hostOf(req, tid, id);
    await participant(m, identity);
    await notifyRoom(id, { type: "removed" }, [identity]);
    await need().removeParticipant(roomName(m.id), identity);
    // A removed guest cannot come straight back with the same lobby ticket.
    if (identity.startsWith("g:") && isUuid(identity.slice(2))) {
      await ctx.db.tenant(tid, (c) => c.query("UPDATE meeting_lobby SET status = 'denied', decided_at = now() WHERE id = $1", [identity.slice(2)]));
    }
    return { removed: true };
  });

  api.post<P>("/tenants/:tid/meetings/:id/participants/:identity/role", async (req) => {
    const { tid, id, identity } = req.params;
    const { m } = await hostOf(req, tid, id);
    const b = parse(RoleBody, req.body);
    const p = await participant(m, identity);
    const meta = JSON.parse(p.metadata || "{}") as { user_id?: string | null; role?: string };
    if (!meta.user_id) throw badRequest("Guests can't be co-hosts. Ask them to sign in, or keep them as a guest.");
    if (meta.user_id === m.organizer_id) throw badRequest("The organizer is always a host");
    await ctx.db.tenant(tid, (c) =>
      c.query(
        `INSERT INTO meeting_invitees (tenant_id, meeting_id, user_id, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, meeting_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET role = EXCLUDED.role`,
        [tid, id, meta.user_id, b.role],
      ));
    // Update everyone this person has in the room (they may have joined from two devices).
    for (const x of await need().listParticipants(roomName(m.id))) {
      const xm = JSON.parse(x.metadata || "{}") as { user_id?: string };
      if (xm.user_id !== meta.user_id) continue;
      await need().updateParticipant(roomName(m.id), x.identity, {
        metadata: JSON.stringify({ ...xm, role: b.role }),
        permission: { can_publish: true, can_subscribe: true, can_publish_data: true, can_update_metadata: true,
          can_publish_sources: b.role === "cohost" || m.attendees_can_share ? [1, 2, 3, 4] : [1, 2] },
      });
    }
    await notifyRoom(id, { type: "roles" });
    return { role: b.role };
  });

  api.post<P>("/tenants/:tid/meetings/:id/mute-all", async (req) => {
    const { tid, id } = req.params;
    const { m, principal } = await hostOf(req, tid, id);
    const hosts = new Set<string>();
    let muted = 0;
    const list = await need().listParticipants(roomName(m.id));
    for (const p of list) {
      const meta = JSON.parse(p.metadata || "{}") as { role?: string; user_id?: string };
      if (meta.user_id === principal.id || meta.role === "host" || meta.role === "cohost") {
        hosts.add(p.identity);
        continue;
      }
      muted += await muteTracks(m, p, "audio");
    }
    await notifyRoom(id, { type: "muted_by_host", kind: "audio" }, list.map((p) => p.identity).filter((i) => !hosts.has(i)));
    return { muted };
  });

  api.post<P>("/tenants/:tid/meetings/:id/lock", async (req) => {
    const { tid, id } = req.params;
    await hostOf(req, tid, id);
    const b = parse(Lock, req.body);
    await ctx.db.tenant(tid, (c) => c.query("UPDATE meetings SET locked = $2, updated_at = now() WHERE id = $1", [id, b.locked]));
    await notifyRoom(id, { type: "settings" });
    return { locked: b.locked };
  });

  // End for everyone.
  api.post<P>("/tenants/:tid/meetings/:id/end", async (req) => {
    const { tid, id } = req.params;
    const { m } = await hostOf(req, tid, id);
    await notifyRoom(id, { type: "ended" });
    if (lk) await lk.deleteRoom(roomName(m.id)).catch(() => {});
    await closeMeeting(tid, m.id);
    return { ended: true };
  });

  /** After the last person leaves (or the host ends it): attendance closes and the meeting's status moves on. */
  async function closeMeeting(tid: string, meetingId: string) {
    await ctx.db.tenant(tid, async (c) => {
      await c.query("UPDATE meeting_attendance SET left_at = now() WHERE meeting_id = $1 AND left_at IS NULL", [meetingId]);
      await c.query("UPDATE meeting_lobby SET status = 'left' WHERE meeting_id = $1 AND status = 'waiting'", [meetingId]);
      // One-off meetings end; repeating ones (and scheduled ones still ahead) go back to scheduled.
      await c.query(
        `UPDATE meetings SET ended_at = now(), updated_at = now(),
                status = CASE WHEN status = 'cancelled' THEN 'cancelled'
                              WHEN recurrence IS NOT NULL THEN 'scheduled'
                              WHEN kind = 'scheduled' AND starts_at > now() THEN 'scheduled'
                              ELSE 'ended' END
          WHERE id = $1`,
        [meetingId],
      );
    });
    await publish(tid, "meeting.ended", { meeting_id: meetingId });
  }

  // ---- ringing: a stream per signed-in person ---------------------------------------------------------

  api.get<P>("/tenants/:tid/me/meetings/stream", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, MEMBERS);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: ready\ndata: {}\n\n`);
    const off = ctx.bus.subscribe(`zc.${tid}.meeting.>`, (_subject, env) => {
      const d = env.data as { meeting_id?: string; user_ids?: string[]; from_user_id?: string };
      if (env.type !== "zc.meeting.ring" || !d.meeting_id || !d.user_ids?.includes(principal.id)) {
        if (env.type === "zc.meeting.ended" || env.type === "zc.meeting.cancelled") res.write(`event: ended\ndata: ${JSON.stringify({ meeting_id: d.meeting_id })}\n\n`);
        return;
      }
      void ctx.db.tenant(tid, async (c) => {
        const m = await loadMeeting(c, d.meeting_id!);
        if (!m || m.status === "cancelled") return;
        const from = d.from_user_id
          ? (await c.query<{ display_name: string }>("SELECT display_name FROM web_users WHERE id = $1", [d.from_user_id])).rows[0]?.display_name
          : null;
        res.write(`event: ring\ndata: ${JSON.stringify({ meeting_id: m.id, code: m.code, title: m.title, kind: m.kind, from_name: from ?? m.organizer_name, from_user_id: d.from_user_id ?? null })}\n\n`);
      }).catch((e) => req.log.warn(e, "meeting ring lookup failed"));
    });
    const ping = setInterval(() => res.write(`: ping\n\n`), 20_000);
    req.raw.on("close", () => {
      off();
      clearInterval(ping);
    });
  });

  // ---- guests (no session) ---------------------------------------------------------------------------

  async function enterLobby(c: Tx, m: MeetingRow, name: string, userId: string | null) {
    const ticket = randomBytes(24).toString("base64url");
    const r = await c.query<{ id: string }>(
      "INSERT INTO meeting_lobby (tenant_id, meeting_id, ticket_hash, name, user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [m.tenant_id, m.id, sha256(ticket), name, userId],
    );
    return { id: r.rows[0]!.id, ticket };
  }

  async function resolveCode(code: string) {
    const n = normCode(code);
    if (n.length !== 10) throw notFound("Meeting");
    const r = await ctx.db.platform((c) => c.query<{ tenant_id: string; meeting_id: string }>("SELECT * FROM meeting_resolve_code($1)", [n]));
    if (!r.rows[0]) throw notFound("Meeting");
    const { tenant_id, meeting_id } = r.rows[0];
    const m = await ctx.db.tenant(tenant_id, (c) => loadMeeting(c, meeting_id));
    if (!m || m.status === "cancelled") throw notFound("Meeting");
    return m;
  }

  const guestLimit = { config: { rateLimit: { max: 20, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } } };

  // What the join page shows before anyone signs in. Also tells a signed-in colleague where to go.
  api.get<P>("/public/meet/:code", guestLimit, async (req) => {
    const m = await resolveCode(req.params.code);
    const company = await ctx.db.tenant(m.tenant_id, (c) => c.query<{ name: string; slug: string }>("SELECT name, slug FROM tenants WHERE id = $1", [m.tenant_id]));
    const p = req.principal;
    const member = !!p && (p.tenant_id === m.tenant_id);
    return {
      code: m.code,
      code_display: prettyCode(m.code),
      title: m.title,
      organizer_name: m.organizer_name,
      company: company.rows[0]?.name ?? null,
      starts_at: nextOccurrence(m)?.toISOString() ?? m.starts_at?.toISOString() ?? null,
      duration_minutes: m.duration_minutes,
      status: m.status,
      needs_passcode: !!m.passcode,
      allow_guests: m.allow_guests,
      locked: m.locked,
      lobby: m.lobby,
      installed: !!lk,
      // Signed-in colleagues join as themselves (POST /tenants/{tid}/meetings/{id}/join).
      member: member ? { tenant_id: m.tenant_id, tenant_slug: company.rows[0]?.slug ?? null, meeting_id: m.id } : null,
    };
  });

  api.post<P>("/public/meet/:code/join", guestLimit, async (req) => {
    const m = await resolveCode(req.params.code);
    need();
    const b = parse(GuestJoin, req.body);
    if (!m.allow_guests) throw forbidden("This meeting is for people in the company only. Sign in to join.");
    if (m.locked) throw new Problem(423, "meeting_locked", "The meeting is locked", "The organizer locked this meeting.");
    if (m.passcode && b.passcode !== m.passcode) throw badRequest("Wrong passcode", [{ field: "passcode", message: "Wrong passcode" }]);
    const name = b.name.replace(/[\u0000-\u001f]/g, "");
    const res = await ctx.db.tenant(m.tenant_id, async (c) => {
      const t = await enterLobby(c, m, name, null);
      if (m.lobby === "nobody") {
        await c.query("UPDATE meeting_lobby SET status = 'admitted', decided_at = now() WHERE id = $1", [t.id]);
        return { in: await admit(c, req, m, { identity: `g:${t.id}`, name: `${name}`, role: "guest", user_id: null }), t };
      }
      return { in: null, t };
    });
    if (res.in) return { ...res.in, ticket: res.t.ticket };
    await notifyRoom(m.id, { type: "lobby" });
    await publish(m.tenant_id, "meeting.lobby.changed", { meeting_id: m.id });
    return { status: "waiting", ticket: res.t.ticket, lobby_id: res.t.id };
  });

  /**
   * Waiting in the lobby: long-poll (up to 25 s) until a host decides. Admitted -> the join token.
   * Works for guests (public route, ticket only) and colleagues waiting because the lobby rule is "everyone".
   */
  const lobbyWait = async (req: FastifyRequest<Q & P>, reply: FastifyReply, m: MeetingRow) => {
    const ticket = req.query.ticket ?? "";
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(ticket)) throw notFound("Lobby ticket");
    const hash = sha256(ticket);
    const wait = Math.min(Math.max(Number(req.query.wait ?? 25) || 0, 0), 25) * 1000;
    const read = () => ctx.db.tenant(m.tenant_id, async (c) => {
      const r = await c.query<{ id: string; status: string; name: string; user_id: string | null }>(
        "UPDATE meeting_lobby SET seen_at = now() WHERE meeting_id = $1 AND ticket_hash = $2 RETURNING id, status, name, user_id::text",
        [m.id, hash],
      );
      return r.rows[0] ?? null;
    });
    let row = await read();
    if (!row) throw notFound("Lobby ticket");
    if (row.status === "waiting" && wait > 0) {
      const lobbyId = row.id;
      await new Promise<void>((resolve) => {
        const done = () => {
          off();
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        };
        const off = ctx.bus.subscribe(`zc.${m.tenant_id}.meeting.lobby.decided`, (_s, env) => {
          if ((env.data as { lobby_id?: string }).lobby_id === lobbyId) done();
        });
        // Safety net when events are lost (another console instance without NATS).
        const poll = setInterval(async () => {
          const r = await read().catch(() => null);
          if (r && r.status !== "waiting") done();
        }, 3000);
        const timer = setTimeout(done, wait);
        req.raw.on("close", done);
      });
      row = await read();
      if (!row) throw notFound("Lobby ticket");
    }
    if (row.status === "admitted") {
      const fresh = (await ctx.db.tenant(m.tenant_id, (c) => loadMeeting(c, m.id)))!;
      const role: MeetingRole = row.user_id ? "attendee" : "guest";
      return ctx.db.tenant(m.tenant_id, async (c) =>
        admit(c, req, fresh, { identity: row!.user_id ? `u:${row!.user_id}:${randomBytes(3).toString("hex")}` : `g:${row!.id}`, name: row!.name, role, user_id: row!.user_id }));
    }
    if (row.status === "denied") return reply.status(200).send({ status: "denied" });
    if (row.status === "left") return { status: "ended" };
    return { status: "waiting" };
  };

  api.get<P & Q>("/public/meet/:code/lobby", async (req, reply) => lobbyWait(req, reply, await resolveCode(req.params.code)));

  api.delete<P & Q>("/public/meet/:code/lobby", async (req, reply) => {
    const m = await resolveCode(req.params.code);
    const ticket = req.query.ticket ?? "";
    await ctx.db.tenant(m.tenant_id, (c) => c.query("UPDATE meeting_lobby SET status = 'left' WHERE meeting_id = $1 AND ticket_hash = $2 AND status = 'waiting'", [m.id, sha256(ticket)]));
    await notifyRoom(m.id, { type: "lobby" });
    return reply.status(204).send();
  });

  // ---- LiveKit webhooks: attendance and the end of a meeting ------------------------------------------

  await api.register(async (hook) => {
    hook.addContentTypeParser(["application/webhook+json", "application/json"], { parseAs: "string", bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
    hook.post("/meetings/livekit/webhook", async (req, reply) => {
      if (!lk) return reply.status(404).send();
      const ev = await lk.verifyWebhook(String(req.body ?? ""), req.headers.authorization);
      if (!ev) return reply.status(401).send();
      const room: string = ev.room?.name ?? "";
      const mid = room.startsWith("m-") ? room.slice(2) : "";
      if (!isUuid(mid)) return reply.status(200).send();
      const t = await ctx.db.platform((c) => c.query<{ t: string | null }>("SELECT meeting_resolve_id($1) AS t", [mid]));
      const tid = t.rows[0]?.t;
      if (!tid) return reply.status(200).send();
      const identity: string = ev.participant?.identity ?? "";
      if (ev.event === "participant_left" && identity) {
        await ctx.db.tenant(tid, (c) =>
          c.query("UPDATE meeting_attendance SET left_at = now() WHERE meeting_id = $1 AND identity = $2 AND left_at IS NULL", [mid, identity]));
        await publish(tid, "meeting.participant_left", { meeting_id: mid, identity });
      } else if (ev.event === "participant_joined" && identity) {
        await publish(tid, "meeting.participant_joined", { meeting_id: mid, identity });
      } else if (ev.event === "room_finished") {
        await closeMeeting(tid, mid);
      }
      return reply.status(200).send();
    });
  });
}
