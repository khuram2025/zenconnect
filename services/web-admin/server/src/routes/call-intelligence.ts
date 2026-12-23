import { transcriptBrief, type Turn } from "../lib/call-brief.js";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { REVIEWERS, requireTenant, isPlatformAdmin, type Principal } from "../auth/principal.js";
import { supervisorScope, type SupervisorScope } from "../auth/scope.js";
import { limitOf } from "../lib/audit.js";
import { Problem } from "../lib/problem.js";
import { recordedSql } from "../lib/recording-status.js";

/**
 * Call intelligence, the calls behind the figures (build plan P2-15 follow-up): every call with what the AI
 * found in it, and one call's whole record for the detail page.
 *
 *   GET /tenants/:tid/call-intelligence/calls            the list: filters, newest first, keyset paging
 *   GET /tenants/:tid/call-intelligence/calls/summary    totals and top reasons for the same filters
 *   GET /tenants/:tid/call-intelligence/calls/:callId    one call: parties, journey, transcript, summary,
 *                                                        insights, quality score, recording
 *
 * One row per call record (cdrs). Who answered and the talk time are the reports' outcome (rpt_call_outcome,
 * read from the stored row of migration 109 when it is current); the AI agent's part is rpt_ai_sessions; the
 * transcript, summary, insights and scores are conv-intel's tables (insight_*), read under the same company
 * RLS. A call an AI agent took has its own conversation there ("ai:<session id>", migration 100), so a call
 * handed from an AI agent to a person has two parts, and the detail returns both in call order.
 *
 * Reviewers only (supervisors, quality reviewers, company admins), like Analytics "All calls". A supervisor
 * limited to their own queues (migration 115) sees calls through those queues or answered by their agents.
 */
type P = { Params: { tid: string } };
type Q = {
  Querystring: {
    from?: string; to?: string; q?: string; direction?: string; outcome?: string; handled?: string; queue?: string;
    extension?: string; ai_agent?: string; mood?: string; topic?: string; language?: string; quality?: string;
    has?: string; full_summary?:string; min_talk?: string; cursor?: string; limit?: string;
  };
};

export type Direction = "inbound" | "outbound" | "internal";
/**
 * resolved_by_ai: an AI agent finished the call alone; abandoned: the caller left an AI agent or a queue;
 * menu_only: the caller reached the phone menu or a recorded message and nobody else (lib/call-outcome.ts).
 */
export type Outcome = "answered" | "menu_only" | "resolved_by_ai" | "abandoned" | "missed" | "no_answer" | "busy" | "failed";
export type HandledBy = "person" | "ai" | "ai_then_person" | "none";
export type Mood = "positive" | "neutral" | "negative";

const DIRECTIONS = ["inbound", "outbound", "internal"] as const;
const OUTCOMES = ["answered", "menu_only", "resolved_by_ai", "abandoned", "missed", "no_answer", "busy", "failed"] as const;
const HANDLED = ["person", "ai", "ai_then_person", "none"] as const;
const MOODS = ["positive", "neutral", "negative", "unrated"] as const;
const QUALITY = ["passed", "below", "review", "auto_fail", "unscored"] as const;
const HAS = ["transcript", "recording", "summary","no_summary","unprocessed","pending","failed","follow_up","partial","no_transcript","ai_summary","silent"] as const;
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_PICKED_UP = ["NO_ANSWER", "ORIGINATOR_CANCEL", "NO_USER_RESPONSE", "ALLOTTED_TIMEOUT", "NORMAL_CLEARING", "LOSE_RACE",
  "PICKED_OFF", "CALL_REJECTED", "USER_NOT_REGISTERED", "SUBSCRIBER_ABSENT"];
/** The mood words of a sentiment score, as conv-intel labels them. */
export const moodOf = (v: number | null | undefined): Mood | null => (v === null || v === undefined ? null : v <= -0.25 ? "negative" : v >= 0.25 ? "positive" : "neutral");

/**
 * One row per call with everything the list filters on, built in three steps. Each step is materialised on
 * purpose: under row-level security a join on an expression that is not leakproof (the uuid-to-text cast of
 * the call id, the "ai:" prefix) cannot use an index, so the keys are worked out one step before the join
 * that needs them. `inner` are conditions on the call record (alias c); `tail` orders and limits the call
 * records themselves, which is how an unfiltered page reads only its own rows.
 */
// A rule match on a question alone is not a commitment to follow up.
const actionItemsSql = (alias: "ins" | "ains" | "i") => `
  CASE WHEN ${alias}.method = 'rules' THEN
    jsonb_path_query_array(${alias}.action_items, '$[*] ? (!(@.text like_regex "[?؟][[:space:]]*$"))')
  ELSE ${alias}.action_items END`;
const followUpSql = (summary: "sm" | "asm", insight: "ins" | "ains") => `(
  coalesce(${actionItemsSql(insight)}, '[]'::jsonb) <> '[]'::jsonb
  OR (coalesce(${summary}.disposition, '')='follow_up'
      AND (${summary}.method <> 'extractive' OR ${summary}.status = 'confirmed')))`;

