import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { Problem, forbidden, notFound } from "../lib/problem.js";
import { isMyCall } from "./call-history.js";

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

  async function serve(req: FastifyRequest<P>, reply: FastifyReply, by: { id: string } | { uuid: string }) {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "agent"]);

    const row = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query<{ id: string; recording_path: string | null; caller_id_number: string | null; destination_number: string | null; sip_domain: string }>(
        "id" in by
          ? `SELECT c.id::text, c.recording_path, c.caller_id_number, c.destination_number, t.sip_domain
               FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.id = $1`
          : `SELECT c.id::text, c.recording_path, c.caller_id_number, c.destination_number, t.sip_domain
               FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.call_uuid = $1
              ORDER BY (c.recording_path IS NOT NULL) DESC, c.id DESC LIMIT 1`,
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
      return { ...cdr, ext, mine };
    });
    if (!row) throw notFound("Call");
    const privileged = roles.includes("tenant_admin") || roles.includes("supervisor");
    if (!privileged && !row.mine) {
      throw forbidden("You can only play recordings of your own calls");
    }
    if (!row.recording_path) throw new Problem(404, "not_recorded", "Not recorded", "This call was not recorded.");

    const dir = ctx.cfg.recordingsDir;
    if (!dir) throw new Problem(503, "recordings_unavailable", "Recordings unavailable", "This console cannot reach the recordings storage yet.");
    const rel = relativeRecording(row.recording_path, ctx.cfg.fsRecordingsDir);
    if (!rel || rel.split("/")[0] !== row.sip_domain) throw new Problem(404, "recording_missing", "Recording not found", "The recording for this call is not stored where expected.");

    let file: string;
    let size: number;
    try {
      const root = await realpath(dir);
      file = await realpath(`${root}/${rel}`);
      if (!file.startsWith(`${root}${sep}${row.sip_domain}${sep}`)) throw new Error("outside");
      const st = await stat(file);
      if (!st.isFile()) throw new Error("not a file");
      size = st.size;
    } catch {
      throw new Problem(404, "recording_missing", "Recording not found", "The recording file is not on this system. It may still be writing, or it was removed.");
    }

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
      return reply.send(createReadStream(file, { start: range.start, end: range.end }));
    }
    reply.header("Content-Length", String(size));
    return reply.send(createReadStream(file));
  }
}
