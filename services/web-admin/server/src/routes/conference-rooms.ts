import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { hashPin, pinMatches, weakPin } from "../lib/pin-hash.js";
import type { Tx } from "../lib/db.js";
import { badRequest, conflict, notFound, type FieldError } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

// Conference rooms behind the conference access number (migration 056, 3CX: 7000). A caller dials the
// access number, keys the room and #, then the PIN and #. The organizer PIN is required for every room
// and is the only way to start it; participants use the participant PIN (or # alone when the room has
// none) and wait for the organizer. Rooms never dial out. PINs are stored as scrypt hashes and never
// returned. pbx-control reads the rooms at join time, so no event is needed.
// Contract: services/pbx-provisioner/docs/feature-codes.md.

type P = { Params: { tid: string; id: string } };
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;

const Room = z.string().trim().regex(/^[0-9]{3,8}$/, "3 to 8 digits");
const OrganizerPin = z.string().trim().regex(/^[0-9]{6,10}$/, "6 to 10 digits");
const ParticipantPin = z.string().trim().regex(/^[0-9]{4,10}$/, "4 to 10 digits");

const Create = z.object({
  room: Room,
  name: z.string().trim().min(1).max(80),
  organizer_pin: OrganizerPin,
  participant_pin: ParticipantPin.nullable().default(null),
  max_members: z.number().int().min(2).max(100).default(25),
  end_with_organizer: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
const Update = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  organizer_pin: OrganizerPin.optional(),
  // null removes the participant PIN (participants press # alone)
  participant_pin: ParticipantPin.nullable().optional(),
  max_members: z.number().int().min(2).max(100).optional(),
  end_with_organizer: z.boolean().optional(),
  enabled: z.boolean().optional(),
  version: z.number().int().min(1).optional(),
});

interface Row {
  id: string; room: string; name: string; participant_pin_hash: string | null; organizer_pin_hash: string;
  max_members: number; end_with_organizer: boolean; enabled: boolean; version: number; updated_at: string;
}
const COLS = "id, room, name, organizer_pin_hash, participant_pin_hash, max_members, end_with_organizer, enabled, version, updated_at";

const view = (r: Row) => ({
  id: r.id, room: r.room, name: r.name, has_participant_pin: r.participant_pin_hash !== null,
  max_members: r.max_members, end_with_organizer: r.end_with_organizer, enabled: r.enabled,
  dial_out: false, version: r.version, updated_at: r.updated_at,
});

function pinErrors(room: string, organizer?: string, participant?: string | null): FieldError[] {
  const out: FieldError[] = [];
  const o = organizer ? weakPin(organizer, room) : null;
  if (o) out.push({ field: "organizer_pin", message: o });
  const p = participant ? weakPin(participant, room) : null;
  if (p) out.push({ field: "participant_pin", message: p });
  if (organizer && participant && organizer === participant) {
    out.push({ field: "participant_pin", message: "Must differ from the organizer PIN" });
  }
  return out;
}

async function accessCode(c: Tx, tid: string): Promise<string | null> {
  const r = await c.query<{ code: string | null }>(
    "SELECT code FROM pbx_feature_codes_v WHERE tenant_id = $1 AND key = 'conference_access'", [tid]);
  return r.rows[0]?.code ?? null;
}

export async function conferenceRoomRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/conference-rooms";

  api.get<P>(base, async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query<Row>(`SELECT ${COLS} FROM pbx_conference_rooms WHERE tenant_id = $1 ORDER BY room`, [tid]);
      return { access_code: await accessCode(c, tid), items: r.rows.map(view) };
    });
  });

  api.post<P>(base, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    const b = parse(Create, req.body);
    const errs = pinErrors(b.room, b.organizer_pin, b.participant_pin);
    if (errs.length) throw badRequest("Choose harder PINs", errs);
    const org = await hashPin(b.organizer_pin);
    const part = b.participant_pin ? await hashPin(b.participant_pin) : null;
    const out = await ctx.db.tenant(tid, async (c) => {
      let r;
      try {
        r = await c.query<Row>(
          `INSERT INTO pbx_conference_rooms (tenant_id, room, name, organizer_pin_hash, participant_pin_hash, max_members,
             end_with_organizer, enabled, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING ${COLS}`,
          [tid, b.room, b.name, org, part, b.max_members, b.end_with_organizer, b.enabled, principal.id]);
      } catch (e) {
        if ((e as { code?: string }).code === "23505") throw conflict("room_in_use", `Room ${b.room} already exists`);
        throw e;
      }
      await audit(c, tid, principal.id, "conference_room.created", `conference_room/${r.rows[0]!.id}`,
        { room: b.room, name: b.name, participant_pin: part !== null, max_members: b.max_members });
      return view(r.rows[0]!);
    });
    reply.status(201);
    return out;
  });

  api.patch<P>(`${base}/:id`, async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound("Conference room");
    const b = parse(Update, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query<Row>(`SELECT ${COLS} FROM pbx_conference_rooms WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tid, id])).rows[0];
      if (!cur) throw notFound("Conference room");
      if (b.version !== undefined && b.version !== cur.version) {
        throw conflict("version_conflict", "Someone else changed this room; reload and try again");
      }
      const errs = pinErrors(cur.room, b.organizer_pin, b.participant_pin);
      // a new PIN must also differ from the one that stays
      if (b.organizer_pin && b.participant_pin === undefined && await pinMatches(cur.participant_pin_hash, b.organizer_pin)) {
        errs.push({ field: "organizer_pin", message: "Must differ from the participant PIN" });
      }
      if (b.participant_pin && !b.organizer_pin && await pinMatches(cur.organizer_pin_hash, b.participant_pin)) {
        errs.push({ field: "participant_pin", message: "Must differ from the organizer PIN" });
      }
      if (errs.length) throw badRequest("Choose harder PINs", errs);
      const org = b.organizer_pin ? await hashPin(b.organizer_pin) : cur.organizer_pin_hash;
      const part = b.participant_pin === undefined ? cur.participant_pin_hash : b.participant_pin === null ? null : await hashPin(b.participant_pin);
      const r = await c.query<Row>(
        `UPDATE pbx_conference_rooms SET name = $3, organizer_pin_hash = $4, participant_pin_hash = $5, max_members = $6,
           end_with_organizer = $7, enabled = $8, version = version + 1, updated_by = $9, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 RETURNING ${COLS}`,
        [tid, id, b.name ?? cur.name, org, part, b.max_members ?? cur.max_members, b.end_with_organizer ?? cur.end_with_organizer,
          b.enabled ?? cur.enabled, principal.id]);
      await audit(c, tid, principal.id, "conference_room.updated", `conference_room/${id}`, {
        room: cur.room, fields: Object.keys(b).filter((k) => k !== "version" && !k.endsWith("_pin")),
        organizer_pin_changed: !!b.organizer_pin, participant_pin_changed: b.participant_pin !== undefined,
      });
      return view(r.rows[0]!);
    });
  });

  api.delete<P>(`${base}/:id`, async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound("Conference room");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<{ room: string }>("DELETE FROM pbx_conference_rooms WHERE tenant_id = $1 AND id = $2 RETURNING room", [tid, id]);
      if (!r.rowCount) throw notFound("Conference room");
      await audit(c, tid, principal.id, "conference_room.deleted", `conference_room/${id}`, { room: r.rows[0]!.room });
    });
    reply.status(204);
  });
}