export const callsSql = (inner: string[], tail = "") => `
  WITH k AS MATERIALIZED (
    SELECT c.id, c.call_uuid, c.call_uuid::text AS call_key, c.caller_id_number, c.caller_extension, c.destination_number AS raw_destination,
           c.start_stamp, c.answer_stamp, c.end_stamp, c.duration, c.billsec, c.hangup_cause, c.call_class, c.mos::float8 AS mos,
           c.jitter_ms::float8 AS jitter_ms, c.loss_pct::float8 AS loss_pct, c.read_codec, c.trunk_id, c.tenant_id,
           (extract(epoch FROM c.start_stamp) * 1000000)::bigint AS sk,
           ${recordedSql} AS recorded
      FROM cdrs c WHERE ${inner.join(" AND ")} ${tail}
  ), k2 AS MATERIALIZED (
    SELECT k.*, o.destination, o.answered, o.answered_at, o.talk_seconds, o.extension AS agent_ext, o.queue_id,
           r.caller_id_name, r.destination_number AS dialled, r.direction AS rdir,
           ai.session_id AS ai_session, ai.agent_id AS ai_agent_id, ai.agent_name AS ai_agent_name, ai.outcome AS ai_outcome,
           ai.intent AS ai_intent, ai.language AS ai_language, ai.handoff_reason, ai.duration_sec AS ai_seconds,
           'ai:' || ai.session_id AS ai_key,
           coalesce(k.caller_extension, k.caller_id_number) AS from_key
      FROM k
      LEFT JOIN rpt_calls r ON r.call_id = k.call_key
      LEFT JOIN rpt_call_outcomes oc ON oc.call_uuid = k.call_uuid
        AND oc.in_raw IS NOT DISTINCT FROM k.raw_destination AND oc.in_caller IS NOT DISTINCT FROM k.caller_extension
        AND oc.in_answer IS NOT DISTINCT FROM k.answer_stamp AND oc.in_end IS NOT DISTINCT FROM k.end_stamp
        AND oc.in_bill IS NOT DISTINCT FROM k.billsec
      LEFT JOIN LATERAL (
        SELECT oc.destination, oc.extension, oc.queue_id, oc.answered, oc.answered_at, oc.talk_seconds WHERE oc.call_uuid IS NOT NULL
        UNION ALL
        SELECT * FROM rpt_call_outcome(k.tenant_id, k.call_key, k.raw_destination, k.caller_extension, k.answer_stamp,
                                       k.end_stamp, k.billsec) WHERE oc.call_uuid IS NULL) o ON true
      LEFT JOIN LATERAL (
        SELECT a.session_id, a.agent_id, a.agent_name, a.outcome, a.intent, a.language, a.handoff_reason, a.duration_sec
          FROM rpt_ai_sessions a WHERE a.call_id = k.call_key AND a.tenant_id = k.tenant_id ORDER BY a.started_at LIMIT 1) ai ON true
  ), k3 AS MATERIALIZED (
    SELECT k2.*,
           coalesce(k2.rdir, CASE
             WHEN k2.call_class = 'internal' THEN 'internal'
             WHEN EXISTS (SELECT 1 FROM sip_subscribers s WHERE s.username = k2.from_key) THEN
               CASE WHEN EXISTS (SELECT 1 FROM sip_subscribers s WHERE s.username = k2.destination) THEN 'internal' ELSE 'outbound' END
             WHEN k2.call_class IS NOT NULL AND k2.call_class <> '' THEN 'outbound'
             ELSE 'inbound' END) AS direction
      FROM k2
  )
  SELECT k.id, k.call_uuid, k.caller_id_number, k.caller_extension, k.start_stamp, k.end_stamp, k.duration, k.hangup_cause, k.call_class,
         k.mos, k.jitter_ms, k.loss_pct, k.read_codec, k.trunk_id, k.sk, k.recorded,
         k.destination, k.answered, k.answered_at, k.talk_seconds, k.agent_ext, k.queue_id, k.caller_id_name, k.dialled, k.direction,
         CASE WHEN k.direction = 'internal' THEN NULL WHEN k.direction = 'outbound' THEN coalesce(k.dialled, k.destination)
              ELSE k.caller_id_number END AS outside_number,
         ic.id AS conv_id, coalesce(ic.post_call_status,aic.post_call_status) AS post_call_status,  coalesce(sm.method,asm.method) AS summary_method,
         coalesce(ic.post_call_attempts,aic.post_call_attempts) AS attempts,
         coalesce(sm.conversation_id,asm.conversation_id) AS summary_id,
         coalesce(sm.method,asm.method)='extractive' AND coalesce(sm.status,asm.status)='draft'
           AND (CASE WHEN sm.conversation_id IS NULL THEN asm.edited ELSE sm.edited END) IS NULL AS local_draft,
         CASE WHEN coalesce(ev.id,aev.id) IS NULL THEN 'unscored'

              WHEN coalesce(ev.answers,aev.answers) @> '[{"source":"missing"}]'::jsonb THEN 'partial'
              WHEN coalesce(ev.model,aev.model,'')='' THEN 'rules'
              WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(ev.answers,aev.answers)) elem WHERE elem->>'score' IS NOT NULL) THEN 'insufficient'
              WHEN coalesce(ev.status,aev.status) IN ('reviewed','resolved') THEN 'reviewed'
              ELSE 'ai' END AS qa_method,
         EXISTS(SELECT 1 FROM rec_recordings r WHERE r.call_id=k.call_uuid::text AND r.status='ready' AND r.deleted_at IS NULL) AS indexed,
         (${followUpSql("sm","ins")} OR ${followUpSql("asm","ains")}) AS follow_up,
         (EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id IN (ic.id,aic.id) AND g.text ILIKE '(speech,%')
          AND NOT EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id IN (ic.id,aic.id)
                         AND g.text NOT ILIKE '(speech,%' AND btrim(g.text)<>'')) AS placeholder, aic.id AS ai_conv_id,
         coalesce(ic.language, aic.language, k.ai_language) AS language,
         coalesce(ic.customer_sentiment, aic.customer_sentiment) AS sentiment,
         coalesce(rating.mood, cues.mood) AS effective_mood,
         rating.mood IS NULL AND cues.mood IS NOT NULL AS tone_estimated,
         coalesce(sm.summary, asm.summary) AS summary, CASE WHEN sm.conversation_id IS NOT NULL THEN sm.disposition ELSE asm.disposition END AS disposition,
         coalesce(sm.status, asm.status) AS summary_status,
         left(coalesce(nullif(sm.fields->>'topic',''), CASE WHEN ins.method='rules' AND sm.method='extractive' THEN NULL ELSE nullif(ins.reason,'') END, nullif(nullif(sm.reason,''),'other'),
                       nullif(asm.fields->>'topic',''), CASE WHEN ains.method='rules' AND asm.method='extractive' THEN NULL ELSE nullif(ains.reason,'') END, nullif(nullif(asm.reason,''),'other'),
                       nullif(k.ai_intent,'')),120) AS topic,
         coalesce(ev.id, aev.id) AS evaluation_id, coalesce(ev.score_pct, aev.score_pct) AS score_pct, coalesce(ev.passed, aev.passed) AS passed,
         coalesce(ev.needs_review, aev.needs_review) AS needs_review, coalesce(ev.auto_fail, aev.auto_fail) AS auto_fail,
         k.ai_session, k.ai_agent_id, k.ai_agent_name, k.ai_outcome, k.ai_intent, k.handoff_reason, k.ai_seconds,
         CASE WHEN k.ai_session IS NOT NULL AND k.agent_ext IS NOT NULL AND k.answered THEN 'ai_then_person'
              WHEN k.ai_session IS NOT NULL THEN 'ai'
              WHEN k.answered THEN 'person' ELSE 'none' END AS handled_by,
         CASE WHEN k.agent_ext IS NOT NULL AND k.answered THEN 'answered'
              WHEN k.ai_outcome = 'contained' THEN 'resolved_by_ai'
              WHEN k.ai_session IS NOT NULL THEN 'abandoned'
              WHEN k.answered THEN 'answered'
              WHEN rpt_call_menu_only(k.raw_destination, k.answer_stamp, k.answered, k.queue_id) THEN 'menu_only'
              WHEN k.direction = 'inbound' AND k.queue_id IS NOT NULL THEN 'abandoned'
              WHEN k.hangup_cause = 'USER_BUSY' THEN 'busy'
              WHEN k.hangup_cause IS NULL OR k.hangup_cause = ANY ('{${NOT_PICKED_UP.join(",")}}'::text[]) THEN
                CASE WHEN k.direction = 'inbound' THEN 'missed' ELSE 'no_answer' END
              ELSE 'failed' END AS outcome,
         EXISTS (SELECT 1 FROM insight_segments g WHERE g.conversation_id = ic.id)
           OR EXISTS (SELECT 1 FROM insight_segments g WHERE g.conversation_id = aic.id) AS has_transcript
    FROM k3 k
    LEFT JOIN insight_conversations ic ON ic.call_id = k.call_key AND ic.tenant_id = k.tenant_id
    LEFT JOIN insight_conversations aic ON aic.call_id = k.ai_key AND aic.tenant_id = k.tenant_id
    LEFT JOIN insight_summaries sm ON sm.conversation_id = ic.id
    LEFT JOIN insight_summaries asm ON asm.conversation_id = aic.id
    LEFT JOIN insight_call_insights ins ON ins.conversation_id = ic.id
    LEFT JOIN insight_call_insights ains ON ains.conversation_id = aic.id
    -- Use the same validated tone in detail, pagination, filters and totals. Prefer the final leg.
    LEFT JOIN LATERAL (
      SELECT mood FROM (VALUES
        (1, lower(btrim(sm.fields->>'tone_end'))), (2, lower(btrim(sm.fields->>'customer_sentiment'))),
        (3, CASE WHEN ic.customer_sentiment <= -0.25 THEN 'negative' WHEN ic.customer_sentiment >= 0.25 THEN 'positive'
                 WHEN ic.customer_sentiment IS NOT NULL THEN 'neutral' END),
        (4, lower(btrim(asm.fields->>'tone_end'))), (5, lower(btrim(asm.fields->>'customer_sentiment'))),
        (6, CASE WHEN aic.customer_sentiment <= -0.25 THEN 'negative' WHEN aic.customer_sentiment >= 0.25 THEN 'positive'
                 WHEN aic.customer_sentiment IS NOT NULL THEN 'neutral' END)
      ) t(priority,mood) WHERE mood IN ('negative','neutral','positive') ORDER BY priority LIMIT 1
    ) rating ON true
    -- For local drafts only, look for explicit, unambiguous customer expressions. Never score the agent.
    LEFT JOIN LATERAL (
      SELECT CASE WHEN pos AND NOT neg THEN 'positive' WHEN neg AND NOT pos THEN 'negative' END AS mood
      FROM (
        SELECT bool_or(text ~* '(thank you (so|very) much|i (really )?appreciate|i am (very )?(happy|satisfied)|شكرا جزيلا|ممتن جدا|أنا راض)') AS pos,
               bool_or(text ~* '(i (am |feel )?(very |really )?(upset|frustrated|disappointed|angry|not happy|not satisfied)|i''m (very |really )?(upset|frustrated|disappointed|angry|not happy|not satisfied)|أنا (غاضب|مستاء|غير راض)|سيئ جدا)') AS neg
        FROM insight_segments g WHERE rating.mood IS NULL AND coalesce(sm.method,asm.method)='extractive'
          AND coalesce(sm.status,asm.status)='draft' AND g.conversation_id=coalesce(sm.conversation_id,asm.conversation_id)
          AND coalesce(g.voice_side,g.speaker) IN ('caller','customer')
      ) evidence
    ) cues ON true
    LEFT JOIN LATERAL (
      SELECT e.id, e.score_pct, e.passed, e.needs_review, e.auto_fail, e.model, e.answers, e.status FROM insight_evaluations e
       WHERE e.conversation_id = ic.id ORDER BY e.evaluated_at DESC LIMIT 1) ev ON true
    LEFT JOIN LATERAL (
      SELECT e.id, e.score_pct, e.passed, e.needs_review, e.auto_fail, e.model, e.answers, e.status FROM insight_evaluations e
       WHERE e.conversation_id = aic.id ORDER BY e.evaluated_at DESC LIMIT 1) aev ON true`;

