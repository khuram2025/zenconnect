-- 054: post-call CSAT surveys run by IVR flows (044 IVR numbers), answers kept on the appliance.
-- Contract: docs/csat-and-cdr-export.md. Owners: ivr-studio (survey settings API), pbx-control (records answers
-- while the flow runs, as zen_pbx_provisioner through the definer functions below), pbx-provisioner (renders
-- the optional non-numeric transfer alias, e.g. "calleva"), services/call-export (optional webhook, off).
--
-- Opt-in: nothing is stored for a flow until a csat_surveys row for it has enabled = true. Answers never
-- leave the appliance unless webhook_enabled is also set AND the call-export worker is switched on with
-- the URL on its allow-list (both default off).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 004, 008, 013 and 044.

DO $$
BEGIN
  -- owns the definer functions and the outbox trigger (no login, no BYPASSRLS)
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_csat') THEN
    CREATE ROLE zen_csat NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  -- the optional export worker (services/call-export). Created without a password: it cannot log in until
  -- an administrator sets one (ALTER ROLE zen_call_export PASSWORD ...), part of switching exports on.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_call_export') THEN
    CREATE ROLE zen_call_export LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO zen_call_export', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO zen_csat, zen_call_export;

-- --------------------------------------------------------------------------- shape checks
-- questions: [{node, tag}] (0-10). Empty = every collect_dtmf node of the flow is a question, tagged with
-- its save_as (else its node id).
CREATE FUNCTION csat_questions_ok(q jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT jsonb_typeof(q) = 'array' AND jsonb_array_length(q) <= 10
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(q) e
        WHERE jsonb_typeof(e) <> 'object'
           OR coalesce(e ->> 'node', '') !~ '^[A-Za-z0-9_.:-]{1,64}$'
           OR coalesce(e ->> 'tag', '') !~ '^[a-z][a-z0-9_]{0,31}$'
           OR (SELECT count(*) FROM jsonb_object_keys(e)) <> 2)
     AND (SELECT count(DISTINCT e ->> 'tag') = count(*) AND count(DISTINCT e ->> 'node') = count(*)
            FROM jsonb_array_elements(q) e)
$$;

