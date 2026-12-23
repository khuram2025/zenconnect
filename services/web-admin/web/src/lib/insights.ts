import type { Cdr } from "./types";
import type { QueueStat } from "@server/live/projection";
import { answerRate } from "@server/lib/call-outcome";
import { parseYmd } from "./zone";

export type Outcome = "all" | "answered" | "unanswered" | "menu_only" | "recordings";
export function selectRecords(rows:Cdr[], filter:Outcome, from:string, to:string, route:string) {
  // Calendar days of the console's time zone; the last day is included whole, even across DST changes.
  const start = from ? parseYmd(from).getTime() : -Infinity;
  const end = to ? parseYmd(to, 1).getTime() : Infinity;
  return rows.filter(r => {
    const t = Date.parse(r.start_stamp);
    return t >= start && t < end && (!route || (r.route_tag || "Direct") === route)
      && (filter === "all" || (filter === "recordings" ? r.recorded : filter === "menu_only" ? r.menu_only : filter === "answered" ? r.answered : !r.answered && !r.menu_only));
  });
}

export function summarizeRecords(rows:Cdr[]) {
  const answered = rows.filter(r=>r.answered);
  const menu_only = rows.filter(r=>r.menu_only).length;
  const seconds = answered.reduce((sum,c)=>sum + Number(c.talk_seconds || 0),0);
  return { total: rows.length, answered: answered.length, menu_only, seconds, recorded:rows.filter(r=>r.recorded).length,
    rate:answerRate(rows.length, answered.length, menu_only),
    average:answered.length ? Math.round(seconds/answered.length) : null };
}

export function queueTotals(queues:QueueStat[]) {
  const totals = queues.reduce((a,q)=>({
    offered:a.offered+q.offered, waiting:a.waiting+q.waiting, answered:a.answered+q.answered,
    abandoned:a.abandoned+q.abandoned, seconds:a.seconds+q.handle_seconds
  }),{offered:0,waiting:0,answered:0,abandoned:0,seconds:0});
  const completed = totals.answered + totals.abandoned;
  return {...totals, rate:completed ? Math.round(100*totals.answered/completed) : null,
    aht:totals.answered ? Math.round(totals.seconds/totals.answered) : null};
}