type Analysis = {qa_method?:string; summary_method?:string|null; attempts?:number; indexed?:boolean; follow_up?:boolean; placeholder?:boolean};
type Row = Analysis & {
  summary_id: string | null; local_draft: boolean; brief_turns?: Turn[]; effective_mood: Mood | null; tone_estimated: boolean;
  id: string; call_uuid: string; caller_id_number: string | null; caller_extension: string | null; start_stamp: Date; end_stamp: Date | null;
  duration: number | null; hangup_cause: string | null; call_class: string | null; mos: number | null; jitter_ms: number | null;
  loss_pct: number | null; read_codec: string | null; trunk_id: string | null; sk: string; recorded: boolean;
  destination: string | null; answered: boolean | null; answered_at: Date | null; talk_seconds: number | null; agent_ext: string | null;
  queue_id: string | null; caller_id_name: string | null; dialled: string | null; direction: Direction; outside_number: string | null;
  conv_id: string | null; post_call_status: string | null; ai_conv_id: string | null; language: string | null; sentiment: number | null;
  summary: string | null; disposition: string | null; summary_status: string | null; topic: string | null;
  evaluation_id: string | null; score_pct: number | null; passed: boolean | null; needs_review: boolean | null; auto_fail: boolean | null;
  ai_session: string | null; ai_agent_id: string | null; ai_agent_name: string | null; ai_outcome: string | null; ai_intent: string | null;
  handoff_reason: string | null; ai_seconds: number | null; handled_by: HandledBy; outcome: Outcome; has_transcript: boolean;
  // names, added for the rows of one page
  agent_name?: string | null; queue_name?: string | null; customer_id?: string | null; customer_name?: string | null;
  from_name?: string | null; to_name?: string | null; csat?: number | null; wait_seconds?: number | null;
};

/** The page's rows with names: the agent, the queue, the customer behind the outside number, CSAT, queue wait. */
export const named = (inner: string) => `
  WITH page AS MATERIALIZED (${inner})
  SELECT p.*,
         CASE WHEN p.local_draft AND NOT p.placeholder AND p.has_transcript THEN (
           SELECT jsonb_agg(jsonb_build_object('speaker', t.speaker, 'text', t.text) ORDER BY t.seq)
           FROM (SELECT g.seq, coalesce(g.voice_side,g.speaker) AS speaker, left(g.text,600) AS text
                 FROM insight_segments g WHERE g.conversation_id=p.summary_id AND g.text NOT ILIKE '(speech,%'
                 ORDER BY g.seq LIMIT 100) t
         ) END AS brief_turns,
         (SELECT coalesce(u.display_name, s.display_name) FROM sip_subscribers s
            LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled WHERE s.username = p.agent_ext LIMIT 1) AS agent_name,
         (SELECT coalesce(nullif(q.display_name, ''), q.name) FROM acd_queues q WHERE q.id = p.queue_id) AS queue_name,
         (SELECT coalesce(u.display_name, s.display_name) FROM sip_subscribers s
            LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
           WHERE s.username = coalesce(p.caller_extension, p.caller_id_number) LIMIT 1) AS from_name,
         (SELECT coalesce(u.display_name, s.display_name) FROM sip_subscribers s
            LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled WHERE s.username = p.destination LIMIT 1) AS to_name,
         cu.id AS customer_id, cu.display_name AS customer_name,
         (SELECT (a->>'value')::int FROM csat_responses cs, jsonb_array_elements(cs.answers) a
           WHERE cs.call_id = p.call_uuid AND a->>'tag' = 'csat' AND a->>'value' ~ '^[1-5]$' LIMIT 1) AS csat,
         (SELECT l.wait_seconds::float8 FROM rpt_queue_legs l WHERE l.call_id = p.call_uuid::text ORDER BY l.leg_started_at DESC LIMIT 1) AS wait_seconds
    FROM page p
    LEFT JOIN LATERAL (
      SELECT k.id, k.display_name FROM chn_customer_identities i JOIN chn_customers k ON k.tenant_id = i.tenant_id AND k.id = i.customer_id
       WHERE i.kind = 'phone' AND i.value = p.outside_number LIMIT 1) cu ON true
   ORDER BY p.start_stamp DESC, p.id DESC`;

export interface CiCall extends Analysis {
  processing?:string;
  id: string;
  call_id: string;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  direction: Direction;
  outcome: Outcome;
  handled_by: HandledBy;
  duration_seconds: number;
  talk_seconds: number;
  wait_seconds: number | null;
  /** The person outside the company (or, for an internal call, the person called). */
  customer: { id: string | null; name: string | null; number: string | null };
  from: { number: string | null; name: string | null };
  to: { number: string | null; name: string | null };
  agent: { extension: string; name: string | null } | null;
  ai_agent: { id: string | null; name: string | null; outcome: string | null } | null;
  queue: { id: string; name: string | null } | null;
  language: string | null;
  topic: string | null;
  summary: string | null;
  disposition: string | null;
  sentiment: number | null;
  mood: Mood | null; tone_estimated: boolean;
  score: { evaluation_id: string; pct: number; passed: boolean; needs_review: boolean; auto_fail: boolean } | null;
  csat: number | null;
  recorded: boolean;
  has_transcript: boolean;
}

function toItem(r: Row, summaryMax = 260): CiCall {
  const inbound = r.direction === "inbound";
  const outside = r.direction === "internal" ? r.destination : r.outside_number;
  const callerName = r.from_name ?? (r.caller_id_name && r.caller_id_name !== r.caller_id_number ? r.caller_id_name : null);
  const name = r.customer_name ?? (inbound ? callerName : r.to_name ?? null);
  const text = r.local_draft
    ? transcriptBrief(r.brief_turns ?? [], r.direction === "internal")
      ?? (r.brief_turns?.length ? "Insufficient caller speech to identify the issue." : null)
    : r.summary;
  const summary = text && text.length > summaryMax ? `${text.slice(0, summaryMax - 1).trimEnd()}…` : text;
  return {
    id: String(r.id),
    processing:r.post_call_status??"none", attempts:r.attempts??0, indexed:r.indexed, follow_up:r.follow_up,
    qa_method:r.qa_method,summary_method:r.summary_method,placeholder:r.placeholder,
    call_id: r.call_uuid,
    started_at: r.start_stamp.toISOString(),
    answered_at: r.answered_at?.toISOString() ?? null,
    ended_at: r.end_stamp?.toISOString() ?? null,
    direction: r.direction,
    outcome: r.outcome,
    handled_by: r.handled_by,
    duration_seconds: r.duration ?? 0,
    talk_seconds: r.talk_seconds ?? 0,
    wait_seconds: r.wait_seconds ?? null,
    customer: { id: r.customer_id ?? null, name, number: outside },
    from: { number: r.caller_extension ?? r.caller_id_number, name: callerName },
    to: { number: r.dialled ?? r.destination, name: r.to_name ?? null },
    agent: r.agent_ext && r.answered ? { extension: r.agent_ext, name: r.agent_name ?? null } : null,
    ai_agent: r.ai_session ? { id: r.ai_agent_id, name: r.ai_agent_name, outcome: r.ai_outcome } : null,
    queue: r.queue_id ? { id: r.queue_id, name: r.queue_name ?? null } : null,
    language: r.language,
    topic:r.placeholder && r.local_draft ? null:r.topic,
    summary:r.placeholder && r.local_draft ? null : summary,
    disposition: r.local_draft && r.disposition === "follow_up" && !r.follow_up ? null : r.disposition,
    sentiment: r.sentiment,
    mood: r.effective_mood, tone_estimated: r.tone_estimated,
    score: !r.placeholder && !['partial','insufficient'].includes(r.qa_method??'') && r.evaluation_id && r.score_pct !== null
      ? { evaluation_id: r.evaluation_id, pct: Math.round(r.score_pct * 10) / 10, passed: !!r.passed, needs_review: !!r.needs_review, auto_fail: !!r.auto_fail }
      : null,
    csat: r.csat ?? null,
    recorded: r.recorded,
    has_transcript: r.has_transcript && !r.placeholder,
  };
}

