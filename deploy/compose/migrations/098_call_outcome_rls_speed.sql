-- 098: rpt_call_outcome() fast under row-level security.
-- The function (062) is a SQL function that Postgres inlines into each report query. Inlined, its look-ups
-- become r.call_id = c.call_uuid::text, and the uuid-to-text cast is not leakproof, so under the RLS policies
-- of rpt_calls and rpt_queue_legs (zen_report_reader, zen_app) the planner may not use the (tenant_id, call_id)
-- indexes and scans per call: "answered calls today" on the Northwind demo (381 calls) took 39.5 s as
-- zen_report_reader and hit the 15 s report timeout (0.18 s as superuser). A SET clause stops the inlining, so
-- p_call stays a plain parameter and the index is used: 0.13 s for today, 1.35 s for 7 days (8,356 calls).
-- Same body and result as 062.

CREATE OR REPLACE FUNCTION rpt_call_outcome(p_tid uuid, p_call text, p_raw text, p_caller text,
    p_answer timestamptz, p_end timestamptz, p_bill integer)
RETURNS TABLE (destination text, extension text, queue_id uuid, answered boolean,
               answered_at timestamptz, talk_seconds integer)
LANGUAGE sql STABLE SECURITY INVOKER PARALLEL SAFE SET search_path = public, pg_catalog AS $$
  WITH facts AS (
    SELECT r.direction, r.destination_number AS dialled, r.extensions, r.answered_by_extension AS reported,
           r.bridge_at, r.bridge_extension, coalesce(l.qid,r.queue_id) AS qid,
           l.agent, l.agent_at, l.overflow, l.queued,
           (p_raw ~ '^zc_ivr($|_)' OR l.queued IS TRUE) AS routed
    FROM (SELECT 1) seed
    LEFT JOIN public.rpt_calls r ON r.tenant_id=p_tid AND r.call_id=p_call
    LEFT JOIN LATERAL (
      SELECT true AS queued, min(v.answered_at) AS agent_at,
        (array_agg(v.extension ORDER BY v.answered_at,v.id) FILTER (WHERE v.answered_at IS NOT NULL))[1] AS agent,
        (array_agg(v.queue_id ORDER BY v.answered_at NULLS LAST,v.leg_started_at DESC,v.id DESC))[1] AS qid,
        (array_agg(v.overflow_target->>'value' ORDER BY v.leg_started_at DESC,v.id DESC)
          FILTER (WHERE v.outcome='overflowed' AND v.overflow_target->>'type'='extension'))[1] AS overflow
      FROM public.rpt_queue_legs v WHERE v.tenant_id=p_tid AND v.call_id=p_call HAVING count(*)>0
    ) l ON true
  ), parties AS (
    SELECT f.*,
      CASE WHEN p_answer IS NOT NULL THEN coalesce(agent,reported,
        CASE WHEN routed AND direction IN ('internal','inbound') THEN bridge_extension END,
        CASE WHEN overflow=p_raw AND overflow=ANY(extensions) THEN overflow END,
        -- Existing IVR events record the originator and bridged extensions. They
        -- do not preserve ordering. Do not infer an agent for abandoned queues.
        CASE WHEN NOT coalesce(queued,false) AND routed AND
          (direction='inbound' OR (direction='internal' AND p_caller=ANY(extensions))) THEN
          (SELECT min(e) FROM unnest(extensions) x(e)
             WHERE (direction='inbound' OR e<>p_caller) AND e ~ '^[0-9]{2,8}$'
             HAVING count(DISTINCT e)=1) END) END AS who
    FROM facts f
  ), resolved AS (
    SELECT a.*,
      CASE WHEN agent_at IS NOT NULL THEN agent_at
           WHEN routed AND who IS NOT NULL AND bridge_extension=who AND bridge_at BETWEEN p_answer AND p_end THEN bridge_at
           WHEN queued OR (routed AND who IS NOT NULL AND reported IS NULL) THEN NULL
           ELSE p_answer END AS stamp
    FROM parties a
  )
  SELECT CASE WHEN p_raw ~ '^(zc_|zxd_[0-9]+$|zx_cause$)' OR (queued AND direction='internal' AND overflow=p_raw)
               THEN coalesce(nullif(dialled,''),p_raw) ELSE p_raw END,
         who, qid, p_answer IS NOT NULL AND (queued IS NOT TRUE OR agent_at IS NOT NULL OR who IS NOT NULL),
         stamp,
         CASE WHEN stamp IS NULL THEN 0
              WHEN stamp=p_answer THEN p_bill
              ELSE greatest(0,extract(epoch FROM p_end-stamp))::integer END
  FROM resolved
$$;
REVOKE ALL ON FUNCTION rpt_call_outcome(uuid,text,text,text,timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_call_outcome(uuid,text,text,text,timestamptz,timestamptz,integer) TO zen_app, zen_report_reader;