-- answers: [{tag, value}] (0-20), tags unique, value = the keys pressed (digits, * or #, 1-16)
CREATE FUNCTION csat_answers_ok(a jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT jsonb_typeof(a) = 'array' AND jsonb_array_length(a) <= 20
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(a) e
        WHERE jsonb_typeof(e) <> 'object'
           OR coalesce(e ->> 'tag', '') !~ '^[a-z][a-z0-9_]{0,31}$'
           OR jsonb_typeof(e -> 'value') IS DISTINCT FROM 'string'
           OR (e ->> 'value') !~ '^[0-9*#]{1,16}$'
           OR (SELECT count(*) FROM jsonb_object_keys(e)) <> 2)
     AND (SELECT count(DISTINCT e ->> 'tag') = count(*) FROM jsonb_array_elements(a) e)
$$;

-- --------------------------------------------------------------------------- settings (one row per survey flow)
CREATE TABLE csat_surveys (
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  flow_id          uuid NOT NULL,
  enabled          boolean NOT NULL DEFAULT false,
  campaign_slug    text NOT NULL DEFAULT 'post-call-csat' CHECK (campaign_slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- optional internal transfer target that is not a number (agents transfer callers to it); starts with a
  -- letter, so it can never shadow an extension, queue or IVR number; zc_/zen_ are the dial plan's own names
  transfer_alias   text CHECK (transfer_alias ~ '^[a-z][a-z0-9_.-]{1,31}$' AND transfer_alias !~ '^(zc_|zen_)'),
  questions        jsonb NOT NULL DEFAULT '[]' CHECK (csat_questions_ok(questions)),
  -- keep surveys the caller did not finish (with the answers given so far)
  store_abandoned  boolean NOT NULL DEFAULT true,
  -- optional push of each finished survey (call-export worker); the URL must also be on the worker's allow-list
  webhook_enabled  boolean NOT NULL DEFAULT false,
  webhook_url      text CHECK (length(webhook_url) <= 500 AND webhook_url ~ '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[^[:space:]]*)?$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       text CHECK (length(updated_by) <= 200),
  PRIMARY KEY (tenant_id, flow_id),
  FOREIGN KEY (tenant_id, flow_id) REFERENCES ivr_flows (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, transfer_alias),
  CONSTRAINT csat_webhook_needs_url CHECK (NOT webhook_enabled OR webhook_url IS NOT NULL)
);

-- --------------------------------------------------------------------------- responses (one row per survey call)
CREATE TABLE csat_responses (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- no FK: answers outlive the flow and its survey settings
  flow_id                 uuid NOT NULL,
  flow_version            integer CHECK (flow_version > 0),
  campaign_slug           text NOT NULL CHECK (campaign_slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  call_id                 uuid NOT NULL,
  ivr_number              text CHECK (ivr_number ~ '^[0-9]{4}$'),
  transfer_alias          text CHECK (transfer_alias ~ '^[a-z][a-z0-9_.-]{1,31}$'),
  -- the customer: the caller of an inbound call, the called party of a call an agent placed
  caller_number           text CHECK (caller_number ~ '^\+?[0-9*#]{1,32}$'),
  -- the agent who sent the caller to the survey, when the phone system knows it
  transferring_extension  text CHECK (transferring_extension ~ '^[0-9]{3,6}$'),
  status                  text NOT NULL CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  -- finished: every question answered; caller_hangup; no_input / invalid: the last question was used up;
  -- transferred: the flow sent the call elsewhere; error; lost: the phone system restarted mid-survey
  end_reason              text CHECK (end_reason IN ('finished', 'caller_hangup', 'no_input', 'invalid', 'transferred', 'error', 'lost')),
  answers                 jsonb NOT NULL DEFAULT '[]' CHECK (csat_answers_ok(answers)),
  started_at              timestamptz NOT NULL,
  ended_at                timestamptz,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, call_id, flow_id),
  CHECK ((status = 'in_progress') = (ended_at IS NULL)),
  CHECK ((status = 'in_progress') = (end_reason IS NULL)),
  CHECK (status <> 'completed' OR end_reason = 'finished')
);
CREATE INDEX csat_responses_flow_idx ON csat_responses (tenant_id, flow_id, started_at DESC);
CREATE INDEX csat_responses_open_idx ON csat_responses (started_at) WHERE status = 'in_progress';

-- --------------------------------------------------------------------------- webhook outbox (empty unless switched on)
CREATE TABLE csat_webhook_outbox (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  response_id      uuid NOT NULL REFERENCES csat_responses (id) ON DELETE CASCADE,
  flow_id          uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- delivered, or given up after 10 attempts (gave_up_at), or dropped because the webhook was switched off
  delivered_at     timestamptz,
  gave_up_at       timestamptz,
  last_status      integer,
  last_error       text CHECK (length(last_error) <= 300),
  UNIQUE (response_id)
);
CREATE INDEX csat_webhook_outbox_due_idx ON csat_webhook_outbox (next_attempt_at)
  WHERE delivered_at IS NULL AND gave_up_at IS NULL;

-- --------------------------------------------------------------------------- RLS
ALTER TABLE csat_surveys ENABLE ROW LEVEL SECURITY;
ALTER TABLE csat_surveys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON csat_surveys FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY csat_all ON csat_surveys FOR SELECT TO zen_csat USING (true);
-- the dial plan renders transfer aliases of every company
CREATE POLICY pbx_provisioner_read ON csat_surveys FOR SELECT TO zen_pbx_provisioner USING (true);

ALTER TABLE csat_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE csat_responses FORCE ROW LEVEL SECURITY;
-- the console reads answers; only the phone system writes them (csat_record), so zen_app may only delete
CREATE POLICY tenant_isolation ON csat_responses FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY csat_all ON csat_responses FOR ALL TO zen_csat USING (true) WITH CHECK (true);

ALTER TABLE csat_webhook_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE csat_webhook_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON csat_webhook_outbox FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY csat_all ON csat_webhook_outbox FOR ALL TO zen_csat USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON csat_surveys TO zen_app;
GRANT SELECT, DELETE ON csat_responses TO zen_app;
GRANT SELECT ON csat_webhook_outbox TO zen_app;
GRANT SELECT ON csat_surveys TO zen_csat, zen_pbx_provisioner;
GRANT SELECT, INSERT, UPDATE, DELETE ON csat_responses, csat_webhook_outbox TO zen_csat;
GRANT SELECT (tenant_id, id, published_version) ON ivr_flows TO zen_csat;
DROP POLICY IF EXISTS csat_read ON ivr_flows;
CREATE POLICY csat_read ON ivr_flows FOR SELECT TO zen_csat USING (true);
GRANT SELECT (tenant_id, flow_id, campaign_slug, ivr_number, transfer_alias, transferring_extension, status, end_reason,
              answers, started_at, ended_at) ON csat_responses TO zen_report_reader;

-- --------------------------------------------------------------------------- the import / export document
-- One finished survey as the documented JSON (schema zenconnect.csat/v1). completed_at is set only for a
-- completed survey; ended_at is set for both completed and abandoned.
CREATE FUNCTION csat_export_doc(r csat_responses) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'schema', 'zenconnect.csat/v1',
    'id', r.id, 'tenant_id', r.tenant_id, 'campaign_slug', r.campaign_slug,
    'flow_id', r.flow_id, 'flow_version', r.flow_version, 'ivr_number', r.ivr_number,
    'transfer_alias', r.transfer_alias, 'call_id', r.call_id,
    'caller_number', r.caller_number, 'transferring_extension', r.transferring_extension,
    'status', r.status, 'end_reason', r.end_reason,
    'started_at', to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'completed_at', CASE WHEN r.status = 'completed' THEN to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'ended_at', to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'answers', r.answers)
$$;
GRANT EXECUTE ON FUNCTION csat_export_doc(csat_responses) TO zen_app, zen_csat;

-- finished surveys of the current company (RLS of the caller applies: security_invoker)
CREATE VIEW csat_responses_export WITH (security_invoker = true) AS
  SELECT r.tenant_id, r.flow_id, r.campaign_slug, r.started_at, r.ended_at, r.status, csat_export_doc(r) AS doc
    FROM csat_responses r
   WHERE r.status <> 'in_progress';
GRANT SELECT ON csat_responses_export TO zen_app;

-- --------------------------------------------------------------------------- phone system API (pbx-control)
-- The survey settings of a flow when its survey is switched on, else NULL (nothing is recorded then).
CREATE FUNCTION csat_survey_for(p_tenant uuid, p_flow uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object('flow_id', s.flow_id, 'campaign_slug', s.campaign_slug, 'transfer_alias', s.transfer_alias,
                            'questions', s.questions, 'store_abandoned', s.store_abandoned)
    FROM csat_surveys s
   WHERE s.tenant_id = p_tenant AND s.flow_id = p_flow AND s.enabled
$$;
ALTER FUNCTION csat_survey_for(uuid, uuid) OWNER TO zen_csat;
REVOKE ALL ON FUNCTION csat_survey_for(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION csat_survey_for(uuid, uuid) TO zen_pbx_provisioner;

-- Save one survey run (idempotent; called after each answer with status in_progress, and once at the end).
-- p_doc: {flow_version?, ivr_number?, transfer_alias?, caller_number?, transferring_extension?, status,
--         end_reason?, answers, started_at, ended_at?}
-- Returns stored | final_kept (already finished: a late or replayed write changes nothing) | disabled (no
-- switched-on survey for the flow: nothing stored) | dropped (abandoned and the survey keeps none).
-- Bad values raise check_violation / invalid_parameter_value (the caller logs and drops that run).
CREATE FUNCTION csat_record(p_tenant uuid, p_flow uuid, p_call uuid, p_doc jsonb) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  s csat_surveys;
  v_status text := p_doc ->> 'status';
  v_reason text := CASE WHEN p_doc ->> 'status' = 'in_progress' THEN NULL ELSE p_doc ->> 'end_reason' END;
  v_old text;
BEGIN
  IF jsonb_typeof(p_doc) IS DISTINCT FROM 'object' OR v_status NOT IN ('in_progress', 'completed', 'abandoned') THEN
    RAISE EXCEPTION 'csat_record: bad document' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO s FROM csat_surveys WHERE tenant_id = p_tenant AND flow_id = p_flow AND enabled;
  IF NOT FOUND THEN
    RETURN 'disabled';
  END IF;
  SELECT status INTO v_old FROM csat_responses WHERE tenant_id = p_tenant AND call_id = p_call AND flow_id = p_flow FOR UPDATE;
  IF v_old IN ('completed', 'abandoned') THEN
    RETURN 'final_kept';
  END IF;
  IF v_status = 'abandoned' AND NOT s.store_abandoned THEN
    DELETE FROM csat_responses WHERE tenant_id = p_tenant AND call_id = p_call AND flow_id = p_flow;
    RETURN 'dropped';
  END IF;
  INSERT INTO csat_responses AS r (tenant_id, flow_id, flow_version, campaign_slug, call_id, ivr_number, transfer_alias,
                                   caller_number, transferring_extension, status, end_reason, answers, started_at, ended_at)
  VALUES (p_tenant, p_flow, (p_doc ->> 'flow_version')::integer, s.campaign_slug, p_call,
          nullif(p_doc ->> 'ivr_number', ''), nullif(p_doc ->> 'transfer_alias', ''),
          left(nullif(p_doc ->> 'caller_number', ''), 32), nullif(p_doc ->> 'transferring_extension', ''),
          v_status, v_reason, coalesce(p_doc -> 'answers', '[]'::jsonb),
          coalesce((p_doc ->> 'started_at')::timestamptz, now()),
          CASE WHEN v_status = 'in_progress' THEN NULL ELSE coalesce((p_doc ->> 'ended_at')::timestamptz, now()) END)
  ON CONFLICT (tenant_id, call_id, flow_id) DO UPDATE
     SET flow_version = EXCLUDED.flow_version, ivr_number = EXCLUDED.ivr_number, transfer_alias = EXCLUDED.transfer_alias,
         caller_number = EXCLUDED.caller_number,
         transferring_extension = coalesce(EXCLUDED.transferring_extension, r.transferring_extension),
         status = EXCLUDED.status, end_reason = EXCLUDED.end_reason, answers = EXCLUDED.answers,
         ended_at = EXCLUDED.ended_at, updated_at = now();
  RETURN 'stored';
END $$;
ALTER FUNCTION csat_record(uuid, uuid, uuid, jsonb) OWNER TO zen_csat;
REVOKE ALL ON FUNCTION csat_record(uuid, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION csat_record(uuid, uuid, uuid, jsonb) TO zen_pbx_provisioner;

-- Surveys still in progress long after they started (the phone system restarted mid-call): abandoned with
-- end_reason lost, or deleted where the survey keeps no abandoned runs. Returns how many were closed.
CREATE FUNCTION csat_close_stale(p_older_than interval DEFAULT interval '30 minutes') RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n integer; d integer;
BEGIN
  DELETE FROM csat_responses r USING csat_surveys s
   WHERE r.status = 'in_progress' AND r.started_at < now() - p_older_than
     AND s.tenant_id = r.tenant_id AND s.flow_id = r.flow_id AND NOT s.store_abandoned;
  GET DIAGNOSTICS d = ROW_COUNT;
  UPDATE csat_responses SET status = 'abandoned', end_reason = 'lost', ended_at = now(), updated_at = now()
   WHERE status = 'in_progress' AND started_at < now() - p_older_than;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n + d;
END $$;
ALTER FUNCTION csat_close_stale(interval) OWNER TO zen_csat;
REVOKE ALL ON FUNCTION csat_close_stale(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION csat_close_stale(interval) TO zen_pbx_provisioner;

-- --------------------------------------------------------------------------- webhook outbox
-- A survey that just finished goes into the outbox only when its survey pushes to a webhook (default off).
CREATE FUNCTION csat_outbox_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status <> 'in_progress' AND (TG_OP = 'INSERT' OR OLD.status = 'in_progress')
     AND EXISTS (SELECT 1 FROM csat_surveys s WHERE s.tenant_id = NEW.tenant_id AND s.flow_id = NEW.flow_id
                                               AND s.enabled AND s.webhook_enabled) THEN
    INSERT INTO csat_webhook_outbox (tenant_id, response_id, flow_id) VALUES (NEW.tenant_id, NEW.id, NEW.flow_id)
    ON CONFLICT (response_id) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
ALTER FUNCTION csat_outbox_trigger() OWNER TO zen_csat;
CREATE TRIGGER csat_outbox AFTER INSERT OR UPDATE OF status ON csat_responses
  FOR EACH ROW EXECUTE FUNCTION csat_outbox_trigger();

-- Worker side (zen_call_export): claim due rows (leased for 60 s), then report each result.
-- The webhook switch and URL are read at claim time: switching the webhook off drops what is still queued.
CREATE FUNCTION csat_webhook_claim(p_limit integer DEFAULT 20)
RETURNS TABLE (outbox_id bigint, tenant_id uuid, url text, attempts integer, doc jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE csat_webhook_outbox o SET gave_up_at = now(), last_error = 'webhook switched off'
    FROM csat_webhook_outbox x
    LEFT JOIN csat_surveys s ON s.tenant_id = x.tenant_id AND s.flow_id = x.flow_id
   WHERE o.id = x.id AND o.delivered_at IS NULL AND o.gave_up_at IS NULL
     AND (s.flow_id IS NULL OR NOT s.enabled OR NOT s.webhook_enabled OR s.webhook_url IS NULL);
  RETURN QUERY
  WITH due AS (
    SELECT o.id FROM csat_webhook_outbox o
     WHERE o.delivered_at IS NULL AND o.gave_up_at IS NULL AND o.next_attempt_at <= now()
     ORDER BY o.next_attempt_at, o.id
     LIMIT greatest(1, least(p_limit, 200))
     FOR UPDATE SKIP LOCKED),
  leased AS (
    UPDATE csat_webhook_outbox o SET next_attempt_at = now() + interval '60 seconds', attempts = o.attempts + 1
      FROM due WHERE o.id = due.id
    RETURNING o.id, o.tenant_id, o.flow_id, o.response_id, o.attempts)
  SELECT l.id, l.tenant_id, s.webhook_url, l.attempts, csat_export_doc(r)
    FROM leased l
    JOIN csat_surveys s ON s.tenant_id = l.tenant_id AND s.flow_id = l.flow_id
    JOIN csat_responses r ON r.id = l.response_id
   ORDER BY l.id;
END $$;
ALTER FUNCTION csat_webhook_claim(integer) OWNER TO zen_csat;
REVOKE ALL ON FUNCTION csat_webhook_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION csat_webhook_claim(integer) TO zen_call_export;

-- ok: 2xx received. Otherwise retry with backoff (30 s, 1, 2, 4 ... min, at most 1 h); give up after 10 attempts.
CREATE FUNCTION csat_webhook_done(p_id bigint, p_ok boolean, p_status integer, p_error text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE csat_webhook_outbox
     SET delivered_at = CASE WHEN p_ok THEN now() END,
         gave_up_at = CASE WHEN NOT p_ok AND attempts >= 10 THEN now() END,
         next_attempt_at = now() + least(interval '1 hour', interval '30 seconds' * power(2, greatest(attempts - 1, 0))),
         last_status = p_status, last_error = left(p_error, 300)
   WHERE id = p_id AND delivered_at IS NULL AND gave_up_at IS NULL
$$;
ALTER FUNCTION csat_webhook_done(bigint, boolean, integer, text) OWNER TO zen_csat;
REVOKE ALL ON FUNCTION csat_webhook_done(bigint, boolean, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION csat_webhook_done(bigint, boolean, integer, text) TO zen_call_export;
