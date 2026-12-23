import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, requireUser } from "../auth/principal.js";
import { supervisorScope } from "../auth/scope.js";
import { validZone } from "../lib/company-zone.js";
import {
  BOARD_VIEWS, Timed, WEEK_MS, aiLiveFromHistory, aiLiveFromVoiceAgent, aiLiveMessaging, boardContext, buildBoard, loadForecastWeeks, loadHabits,
  loadQueues, localDay, messagingDay, messagingWaiting, peopleLiveMessaging, readMessages, replayWeeks, voiceDay, voiceServiceLevel,
  type AiHome, type Board, type BoardConversation, type BoardView, type ForecastWeeks,
} from "../live/board.js";
import { voiceAgentGet } from "./ai-agents.js";

/**
 * The live wallboard's board (server/src/live/board.ts):
 *
 *   GET /api/v1/tenants/:tid/wallboard/board?view=all|voice|messaging|ai
 *
 * Today so far in the company's reporting time zone: conversations by who finished them (in total, per
 * queue, per hour, with a forecast for the coming hours), each queue's AI share and languages, the
 * conversations AI agents are in now and the messaging conversations people are in now. Calls people are
 * on, callers waiting and agent states are not here: the page has them from the live stream.
 *
 * Administrators and supervisors. A supervisor limited to their own queues (migration 115) gets those
 * queues and what happened on them, and no company-wide forecast. Answers are kept for a few seconds, so
 * a wall of screens costs one read.
 */
export async function wallboardRoutes(api: FastifyInstance, ctx: Ctx) {
  const boards = new Map<string, { at: number; body: Promise<Board> }>();
  const habits = new Timed<{ home: AiHome; languages: Map<string, Map<string, number>> }>(10 * 60_000);
  const forecasts = new Timed<ForecastWeeks>(10 * 60_000);

  async function board(tid: string, userId: string, view: BoardView, scope: Set<string> | null, zone: string | null): Promise<Board> {
    await ctx.live.ensure(tid);
    const simulated = ctx.live.simulatedFor(tid);
    const now = new Date();
    const head = await ctx.db.tenant(tid, async (c) => {
      const cx = await boardContext(c, tid, now, zone);
      const weeks = simulated ? replayWeeks(now.getTime(), cx.last) : 0;
      const ref = new Date(now.getTime() - weeks * WEEK_MS);
      const day = await localDay(c, ref, cx.tz);
      const today = weeks ? await localDay(c, now, cx.tz) : day;
      return { cx, weeks, ref, day, today, queues: await loadQueues(c) };
    });
    const { cx, weeks, ref, day, today, queues } = head;
    const shift = weeks * WEEK_MS;

    const [hab, fc, facts, sessions] = await Promise.all([
      habits.get(`${tid}|${day.date}`, () => ctx.db.tenant(tid, (c) => loadHabits(c, tid, ref, queues))),
      forecasts.get(`${tid}|${day.date}|${cx.tz}`, () => ctx.db.tenant(tid, (c) => loadForecastWeeks(c, tid, day.midnight, cx.tz))),
      ctx.db.tenant(tid, async (c) => {
        const rows = [...(await voiceDay(c, tid, day.from, ref, cx.tz)), ...(await messagingDay(c, tid, day.from, ref, cx.tz))];
        // Simulated companies: the AI conversations of the replayed moment. Real ones: the voice agent's own
        // list (below) and the messaging conversations AI agents are answering.
        const ai: BoardConversation[] = simulated ? await aiLiveFromHistory(c, tid, ref, shift) : await aiLiveMessaging(c, tid, now);
        const people = await peopleLiveMessaging(c, tid, ref, weeks > 0, shift);
        await readMessages(c, tid, [...ai, ...people], ref);
        return { rows, ai, people, waiting: await messagingWaiting(c, tid, ref, weeks > 0, shift), sl: await voiceServiceLevel(c, tid, day.from, ref) };
      }),
      simulated ? null : voiceAgentGet<{ items?: Array<Record<string, unknown>> }>(ctx, tid, userId, "sessions"),
    ]);

    return buildBoard({
      at: now, view, time_zone: cx.tz, date: today.date, hour: today.hour,
      replay: weeks ? { date: day.date, weeks } : null,
      queues, rows: facts.rows, home: hab.home, languages: hab.languages, forecast: fc,
      ai_live: [...aiLiveFromVoiceAgent(sessions?.items ?? []), ...facts.ai],
      people_live: facts.people, waiting: facts.waiting, sl: facts.sl, scope,
    });
  }

  api.get<{ Params: { tid: string }; Querystring: { view?: string; time_zone?: string } }>("/tenants/:tid/wallboard/board", async (req): Promise<Board> => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const user = requireUser(req);
    const view = (BOARD_VIEWS as readonly string[]).includes(req.query.view ?? "") ? (req.query.view as BoardView) : "all";
    const sc = await supervisorScope(ctx.db, tid, principal);
    const scope = sc ? sc.queueIds : null;
    const zone = validZone(req.query.time_zone); // only for a company without a zone of its own
    const key = `${tid}|${view}|${zone ?? ""}|${scope ? [...scope].sort().join(",") : "*"}`;
    const hit = boards.get(key);
    if (hit && Date.now() - hit.at < 4000) return hit.body;
    const body = board(tid, user.id, view, scope, zone);
    boards.set(key, { at: Date.now(), body });
    body.catch(() => boards.delete(key));
    if (boards.size > 500) for (const [k, v] of boards) if (Date.now() - v.at > 4000) boards.delete(k);
    return body;
  });
}
