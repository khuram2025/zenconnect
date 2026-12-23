import { recordedSql } from "../lib/recording-status.js";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { isPlatformAdmin, requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { Problem, forbidden, notFound } from "../lib/problem.js";
import { isMyCall } from "./call-history.js";
import { supervisorScope } from "../auth/scope.js";
import { wavPeaks } from "../lib/wav-peaks.js";
import { RecordingDamaged, RecordingFile, RecordingLocked } from "../lib/at-rest.js";

/**
 * Call recording playback (ADR 0004 §7). FreeSWITCH writes recordings to the zc_recordings
 * volume, which web-admin mounts read-only; the files have no tenant protection of their
 * own, so access is decided here:
 *  - the CDR is read under the tenant's RLS (another tenant's call is 404);
 *  - supervisors and tenant admins hear any call, others only their own calls (isMyCall: placed,
 *    dialled, rang or answered by their extension, or on a DID that routes to it);
 *  - the file must sit under <recordings>/<tenant sip domain>/, after resolving symlinks.
 * Every playback start is written to the audit log.
 */
type P = { Params: { tid: string; id: string }; Querystring: { download?: string } };

const SEG = /^[A-Za-z0-9._-]+$/;

/** Path of the recording relative to the volume, or null when it is not one of ours. */
export function relativeRecording(path: string, fsDir: string): string | null {
  let rel: string;
  if (path.startsWith(`${fsDir}/`)) rel = path.slice(fsDir.length + 1);
  else if (!path.startsWith("/")) rel = path;
  else return null;
  const parts = rel.split("/");
  if (parts.length < 2 || parts.some((p) => !SEG.test(p) || p === "." || p === "..")) return null;
  return rel;
}

/** One "bytes=a-b" range (the only form browsers send for media), or null for the whole file. */
export function parseRange(h: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

/**
 * The recording file of a call, checked to sit under <recordings>/<company sip domain>/ after resolving
 * symlinks (the files have no access rules of their own). Throws the problem to show when it cannot be used.
 * Callers decide who may hear it first, and close the file. Encrypted recordings read as the plain audio.
 */
export async function openRecording(ctx: Ctx, recordingPath: string, sipDomain: string): Promise<{ path: string; file: RecordingFile }> {
  const dir = ctx.cfg.recordingsDir;
  if (!dir) throw new Problem(503, "recordings_unavailable", "Recordings unavailable", "This console cannot reach the recordings storage yet.");
  const rel = relativeRecording(recordingPath, ctx.cfg.fsRecordingsDir);
  if (!rel || rel.split("/")[0] !== sipDomain) throw new Problem(404, "recording_missing", "Recording not found", "The recording for this call is not stored where expected.");
  try {
    const root = await realpath(dir);
    const file = await realpath(`${root}/${rel}`);
    if (!file.startsWith(`${root}${sep}${sipDomain}${sep}`)) throw new Error("outside");
    const st = await stat(file);
    if (!st.isFile()) throw new Error("not a file");
    return { path: file, file: await RecordingFile.open(file, rel, ctx.cfg.recordingKeys) };
  } catch (e) {
    if (e instanceof RecordingLocked) {
      throw new Problem(503, "recording_locked", "Recording locked", "This recording is encrypted and the console does not have its key. Ask the person who runs the system.");
    }
    if (e instanceof RecordingDamaged) {
      throw new Problem(422, "recording_damaged", "Recording damaged", "The stored file was changed or cut short, so it cannot be played.");
    }
    throw new Problem(404, "recording_missing", "Recording not found", "The recording file is not on this system. It may still be writing, or it was removed.");
  }
}

export async function recordingRoutes(api: FastifyInstance, ctx: Ctx) {
  // Browsers ask for the start of a file more than once; log one playback per user and call a minute.
  const recent = new Map<string, number>();

  api.get<P>("/tenants/:tid/cdrs/:id/recording", async (req, reply) => {
    if (!/^\d{1,18}$/.test(req.params.id)) throw notFound("Call");
    return serve(req, reply, { id: req.params.id });
  });

  // The same, by call id (pbx-control's call_id = the CDR's call_uuid), for screens that
  // start from a transcript or an evaluation rather than a CDR row.
  api.get<P>("/tenants/:tid/calls/:id/recording", async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw notFound("Call");
    return serve(req, reply, { uuid: req.params.id.toLowerCase() });
  });

  /** Who may hear the call (see the comment at the top), and its file. Throws the problem to show. */
  // Waveform of a recording for the player: loudness per slice of time, per channel. Same access rules as
  // playback; it holds no words, so it is not written to the audit log as a playback.
  api.get<{ Params: { tid: string; id: string }; Querystring: { n?: string } }>("/tenants/:tid/cdrs/:id/recording/peaks", async (req, reply) => {
    if (!/^\d{1,18}$/.test(req.params.id)) throw notFound("Call");
    const { path, file, row } = await authorize(req, { id: req.params.id });
    const n = Math.min(2000, Math.max(100, Number(req.query.n) || 800));
    let peaks;
    try {
      peaks = await wavPeaks(path, file, n);
    } catch {
      throw new Problem(422, "recording_unreadable", "Waveform unavailable", "This recording's file format can't be drawn as a waveform.");
    } finally {
      await file.close();
    }
    const roles = await ctx.db.tenant(req.params.tid, (c) => c.query<{ channel_roles: string[] | null }>(
      "SELECT channel_roles FROM rec_recordings WHERE call_id = $1 AND status <> 'deleted' ORDER BY started_at DESC LIMIT 1", [row.call_uuid]));
    reply.header("Cache-Control", "private, max-age=3600");
    return { ...peaks, channel_roles: roles.rows[0]?.channel_roles ?? null };
  });

  async function authorize(req: FastifyRequest<{ Params: { tid: string } }>, by: { id: string } | { uuid: string }) {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "quality", "agent"]);
    // A supervisor limited to their own queues (migration 115) hears only those queues' calls and their agents'.
    const scope = await supervisorScope(ctx.db, tid, principal);

    const row = await ctx.db.tenant(tid, async (c) => {
      // Check before looking up a call, including ranged requests and downloads.
      if (!isPlatformAdmin(principal)) {
        const access = await c.query("SELECT recording_playback_allowed FROM web_users WHERE id = $1 AND NOT disabled", [principal.id]);
        if (access.rows[0]?.recording_playback_allowed !== true) throw forbidden("Recording playback is disabled for this user");
      }
      const r = await c.query<{ id: string; call_uuid: string | null; recording_path: string | null; caller_id_number: string | null; destination_number: string | null; sip_domain: string }>(
        "id" in by
          ? `SELECT c.id::text, c.call_uuid::text, CASE WHEN ${recordedSql} THEN c.recording_path END AS recording_path, c.caller_id_number, c.destination_number, t.sip_domain
               FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.id = $1`
          : `SELECT c.id::text, c.call_uuid::text, CASE WHEN ${recordedSql} THEN c.recording_path END AS recording_path, c.caller_id_number, c.destination_number, t.sip_domain
               FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.call_uuid = $1
              ORDER BY ${recordedSql} DESC, c.id DESC LIMIT 1`,
        ["id" in by ? by.id : by.uuid],
      );
      const cdr = r.rows[0];
      if (!cdr) return null;
      let ext: string | null = null;
      if (principal.sip_subscriber_id) {
        const s = await c.query<{ username: string }>("SELECT username FROM sip_subscribers WHERE id = $1", [principal.sip_subscriber_id]);
        ext = s.rows[0]?.username ?? null;
      }
      // Same rule as the person's own call history (placed, dialled, rang, answered, or their DID).
      const mine = !!ext && (await isMyCall(c, cdr.id, ext));
      const inScope = !scope || (!!cdr.call_uuid && (await c.query(
        `SELECT EXISTS (SELECT 1 FROM rpt_calls r WHERE r.call_id = $1
                          AND (r.queue_id = ANY ($2::uuid[]) OR r.answered_by_extension = ANY ($3::text[]) OR r.extensions && $3::text[])) AS ok`,
        [cdr.call_uuid, [...scope.queueIds], [...scope.extensions]])).rows[0]?.ok === true);
      return { ...cdr, ext, mine, inScope };
    });
    if (!row) throw notFound("Call");
    const privileged = roles.includes("tenant_admin") || roles.includes("quality") || (roles.includes("supervisor") && row.inScope);
    if (!privileged && !row.mine) {
      throw forbidden("You can only play recordings of your own calls");
    }
    if (!row.recording_path) throw new Problem(404, "not_recorded", "Not recorded", "This call was not recorded.");

    const { path, file } = await openRecording(ctx, row.recording_path, row.sip_domain);
    return { row, path, file, principal };
  }

  async function serve(req: FastifyRequest<P>, reply: FastifyReply, by: { id: string } | { uuid: string }) {
    const { tid } = req.params;
    const { row, file, principal } = await authorize(req, by);
    try {
      return await send(file);
    } catch (e) {
      await file.close();
      throw e;
    }

    async function send(file: RecordingFile) {
    const size = file.size;
    const range = parseRange(req.headers.range, size);
    if (range === "invalid") {
      reply.header("Content-Range", `bytes */${size}`);
      throw new Problem(416, "range_not_satisfiable", "Range not satisfiable");
    }

    const id = row.id;
    if (!range || range.start === 0) {
      const key = `${principal.id}:${tid}:${id}`;
      const now = Date.now();
      if ((recent.get(key) ?? 0) < now - 60_000) {
        recent.set(key, now);
        if (recent.size > 5000) for (const [k, at] of recent) if (at < now - 60_000) recent.delete(k);
        await ctx.db.tenant(tid, (c) => audit(c, tid, principal.id, req.query.download === "1" ? "recording.downloaded" : "recording.played", `cdr:${id}`, {}));
      }
    }

    const download = req.query.download === "1";
    reply
      .header("Content-Type", "audio/wav")
      .header("Accept-Ranges", "bytes")
      .header("Cache-Control", "private, no-store")
      .header("Content-Disposition", `${download ? "attachment" : "inline"}; filename="call-${id}.wav"`);
    if (range) {
      reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${size}`).header("Content-Length", String(range.end - range.start + 1));
      return reply.send(file.stream(range.start, range.end));
    }
    reply.header("Content-Length", String(size));
    return reply.send(file.stream());
    }
  }
}