const bad = (detail: string) => new Problem(422, "invalid", "Invalid filter", detail);
const encodeKey = (sk: string, id: string) => Buffer.from(`${sk}.${id}`).toString("base64url");
function decodeKey(c: unknown): { sk: string; id: string } | null {
  if (typeof c !== "string" || !c) return null;
  const m = /^(-?\d{1,20})\.(\d{1,19})$/.exec(Buffer.from(c, "base64url").toString());
  return m ? { sk: m[1]!, id: m[2]! } : null;
}

/** The longest period one request may cover: a year. Longer lists are a report, not a screen. */
const MAX_RANGE_MS = 366 * 86_400_000;

/**
 * The filters as conditions on callsSql's row (alias z). Parameters are appended to args. The period is
 * also returned as conditions on the call record itself (alias c), so the index on start time is used.
 */
export function filters(qs: Q["Querystring"], args: unknown[], scope: SupervisorScope | null = null): { inner: string[]; outer: string[] } {
  const inner: string[] = [], outer: string[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  const stamp = (k: "from" | "to") => {
    const v = qs[k];
    if (!v) return null;
    if (!ISO.test(v) || Number.isNaN(Date.parse(v))) throw bad(`${k} is a date or time (ISO 8601)`);
    return v;
  };
  const from = stamp("from"), to = stamp("to");
  if (from && to && Date.parse(to) - Date.parse(from) > MAX_RANGE_MS) throw bad("the period is at most one year");
  if (from) inner.push(`c.start_stamp >= ${arg(from)}::timestamptz`);
  if (to) inner.push(`c.start_stamp < ${arg(to)}::timestamptz`);
  if (!from) inner.push(`c.start_stamp >= ${to ? `${arg(to)}::timestamptz` : "now()"} - interval '366 days'`);

  if (scope) outer.push(`(z.queue_id = ANY (${arg([...scope.queueIds])}::uuid[]) OR z.agent_ext = ANY (${arg([...scope.extensions])}::text[]))`);
  const list = <T extends string>(v: string | undefined, allowed: readonly T[], name: string): T[] => {
    if (!v) return [];
    const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
    for (const p of parts) if (!allowed.includes(p as T)) throw bad(`${name} is one or more of ${allowed.join(", ")}`);
    return parts as T[];
  };
  const dirs = list(qs.direction, DIRECTIONS, "direction");
  if (dirs.length) outer.push(`z.direction = ANY (${arg(dirs)}::text[])`);
  const outs = list(qs.outcome, OUTCOMES, "outcome");
  if (outs.length) outer.push(`z.outcome = ANY (${arg(outs)}::text[])`);
  const handled = list(qs.handled, HANDLED, "handled");
  if (handled.length) outer.push(`z.handled_by = ANY (${arg(handled)}::text[])`);
  if (qs.queue) {
    if (!UUID.test(qs.queue)) throw bad("queue is a queue id");
    outer.push(`z.queue_id = ${arg(qs.queue)}::uuid`);
  }
  if (qs.extension) {
    const e = qs.extension.trim();
    if (!/^[0-9]{2,8}$/.test(e)) throw bad("extension is 2 to 8 digits");
    const p=arg(e); outer.push(`(z.agent_ext = ${p} OR (z.direction='internal' AND ${p} IN (z.caller_extension,z.destination,z.caller_id_number))) AND z.answered`);
  }
  if (qs.ai_agent) {
    const a = qs.ai_agent.trim();
    if (!a || a.length > 100) throw bad("ai_agent is an AI agent id");
    outer.push(`z.ai_agent_id = ${arg(a)}`);
  }
  const moods = list(qs.mood, MOODS, "mood");
  if (moods.length) {
    outer.push(`coalesce(z.effective_mood, 'unrated') = ANY (${arg(moods)}::text[])`);
  }
  if (qs.topic) {
    const t = qs.topic.trim().slice(0, 120);
    if (t) outer.push(`lower(z.topic) = lower(${arg(t)})`);
  }
  if (qs.language) {
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(qs.language)) throw bad("language is a language code such as en or ar");
    const lang=arg(qs.language);outer.push(`(z.language = ${lang} OR EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id IN (z.conv_id,z.ai_conv_id) AND split_part(g.lang,'-',1)=${lang}))`);
  }
  for (const k of list(qs.quality, QUALITY, "quality")) {
    outer.push({ passed: "z.passed AND z.qa_method IN ('ai','reviewed') AND NOT z.placeholder", below: "z.qa_method IN ('ai','reviewed') AND NOT z.placeholder AND NOT z.passed", review: "z.needs_review", auto_fail: "z.auto_fail",
      unscored: "(z.evaluation_id IS NULL OR z.qa_method IN ('partial','insufficient') OR z.placeholder) AND z.handled_by <> 'none'" }[k]);
  }
  for (const k of list(qs.has, HAS, "has")) outer.push({transcript:"z.has_transcript AND NOT z.placeholder",recording:"z.recorded",summary:"z.summary IS NOT NULL AND (z.local_draft IS NOT TRUE OR (z.has_transcript AND NOT z.placeholder))",no_summary:"(z.summary IS NULL OR (z.local_draft AND (z.placeholder OR NOT z.has_transcript)))",unprocessed:"z.recorded AND coalesce(z.post_call_status,'none')='none'",pending:"z.post_call_status='pending'",failed:"z.post_call_status='failed'",follow_up:"z.follow_up",partial:"(z.qa_method='partial' OR z.placeholder)",no_transcript:"(NOT z.has_transcript OR z.placeholder)",ai_summary:"z.summary_method='model'",silent:"z.post_call_status='done' AND NOT z.has_transcript"}[k]);
  if (qs.min_talk) {
    const n = Number(qs.min_talk);
    if (!Number.isInteger(n) || n < 0 || n > 86400) throw bad("min_talk is 0 to 86400 seconds");
    if (n > 0) outer.push(`z.talk_seconds >= ${arg(n)}`);
  }
  const q = (qs.q ?? "").trim().replace(/[%_\\]/g, "").slice(0, 80);
  if (q) {
    const p = arg(q);
    const like = `ILIKE '%' || ${p} || '%'`;
    // Names of people the company knows: its customers (by phone) and its own agents (by extension).
    outer.push(`(z.caller_id_number ${like} OR z.destination ${like} OR z.dialled ${like} OR z.caller_id_name ${like}
      OR z.topic ${like} OR z.summary ${like} OR z.ai_agent_name ${like} OR z.call_uuid::text = ${p} OR z.id::text=${p}
      OR EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id IN (z.conv_id,z.ai_conv_id) AND g.text NOT ILIKE '(speech,%' AND (g.text ${like} OR g.translation ${like}))
      OR z.agent_ext IN (SELECT s.username FROM sip_subscribers s LEFT JOIN web_users u ON u.sip_subscriber_id = s.id
                          WHERE s.display_name ${like} OR u.display_name ${like})
      OR z.caller_id_number IN (SELECT i.value FROM chn_customer_identities i JOIN chn_customers k ON k.tenant_id = i.tenant_id AND k.id = i.customer_id
                                 WHERE i.kind = 'phone' AND k.display_name ${like}))`);
  }
  return { inner, outer };
}

