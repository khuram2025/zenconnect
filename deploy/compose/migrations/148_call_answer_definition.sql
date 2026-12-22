-- 148: one definition of an answered call, and one company time zone.
--
-- Answered. FreeSWITCH "answers" a call as soon as a phone menu, a closed message, voicemail or queue music plays,
-- so cdrs.answer_stamp says that the line was picked up, not that someone took the call. rpt_call_outcome() (062,
-- 098) already told queue hang-ups apart, but still counted a caller who only heard the menu as answered, and
-- some screens counted answer_stamp itself. From now on every screen and report uses rpt_call_outcome().answered:
--
--   A call is answered when a person took it (an extension or an agent, or the other party of a call we placed)
--   or an AI agent took it.
--
-- Not answered: hanging up in a queue (as before), a caller who only reached the phone menu or a recorded
-- message, and an outside caller sent straight to a mailbox. (A mailbox reached after a phone rang ends in the
-- routing step zxd_<n>, which a call forwarded outside also does. The call facts cannot tell the two apart, so
-- those still count as answered.) rpt_call_menu_only() marks the menu calls, which are
-- counted on their own: they are neither answered nor missed, and answer rates leave them out.
--
-- Time zone. rpt_company_zone() is the zone the company configured: the reports time zone when it was chosen,
-- else the zone of its business hours, else NULL (the screens then use the viewer's own zone).
--
-- Owner: reporting and web-admin.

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
  ), taken AS (
    SELECT a.*,
      CASE WHEN p_answer IS NULL THEN false
           WHEN who IS NOT NULL OR agent_at IS NOT NULL THEN true
           WHEN queued THEN false
           -- The call ended in the menu or on a recorded message: only an AI agent can have taken it (148).
           WHEN p_raw ~ '^zc_(ivr($|_)|play$)' THEN EXISTS (SELECT 1 FROM public.rpt_ai_sessions s
                                                             WHERE s.tenant_id=p_tid AND s.call_id=p_call)
           -- An outside caller sent to a mailbox: the voicemail answered, nobody else did (148).
           WHEN direction='inbound' AND p_raw ~ '^\*99[0-9]+$' THEN false
           WHEN p_raw = 'zc_queue_unavailable' THEN false   -- only the "queue not available" message played
           ELSE true END AS took
    FROM parties a
  ), resolved AS (
    SELECT a.*,
      CASE WHEN agent_at IS NOT NULL THEN agent_at
           WHEN routed AND who IS NOT NULL AND bridge_extension=who AND bridge_at BETWEEN p_answer AND p_end THEN bridge_at
           WHEN queued OR (routed AND who IS NOT NULL AND reported IS NULL) THEN NULL
           WHEN NOT took THEN NULL
           ELSE p_answer END AS stamp
    FROM taken a
  )
  SELECT CASE WHEN p_raw ~ '^(zc_|zxd_[0-9]+$|zx_cause$)' OR (queued AND direction='internal' AND overflow=p_raw)
               THEN coalesce(nullif(dialled,''),p_raw) ELSE p_raw END,
         who, qid, took,
         stamp,
         CASE WHEN stamp IS NULL THEN 0
              WHEN stamp=p_answer THEN p_bill
              ELSE greatest(0,extract(epoch FROM p_end-stamp))::integer END
  FROM resolved
$$;
REVOKE ALL ON FUNCTION rpt_call_outcome(uuid,text,text,text,timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_call_outcome(uuid,text,text,text,timestamptz,timestamptz,integer) TO zen_app, zen_report_reader;

-- True when the caller reached the phone menu (or a recorded message, such as the closed message) and nothing
-- else: no queue, no person, no AI agent. p_answered and p_queue are rpt_call_outcome()'s.
CREATE FUNCTION rpt_call_menu_only(p_raw text, p_answer timestamptz, p_answered boolean, p_queue uuid)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT p_answer IS NOT NULL AND p_answered IS NOT TRUE AND p_queue IS NULL
     AND coalesce(p_raw ~ '^zc_(ivr($|_)|play$)', false)
$$;
REVOKE ALL ON FUNCTION rpt_call_menu_only(text,timestamptz,boolean,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_call_menu_only(text,timestamptz,boolean,uuid) TO zen_app, zen_report_reader;

-- An AI session now decides whether a call was answered, so a late one must drop the stored outcome (109).
CREATE TRIGGER rpt_call_outcome_forget AFTER INSERT OR UPDATE OR DELETE ON rpt_ai_sessions
  FOR EACH ROW EXECUTE FUNCTION rpt_call_outcome_forget('call_id');

-- Stored outcomes were worked out with the old rule. They are only a cache: reports work calls out on the fly
-- until reporting has stored them again.
TRUNCATE rpt_call_outcomes;

-- The time zone the company configured, or NULL. 'UTC' in rpt_settings is the untouched default, so it counts
-- only when the business hours name no other zone.
CREATE FUNCTION rpt_company_zone(p_tid uuid) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_catalog AS $$
  SELECT coalesce((SELECT nullif(nullif(btrim(s.time_zone), ''), 'UTC') FROM public.rpt_settings s WHERE s.tenant_id = p_tid),
                  (SELECT oh.tz FROM public.rpt_office_hours(p_tid) oh LIMIT 1))
$$;
REVOKE ALL ON FUNCTION rpt_company_zone(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rpt_company_zone(uuid) TO zen_app;
