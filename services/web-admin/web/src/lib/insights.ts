import type { Cdr } from "./types";
import type { QueueStat } from "@server/live/projection";

export type Outcome = "all" | "answered" | "unanswered" | "recordings";
export function selectRecords(rows:Cdr[], filter:Outcome, from:string, to:string, route:string) {
  // Local calendar bounds include the entire last day, even across DST changes.
  const start = from ? new Date(from + "T00:00:00").getTime() : -Infinity;
  const end = to ? new Date(to + "T23:59:59.999").getTime() : Infinity;
  return rows.filter(r => {
    const t = Date.parse(r.start_stamp);
    return t >= start && t <= end && (!route || (r.route_tag || "Direct") === route)
      && (filter === "all" || (filter === "recordings" ? r.recorded : Boolean(r.answer_stamp) === (filter === "answered")));
  });
}

export function summarizeRecords(rows:Cdr[]) {
  const answered = rows.filter(r=>r.answer_stamp);
  const seconds = answered.reduce((sum,c)=>sum + Number(c.billsec || 0),0);
  return { total: rows.length, answered: answered.length, seconds, recorded:rows.filter(r=>r.recorded).length,
    rate:rows.length ? Math.round(answered.length * 100 / rows.length) : null,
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