/**
 * The filtered calls, newest first. `keyset` is a condition on the call record (alias c) and `limit` a
 * parameter: without filters on what was found in the call, the limit is applied to the call records
 * themselves, so a page costs the same for a week as for a year.
 */
export const select = (f: { inner: string[]; outer: string[] }, o: { keyset?: string; limit?: string } = {}) => {
  const inner = o.keyset ? [...f.inner, o.keyset] : f.inner;
  const early = !f.outer.length && o.limit ? `ORDER BY c.start_stamp DESC, c.id DESC LIMIT ${o.limit}` : "";
  return `SELECT z.* FROM (${callsSql(inner, early)}) z${f.outer.length ? ` WHERE ${f.outer.join(" AND ")}` : ""}`
    + (o.limit ? ` ORDER BY z.start_stamp DESC, z.id DESC LIMIT ${o.limit}` : "");
};

// ------------------------------------------------------------------------------------------- one call

type Speaker = "caller" | "recipient" | "customer" | "agent" | "ai" | "system" | "unknown";
export interface CiSegment {
  seq: number; speaker: Speaker; text: string; lang: string | null; translation: string | null;
  /** Milliseconds from the start of this part (the clock of its recording). */
  start_ms: number; end_ms: number;
  /** Milliseconds from the start of the call. */
  at_ms: number;
}
export interface CiPart {
  kind: "ai" | "person";
  /** conv-intel's id for this part ("ai:<session>" or the call id). */
  conversation: string;
  who: string | null;
  started_at: string;
  ended_at: string | null;
  /** Milliseconds from the start of the call to the start of this part. */
  offset_ms: number;
  source: string;
  post_call_status: string;
  sentiment: number | null;
  /** This part's own summary: what the AI agent did before the handover, or the person's wrap-up. */
  summary: { summary: string | null; disposition: string | null; note: string | null } | null;
  segments: CiSegment[];
}
/** The customer behind the call's outside number: who they are and how their other calls went. */
export interface CiCustomer {
  id: string | null; name: string | null; number: string; language: string | null; since: string | null;
  identities: Array<{ kind: string; value: string }>;
  calls: number; calls_90d: number; first_call_at: string | null;
  csat: { average: number | null; answers: number };
  /** Their other calls, newest first (at most eight). */
  other_calls: CiCall[];
}
export interface CiStep {
  kind: "start" | "ai" | "queue" | "ring" | "talk" | "survey" | "end";
  at: string; seconds: number | null; title: string; detail: string | null;
  tone: "neutral" | "ai" | "info" | "success" | "warning" | "danger";
}

const HANDOFF: Record<string, string> = {
  caller_request: "the caller asked for a person", policy: "the company's rules send this to a person",
  low_confidence: "the AI agent was not sure of the answer", tool_denied: "the AI agent may not take that action",
  error: "a technical problem", no_input: "the caller did not answer", timeout: "the call ran long",
};

const one = <T,>(rows: T[]): T | null => rows[0] ?? null;

/**
 * Planner settings for this transaction only. These queries join many tables, so their estimated cost is
 * above the point where PostgreSQL compiles the query first (JIT), which takes about two seconds and saves
 * nothing on a few thousand rows. `fewRows` is for a page or one call: a handful of call records looked up
 * by index in each table, where the planner otherwise reads whole tables into hash joins.
 */
async function tune(c: { query: (sql: string) => Promise<unknown> }, fewRows: boolean) {
  await c.query("SET LOCAL jit = off");
  if (fewRows) {
    await c.query("SET LOCAL enable_hashjoin = off");
    await c.query("SET LOCAL enable_mergejoin = off");
  }
}

export async function callIntelligenceRoutes(api: FastifyInstance, ctx: Ctx) {
  async function canPlay(tid: string, principal: Principal) {
    if (isPlatformAdmin(principal)) return true;
    return ctx.db.tenant(tid, async c => (await c.query(
      "SELECT recording_playback_allowed AS ok FROM web_users WHERE tenant_id=$1 AND id=$2 AND NOT disabled",
      [tid,principal.id])).rows[0]?.ok === true);
  }
  // Explicit opt-in per call, no retrospective batch processing.
  api.post<{Params:{tid:string;callId:string};Body:{confirm?:boolean}}>("/tenants/:tid/call-intelligence/calls/:callId/analyse",async req=>{
    const {tid,callId}=req.params;
    const {principal}=await requireTenant(req,ctx.db,tid,["tenant_admin"]);
    if (!UUID.test(callId)||tid!==process.env.RECORDING_AI_TENANT||!principal.roles.includes("tenant_admin")||req.body?.confirm!==true)
      throw new Problem(403,"forbidden","A company administrator must confirm analysis");
    return ctx.db.tenant(tid,async c=>{
      const result=await c.query(`INSERT INTO insight_conversations AS old
        (tenant_id,call_id,channel,status,source,direction,started_at,ended_at,post_call_status,post_call_next_at,voice_requested_at,voice_requested_by,agent_extension,queue_id)
        SELECT r.tenant_id,r.call_id,'voice','ended','recording',r.direction,r.started_at,r.ready_at,'pending',now(),now(),$3,nullif(r.agent_extension,''),r.queue_id
        FROM rec_recordings r JOIN insight_settings s ON s.tenant_id=r.tenant_id
        WHERE r.tenant_id=$1 AND r.call_id=$2 AND r.status='ready' AND r.deleted_at IS NULL
        AND s.settings->>'mode'='post_call' AND s.settings->>'on_prem_only'='false'
        AND EXISTS(SELECT FROM web_users WHERE id=$3 AND recording_playback_allowed)
        AND EXISTS(SELECT FROM cdrs WHERE call_uuid::text=$2 AND end_stamp IS NOT NULL)
        AND NOT EXISTS(SELECT FROM rpt_ai_sessions WHERE call_id=$2)
        ON CONFLICT (tenant_id,call_id) DO UPDATE SET source='recording',direction=excluded.direction,
        post_call_status='pending',post_call_attempts=0,post_call_error=NULL,post_call_next_at=now(),
        voice_requested_at=now(),voice_requested_by=$3, updated_at=now(),
        voice_replace=EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id=old.id AND g.text ILIKE '(speech,%')
        WHERE old.channel='voice' AND old.status='ended' AND old.post_call_status<>'pending'
        AND (old.voice_requested_at IS NULL OR old.voice_requested_at<now()-interval '1 minute')
        AND NOT EXISTS(SELECT FROM insight_summaries m WHERE m.conversation_id=old.id AND (m.status<>'draft' OR m.edited))
        AND NOT EXISTS(SELECT FROM insight_evaluations ev WHERE ev.conversation_id=old.id AND ev.status<>'auto') RETURNING id`,[tid,callId,principal.id]);
      if(!result.rowCount)throw new Problem(409,"not_available","This call is processing, recently requested, reviewed, or has no eligible recording.");
      return {status:"pending"};
    });
  });

  api.get<P & Q>("/tenants/:tid/call-intelligence/calls", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const args: unknown[] = [];
    const f = filters(req.query, args, await supervisorScope(ctx.db, tid, principal));
    const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
    const cursor = decodeKey(req.query.cursor);
    if (req.query.cursor && !cursor) throw bad("cursor is not one this list gave out");
    const keyset = cursor
      ? `(c.start_stamp, c.id) < (timestamptz 'epoch' + ${arg(cursor.sk)}::bigint * interval '1 microsecond', ${arg(cursor.id)}::bigint)`
      : undefined;
    const limit = limitOf(req.query.limit);
    const page = select(f, { keyset, limit: arg(limit + 1) });
    const r = await ctx.db.tenant(tid, async (c) => {
      await tune(c, f.outer.length === 0);
      return c.query<Row>(named(page), args);
    });
    const rows = r.rows.slice(0, limit);
    const last = rows[rows.length - 1];
    const playback = await canPlay(tid, principal);
    return { items: rows.map((x) => {
      const item = toItem(x,req.query.full_summary==="1"?4000:260);
      if (!playback) item.summary = null;
      return item;
    }), next_cursor: r.rows.length > limit && last ? encodeKey(last.sk, String(last.id)) : null };
  });

  // What the list can be narrowed to: this reviewer's queues, the people who answer calls and the AI agents.
  api.get<P>("/tenants/:tid/call-intelligence/filters", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const scope = await supervisorScope(ctx.db, tid, principal);
    return ctx.db.tenant(tid, async (c) => {
      const queues = await c.query<{ id: string; name: string }>(
        "SELECT id, coalesce(nullif(display_name, ''), name) AS name FROM acd_queues ORDER BY 2");
      const agents = await c.query<{ extension: string; name: string }>(
        `SELECT s.username AS extension, coalesce(u.display_name, a.display_name, s.display_name, s.username) AS name
           FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
           LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled ORDER BY 2`);
      const ai = await c.query<{ id: string; name: string }>(
        `SELECT agent_id AS id, max(agent_name) AS name FROM rpt_ai_sessions
          WHERE started_at >= now() - interval '90 days' AND agent_id IS NOT NULL GROUP BY 1 ORDER BY 2`);
      return {
        queues: queues.rows.filter((q) => !scope || scope.queueIds.has(q.id)),
        agents: agents.rows.filter((a) => !scope || scope.extensions.has(a.extension)),
        ai_agents: scope ? [] : ai.rows,
      };
    });
  });

  // Totals for the same filters (the tiles above the list) and the reasons people called most.
  api.get<P & Q>("/tenants/:tid/call-intelligence/calls/summary", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    const args: unknown[] = [];
    const f = filters(req.query, args, await supervisorScope(ctx.db, tid, principal));
    return ctx.db.tenant(tid, async (c) => {
      await tune(c, false);
      const t = await c.query<Record<string, unknown>>(
        `WITH z AS MATERIALIZED (${select(f)})
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE outcome = 'answered')::int AS answered,
                count(*) FILTER (WHERE outcome = 'resolved_by_ai')::int AS resolved_by_ai,
                count(*) FILTER (WHERE outcome NOT IN ('answered','resolved_by_ai','menu_only'))::int AS not_answered,
                count(*) FILTER (WHERE outcome = 'menu_only')::int AS menu_only,
                count(*) FILTER (WHERE handled_by <> 'none')::int AS conversations,
                count(*) FILTER (WHERE has_transcript AND NOT placeholder)::int AS with_transcript,
                count(*) FILTER (WHERE summary IS NOT NULL AND (local_draft IS NOT TRUE OR (has_transcript AND NOT placeholder)))::int AS with_summary,
 count(*) FILTER(WHERE summary_method='model')::int AS ai_summaries, count(*) FILTER(WHERE placeholder)::int AS placeholders,
                count(*) FILTER (WHERE recorded)::int AS recorded,
                count(effective_mood)::int AS with_mood,
                count(*) FILTER (WHERE effective_mood = 'positive')::int AS positive,
                count(*) FILTER (WHERE effective_mood = 'negative')::int AS negative,
                count(*) FILTER(WHERE qa_method='ai' AND NOT placeholder)::int AS scored,
 count(*) FILTER(WHERE qa_method='reviewed' AND NOT placeholder)::int AS reviewed,
 count(*) FILTER(WHERE qa_method='rules')::int AS rules_only,
 count(*) FILTER(WHERE qa_method='partial')::int AS partial,
 count(*) FILTER(WHERE qa_method IN ('ai','reviewed') AND direction='internal' AND NOT placeholder)::int AS internal_scored,
 round((avg(score_pct) FILTER(WHERE qa_method IN ('ai','reviewed') AND direction='internal' AND NOT placeholder))::numeric,1)::float8 AS internal_avg,
                round((avg(score_pct) FILTER (WHERE qa_method IN ('ai','reviewed') AND NOT placeholder AND direction<>'internal'))::numeric, 1)::float8 AS avg_score_pct,
                count(*) FILTER (WHERE qa_method IN ('ai','reviewed') AND NOT placeholder AND NOT passed)::int AS below_pass,
                count(*) FILTER (WHERE needs_review)::int AS needs_review,
                round(avg(talk_seconds) FILTER (WHERE talk_seconds > 0))::int AS avg_talk_seconds,
                (SELECT coalesce(jsonb_agg(jsonb_build_object('topic', x.topic, 'calls', x.n) ORDER BY x.n DESC, x.topic), '[]')
                   FROM (SELECT topic, count(*)::int AS n FROM z WHERE topic IS NOT NULL AND NOT placeholder AND topic NOT ILIKE '(speech,%' GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 12) x) AS topics
           FROM z`,
        args,
      );
      return t.rows[0];
    });
  });

  api.get<{ Params: { tid: string; callId: string } }>("/tenants/:tid/call-intelligence/calls/:callId", async (req) => {
    const { tid, callId } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, REVIEWERS);
    if (!UUID.test(callId)) throw new Problem(404, "not_found", "Call not found");
    if (!await canPlay(tid, principal)) throw new Problem(403, "playback_required", "Playback permission required",
      "The transcript and summary require recording playback. An administrator can enable this in Roles & permissions.");
    const scope = await supervisorScope(ctx.db, tid, principal);
    return ctx.db.tenant(tid, async (c) => {
      await tune(c, true);
      // The call's own id is exact, so no period: its record is found through the call id index.
      const row = one((await c.query<Row>(named(`SELECT z.* FROM (${callsSql(["c.call_uuid = $1::uuid"], "ORDER BY c.start_stamp DESC LIMIT 1")}) z`), [callId])).rows);
      if (!row) throw new Problem(404, "not_found", "Call not found");
      if (scope && !((row.queue_id && scope.queueIds.has(row.queue_id)) || (row.agent_ext && scope.extensions.has(row.agent_ext)))) {
        throw new Problem(404, "not_found", "Call not found");
      }
      const call = toItem(row, 100_000);
      const t0 = row.start_stamp.getTime();
      const secs = (a: Date | null | undefined, b: Date | null | undefined) => (a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000)) : null);

      const ai = one((await c.query<{
        session_id: string; agent_name: string | null; agent_id: string | null; language: string | null; intent: string | null; started_at: Date;
        ended_at: Date | null; duration_sec: number | null; turns: number | null; outcome: string | null; handoff_reason: string | null;
        handoff_queue: string | null; tools_called: number | null; barge_ins: number | null; languages_used: string[] | null;
      }>(`SELECT session_id, agent_name, agent_id, language, intent, started_at, ended_at, duration_sec, turns, outcome, handoff_reason,
                 handoff_queue, tools_called, barge_ins, languages_used
            FROM rpt_ai_sessions WHERE call_id = $1 ORDER BY started_at LIMIT 1`, [callId])).rows);
      const legs = (await c.query<{
        queue_id: string; queue_name: string | null; leg_started_at: Date; answered_at: Date | null; ended_at: Date | null; wait_seconds: number | null;
        within_sla: boolean | null; outcome: string | null; extension: string | null; talk_seconds: number | null; sla_seconds: number | null;
      }>(`SELECT l.queue_id, coalesce(nullif(q.display_name, ''), q.name) AS queue_name, l.leg_started_at, l.answered_at, l.ended_at,
                 l.wait_seconds::float8, l.within_sla, l.outcome, l.extension, l.talk_seconds::float8, q.sla_seconds
            FROM rpt_queue_legs l LEFT JOIN acd_queues q ON q.id = l.queue_id WHERE l.call_id = $1 ORDER BY l.leg_started_at`, [callId])).rows;
      const offers = (await c.query<{ extension: string | null; offered_at: Date; result: string; cause: string | null; name: string | null }>(
        `SELECT f.extension, f.offered_at, f.result, f.cause,
                (SELECT coalesce(u.display_name, s.display_name) FROM sip_subscribers s
                   LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled WHERE s.username = f.extension LIMIT 1) AS name
           FROM rpt_offers f WHERE f.call_id = $1 ORDER BY f.offered_at, f.attempt`, [callId])).rows;
      const survey = one((await c.query<{ status: string; ended_at: Date | null; started_at: Date }>(
        "SELECT status, started_at, ended_at FROM csat_responses WHERE call_id = $1::uuid ORDER BY started_at LIMIT 1", [callId])).rows);
      const trunk = row.trunk_id ? one((await c.query<{ name: string }>("SELECT name FROM sip_trunks WHERE id = $1", [row.trunk_id])).rows)?.name ?? null : null;

      // The conversation's parts in call order: the AI agent's, then the person's.
      const convs = (await c.query<{
        id: string; call_id: string; started_at: Date; ended_at: Date | null; source: string; post_call_status: string; customer_sentiment: number | null;
        ai_agent_id: string | null; agent_extension: string | null;
      }>(`SELECT id, call_id, started_at, ended_at, source, post_call_status, customer_sentiment, ai_agent_id, agent_extension
            FROM insight_conversations WHERE call_id = $1 OR call_id = $2 ORDER BY started_at`, [callId, ai ? `ai:${ai.session_id}` : callId])).rows;
      const parts: CiPart[] = [];
      for (const v of convs) {
        const isAi = v.call_id !== callId;
        const off = Math.max(0, v.started_at.getTime() - t0);
        const seg = await c.query<{ seq: number; speaker: Speaker; text: string; lang: string | null; start_ms: string; end_ms: string; translation: string | null }>(
          "SELECT seq, coalesce(voice_side,speaker) AS speaker, text, lang, start_ms, end_ms, translation FROM insight_segments WHERE conversation_id = $1 ORDER BY seq", [v.id]);
        parts.push({
          kind: isAi ? "ai" : "person",
          conversation: v.call_id,
          who: isAi ? ai?.agent_name ?? "AI agent" : call.agent?.name ?? (v.agent_extension ? `Extension ${v.agent_extension}` : null),
          started_at: v.started_at.toISOString(),
          ended_at: v.ended_at?.toISOString() ?? null,
          offset_ms: off,
          source: v.source,
          post_call_status: v.post_call_status,
          sentiment: v.customer_sentiment,
          summary: null,
          segments: seg.rows.map((g) => ({
            seq: g.seq, speaker: isAi && g.speaker === "agent" ? "ai" : g.speaker, text: g.text, lang: g.lang || null, translation: g.translation || null,
            start_ms: Number(g.start_ms), end_ms: Number(g.end_ms), at_ms: off + Number(g.start_ms),
          })),
        });
      }
      const person = convs.find((v) => v.call_id === callId) ?? null;
      const main = convs.find(v => v.id === row.summary_id) ?? person ?? convs[0] ?? null;
      // The reason of the AI agent's part: what conversation intelligence recorded for it, else the session's.
      let aiReason = ai?.intent ?? null;
      if (convs.length) {
        const sums = await c.query<{ conversation_id: string; summary: string | null; disposition: string | null; fields: Record<string, unknown> | null }>(
          "SELECT conversation_id, summary, disposition, fields FROM insight_summaries WHERE conversation_id = ANY ($1::uuid[])", [convs.map((v) => v.id)]);
        convs.forEach((v, i) => {
          const m = sums.rows.find((x) => x.conversation_id === v.id);
          if (m) parts[i]!.summary = { summary: v.id === row.summary_id ? call.summary : m.summary, disposition: v.id === row.summary_id ? call.disposition : m.disposition, note: typeof m.fields?.lookup === "string" ? m.fields.lookup : null };
          if (m && parts[i]!.kind === "ai" && typeof m.fields?.topic === "string" && m.fields.topic) aiReason = m.fields.topic;
        });
      }

      const summary = main ? one((await c.query(
        `SELECT summary, disposition, reason, fields, method, model, status, confirmed_by, confirmed_at, edited, generated_at
           FROM insight_summaries WHERE conversation_id = $1`, [main.id])).rows) : null;
      if (summary) {
        summary.summary = call.summary;
        summary.disposition = call.disposition;
      }
      const insights = main ? one((await c.query(
        `SELECT customer_talk_ms::float8 AS customer_talk_ms, agent_talk_ms::float8 AS agent_talk_ms, silence_ms::float8 AS silence_ms,
                overtalk_ms::float8 AS overtalk_ms, longest_silence_ms::float8 AS longest_silence_ms,
                longest_agent_monologue_ms::float8 AS longest_agent_monologue_ms, agent_talk_ratio, interruptions, reason, topics,
                ${actionItemsSql("i")} AS action_items, tracker_hits, method, model, computed_at
           FROM insight_call_insights i WHERE conversation_id = $1`, [main.id])).rows) : null;

      // Every score of the call's parts, newest first, with the scorecard's own labels for each answer.
      const evals = convs.length ? (await c.query<{
        reviewer_note:string|null; id: string; conversation_id: string; scorecard_name: string; scorecard_version: number; status: string; evaluator: string; score_pct: number;
        passed: boolean; auto_fail: boolean; needs_review: boolean; answers: unknown; overrides: unknown; sections: unknown; evaluated_at: Date;
        ai_agent_id: string | null; definition: { pass_pct?: number; sections?: Array<{ id: string; name: string; criteria?: Array<{ id: string; label: string; weight?:number;scale_max?:number;na_allowed?:boolean; auto_fail?: boolean }> }> } | null;
      }>(`SELECT e.id, e.conversation_id, s.name AS scorecard_name, e.scorecard_version, e.status, e.evaluator, e.score_pct, e.passed, e.auto_fail,
                 e.needs_review, e.answers, e.overrides, e.sections, e.evaluated_at, e.ai_agent_id, v.definition,(SELECT x.comment FROM insight_evaluation_events x WHERE x.evaluation_id=e.id AND x.kind IN ('reviewed','resolved') AND x.comment IS NOT NULL ORDER BY x.created_at DESC LIMIT 1) AS reviewer_note
            FROM insight_evaluations e
            JOIN insight_scorecards s ON s.id = e.scorecard_id
            LEFT JOIN insight_scorecard_versions v ON v.scorecard_id = e.scorecard_id AND v.version = e.scorecard_version
           WHERE e.conversation_id = ANY ($1::uuid[]) ORDER BY e.evaluated_at DESC`, [convs.map((v) => v.id)])).rows : [];
      const quality = evals.map((e) => {
        const label = new Map<string, { label: string; section: string; weight?:number;scale_max?:number;na_allowed?:boolean; auto_fail: boolean }>();
        for (const s of e.definition?.sections ?? []) for (const k of s.criteria ?? []) label.set(k.id, { weight:k.weight,scale_max:k.scale_max,na_allowed:k.na_allowed,label: k.label, section: s.name, auto_fail: !!k.auto_fail });
        const over = new Map((Array.isArray(e.overrides) ? e.overrides as Array<{ criterion_id: string }> : []).map((o) => [o.criterion_id, o]));
        const answers: Array<Record<string,unknown>> = (Array.isArray(e.answers) ? e.answers as Array<Record<string, unknown>> : []).map((a) => {
          const o = over.get(String(a.criterion_id)) as Record<string, unknown> | undefined;
          const meta = label.get(String(a.criterion_id));
          return { ...a, ...(o ? { ...o, source: "human" } : {}), weight:meta?.weight,scale_max:meta?.scale_max,na_allowed:meta?.na_allowed,label: meta?.label ?? String(a.criterion_id), section: meta?.section ?? null, auto_fail: meta?.auto_fail ?? false };
        });
        return {
          id: e.id, part: convs.find((v) => v.id === e.conversation_id)?.call_id === callId ? "person" as const : "ai" as const,
          reviewer_note:e.reviewer_note,incomplete:answers.some(a=>a.source==="missing") || !answers.some(a=>a.score!=null),scorecard_name: e.scorecard_name, status: e.status, evaluator: e.evaluator, score_pct: Math.round(e.score_pct * 10) / 10,
          pass_pct: e.definition?.pass_pct ?? null, passed: e.passed, auto_fail: e.auto_fail, needs_review: e.needs_review,
          sections: Array.isArray(e.sections) ? e.sections : [], answers, evaluated_at: e.evaluated_at.toISOString(),
        };
      });

      // What happened, in order.
      const steps: CiStep[] = [];
      const push = (s: CiStep) => steps.push(s);
      const who = call.customer.name ?? call.customer.number ?? "Unknown";
      push({ kind: "start", at: call.started_at, seconds: null, tone: "neutral",
        title: call.direction === "inbound" ? "Call arrived" : call.direction === "outbound" ? "Call placed" : "Internal call started",
        detail: call.direction === "inbound" ? `${who} called ${call.to.number ?? "the company"}`
          : `${call.from.name ?? call.from.number ?? "Someone"} called ${call.direction === "outbound" ? who : call.to.name ?? call.to.number ?? ""}`.trim() });
      if (ai) {
        const outcome = ai.outcome === "contained" ? "Resolved without a person" : ai.outcome === "handoff"
          ? `Handed to a person${ai.handoff_reason ? `: ${HANDOFF[ai.handoff_reason] ?? ai.handoff_reason.replace(/_/g, " ")}` : ""}`
          : ai.outcome === "abandoned" ? "The caller left" : ai.outcome ? ai.outcome.replace(/_/g, " ") : null;
        push({ kind: "ai", at: ai.started_at.toISOString(), seconds: ai.duration_sec === null ? secs(ai.started_at, ai.ended_at) : Math.round(ai.duration_sec), tone: "ai",
          title: `AI agent ${ai.agent_name ?? ""} answered`.replace(/\s+/g, " ").trim(),
          detail: [aiReason ? `Reason: ${aiReason}` : null, outcome].filter(Boolean).join(" · ") || null });
      }
      for (const l of legs) {
        const left = l.outcome === "abandoned";
        push({ kind: "queue", at: l.leg_started_at.toISOString(), seconds: l.wait_seconds === null ? null : Math.round(l.wait_seconds), tone: left ? "danger" : l.within_sla === false ? "warning" : "info",
          title: `Waited in ${l.queue_name ?? "a queue"}`,
          detail: left ? "The caller hung up before an agent answered"
            : l.within_sla === null ? null : l.within_sla ? `Answered within the ${l.sla_seconds ?? ""} second goal`.replace("  ", " ") : `Answered after the ${l.sla_seconds ?? ""} second goal`.replace("  ", " ") });
        for (const f of offers.filter((x) => x.offered_at >= l.leg_started_at && (!l.ended_at || x.offered_at <= l.ended_at) && x.result !== "answered" && x.extension)) {
          push({ kind: "ring", at: f.offered_at.toISOString(), seconds: null, tone: "warning", title: `Rang ${f.name ?? `extension ${f.extension}`}`,
            detail: f.cause === "no_answer" ? "Did not pick up" : f.cause ? f.cause.replace(/_/g, " ") : f.result });
        }
      }
      if (call.agent && row.answered_at) {
        push({ kind: "talk", at: row.answered_at.toISOString(), seconds: call.talk_seconds, tone: "success",
          title: `${call.agent.name ?? `Extension ${call.agent.extension}`} answered`, detail: call.queue?.name ? `From ${call.queue.name}` : null });
      } else if (!ai && call.outcome === "answered" && row.answered_at) {
        push({ kind: "talk", at: row.answered_at.toISOString(), seconds: call.talk_seconds, tone: "success", title: "Answered", detail: null });
      }
      if (survey) {
        push({ kind: "survey", at: survey.started_at.toISOString(), seconds: secs(survey.started_at, survey.ended_at), tone: "info", title: "Satisfaction survey",
          detail: call.csat ? `The customer answered ${call.csat} out of 5` : survey.status === "completed" ? "Completed" : "Not finished" });
      }
      if (call.ended_at) {
        push({ kind: "end", at: call.ended_at, seconds: null, tone: call.outcome === "abandoned" || call.outcome === "missed" || call.outcome === "failed" ? "danger" : "neutral",
          title: "Call ended", detail: { answered: null, resolved_by_ai: null, menu_only: "The caller reached the phone menu only", abandoned: "The caller hung up while waiting", missed: "Nobody answered",
            no_answer: "The other side did not pick up", busy: "The line was busy", failed: "The call could not be connected" }[call.outcome] });
      }
      steps.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === "end" ? 1 : b.kind === "end" ? -1 : 0));

      // The customer: their profile and their other calls (within what this reviewer may see).
      let customer: CiCustomer | null = null;
      const number = call.direction === "internal" ? null : call.customer.number;
      if (number && /^\+?\d{6,16}$/.test(number)) {
        const prof = call.customer.id ? one((await c.query<{ language: string | null; created_at: Date; identities: Array<{ kind: string; value: string }> | null }>(
          `SELECT cu.language, cu.created_at,
                  (SELECT jsonb_agg(jsonb_build_object('kind', i.kind, 'value', i.value) ORDER BY i.kind DESC, i.value)
                     FROM chn_customer_identities i WHERE i.customer_id = cu.id AND i.kind IN ('phone', 'email')) AS identities
             FROM chn_customers cu WHERE cu.id = $1`, [call.customer.id])).rows) : null;
        const theirs = "(c.caller_id_number = $1 OR c.destination_number = $1)";
        const tot = one((await c.query<{ calls: number; calls_90d: number; first_call_at: Date | null; csat: number | null; answers: number }>(
          `WITH mine AS MATERIALIZED (SELECT c.call_uuid, c.start_stamp FROM cdrs c WHERE ${theirs})
           SELECT count(*)::int AS calls, count(*) FILTER (WHERE start_stamp > now() - interval '90 days')::int AS calls_90d,
                  min(start_stamp) AS first_call_at,
                  (SELECT round(avg((a->>'value')::int)::numeric, 1)::float8 FROM mine m JOIN csat_responses cs ON cs.call_id = m.call_uuid,
                          jsonb_array_elements(cs.answers) a WHERE a->>'tag' = 'csat' AND a->>'value' ~ '^[1-5]$') AS csat,
                  (SELECT count(*)::int FROM mine m JOIN csat_responses cs ON cs.call_id = m.call_uuid,
                          jsonb_array_elements(cs.answers) a WHERE a->>'tag' = 'csat' AND a->>'value' ~ '^[1-5]$') AS answers
             FROM mine`, [number])).rows);
        const others = (await c.query<Row>(named(`SELECT z.* FROM (${callsSql([theirs, "c.call_uuid <> $2::uuid"], "ORDER BY c.id DESC LIMIT 8")}) z`), [number, callId])).rows
          .filter((x) => !scope || (x.queue_id && scope.queueIds.has(x.queue_id)) || (x.agent_ext && scope.extensions.has(x.agent_ext)));
        customer = {
          id: call.customer.id, name: call.customer.name, number, language: prof?.language || null, since: prof?.created_at.toISOString() ?? null,
          identities: prof?.identities ?? [{ kind: "phone", value: number }],
          calls: tot?.calls ?? 0, calls_90d: tot?.calls_90d ?? 0, first_call_at: tot?.first_call_at?.toISOString() ?? null,
          csat: { average: tot?.csat ?? null, answers: tot?.answers ?? 0 },
          other_calls: others.map((x) => toItem(x, 160)),
        };
      }

      return {
        call,
        can_analyse: tid===process.env.RECORDING_AI_TENANT && principal.roles.includes("tenant_admin") && row.indexed && !ai,
        customer,
        ai_session: ai && {
          agent_id: ai.agent_id, agent_name: ai.agent_name, intent: aiReason, outcome: ai.outcome, handoff_reason: ai.handoff_reason,
          handoff_queue: ai.handoff_queue, turns: ai.turns, tools_called: ai.tools_called, interruptions: ai.barge_ins,
          languages: ai.languages_used ?? [], seconds: ai.duration_sec === null ? null : Math.round(ai.duration_sec),
        },
        steps,
        parts,
        summary,
        insights,
        quality,
        line: { trunk, codec: row.read_codec, mos: row.mos, jitter_ms: row.jitter_ms, loss_pct: row.loss_pct, hangup_cause: row.hangup_cause, call_class: row.call_class },
        recording: { available: row.recorded, cdr_id: String(row.id), offset_ms: person ? Math.max(0, person.started_at.getTime() - t0) : 0 },
      };
    });
  });
}
