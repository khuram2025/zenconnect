-- 108: how long each store keeps customer data (build plan P6-06, ADR 0034 section 6).
--
-- Some stores already age data out with their own setting: transcripts and AI results (conv-intel
-- retention_days), reports (reporting retention_days), recordings (recording policy) and voicemail (057). This
-- migration adds the stores that kept everything forever:
--   messages          closed chats, WhatsApp, SMS and e-mail conversations with their messages and attachments,
--                     and reminders that are no longer scheduled: deleted
--   call_records      call records, billing rows, queue contacts and post-call surveys: the caller's number is
--                     masked (last six digits) and the caller's name removed, so counts and costs stay right
--   campaign_records  finished campaign numbers (done, blocked, cancelled) with their attempts: deleted
--   callback_requests finished public API callback requests: deleted
-- Each company sets days per store (NULL = keep, the default) and a mode: 'report' counts what would go and
-- changes nothing (the default), 'apply' does it. Nothing is ever removed until a company admin chooses 'apply'.
-- The periods themselves are the company's (and its lawyers') decision. Do-not-call and block lists, the audit
-- log and the privacy request log are never aged out here.
--
-- privacy_retention_run(store, days, apply) runs as zen_definer inside the company in app.tenant_id only (the
-- 104 privacy_erase policies), and web-admin records every run in privacy_retention_runs.

CREATE TABLE privacy_retention (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  store       text NOT NULL CHECK (store IN ('messages', 'call_records', 'campaign_records', 'callback_requests')),
  days        integer CHECK (days IS NULL OR days BETWEEN 30 AND 3660),
  mode        text NOT NULL DEFAULT 'report' CHECK (mode IN ('report', 'apply')),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, store)
);
ALTER TABLE privacy_retention ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_retention FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_retention FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON privacy_retention TO zen_app;

CREATE TABLE privacy_retention_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  store        text NOT NULL,
  mode         text NOT NULL CHECK (mode IN ('report', 'apply')),
  days         integer NOT NULL,
  cutoff       timestamptz NOT NULL,
  counts       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(counts) = 'object'),
  trigger      text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  requested_by uuid,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  error        text CHECK (length(error) <= 500)
);
CREATE INDEX privacy_retention_runs_recent_idx ON privacy_retention_runs (tenant_id, started_at DESC);
ALTER TABLE privacy_retention_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy_retention_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_retention_runs FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON privacy_retention_runs TO zen_app;

-- The daily job finds the companies that set a period (ids only).
CREATE FUNCTION privacy_retention_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT DISTINCT r.tenant_id FROM public.privacy_retention r WHERE r.days IS NOT NULL
$$;
ALTER FUNCTION privacy_retention_tenants() OWNER TO zen_definer;
CREATE POLICY retention_tenants ON privacy_retention FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, days) ON privacy_retention TO zen_definer;
REVOKE ALL ON FUNCTION privacy_retention_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_retention_tenants() TO zen_app;

-- What the function below needs beyond 104 and 105, still only inside app.tenant_id (the privacy_erase policies).
-- 104 already lets it delete dialer_records and api_callback_requests.
GRANT DELETE ON chn_conversations TO zen_definer;
GRANT SELECT (id, tenant_id, status, updated_at) ON chn_reminders TO zen_definer;

-- Count (p_apply false) or carry out (true) one store's retention in the current company.
-- Returns {"<what>": n, ...}. Rows older than now() - p_days.
CREATE FUNCTION privacy_retention_run(p_store text, p_days integer, p_apply boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  tid    uuid := app_current_tenant();
  cutoff timestamptz;
  n      integer;
  res    jsonb := '{}';
BEGIN
  IF tid IS NULL THEN
    RAISE EXCEPTION 'privacy_retention_run needs app.tenant_id' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days < 30 OR p_days > 3660 THEN
    RAISE EXCEPTION 'days must be 30-3660' USING ERRCODE = '22023';
  END IF;
  cutoff := now() - make_interval(days => p_days);

  IF p_store = 'messages' THEN
    IF p_apply THEN
      DELETE FROM chn_conversations c WHERE c.tenant_id = tid AND c.status = 'closed' AND coalesce(c.closed_at, c.updated_at) < cutoff;
    ELSE
      SELECT count(*) INTO n FROM chn_conversations c WHERE c.tenant_id = tid AND c.status = 'closed' AND coalesce(c.closed_at, c.updated_at) < cutoff;
    END IF;
    IF p_apply THEN GET DIAGNOSTICS n = ROW_COUNT; END IF;
    res := res || jsonb_build_object('conversations', n);
    IF p_apply THEN
      DELETE FROM chn_reminders r WHERE r.tenant_id = tid AND r.status <> 'scheduled' AND r.updated_at < cutoff;
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM chn_reminders r WHERE r.tenant_id = tid AND r.status <> 'scheduled' AND r.updated_at < cutoff;
    END IF;
    res := res || jsonb_build_object('reminders', n);

  ELSIF p_store = 'call_records' THEN
    -- Only numbers that are still whole (7+ digits, not masked yet); extensions and short codes stay.
    IF p_apply THEN
      UPDATE cdrs d SET
        caller_id_number   = CASE WHEN privacy_phone_tail(d.caller_id_number) IS NOT NULL AND strpos(d.caller_id_number, '*') = 0 THEN privacy_mask_number(d.caller_id_number) ELSE d.caller_id_number END,
        destination_number = CASE WHEN privacy_phone_tail(d.destination_number) IS NOT NULL AND strpos(d.destination_number, '*') = 0 THEN privacy_mask_number(d.destination_number) ELSE d.destination_number END,
        dialed_e164        = CASE WHEN privacy_phone_tail(d.dialed_e164) IS NOT NULL AND strpos(d.dialed_e164, '*') = 0 THEN privacy_mask_number(d.dialed_e164) ELSE d.dialed_e164 END
      WHERE d.tenant_id = tid AND d.start_stamp < cutoff AND (
        (privacy_phone_tail(d.caller_id_number) IS NOT NULL AND strpos(d.caller_id_number, '*') = 0)
        OR (privacy_phone_tail(d.destination_number) IS NOT NULL AND strpos(d.destination_number, '*') = 0)
        OR (privacy_phone_tail(d.dialed_e164) IS NOT NULL AND strpos(d.dialed_e164, '*') = 0));
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM cdrs d WHERE d.tenant_id = tid AND d.start_stamp < cutoff AND (
        (privacy_phone_tail(d.caller_id_number) IS NOT NULL AND strpos(d.caller_id_number, '*') = 0)
        OR (privacy_phone_tail(d.destination_number) IS NOT NULL AND strpos(d.destination_number, '*') = 0)
        OR (privacy_phone_tail(d.dialed_e164) IS NOT NULL AND strpos(d.dialed_e164, '*') = 0));
    END IF;
    res := res || jsonb_build_object('call_records', n);
    IF p_apply THEN
      UPDATE call_charges c SET dialed_e164 = privacy_mask_number(c.dialed_e164)
      WHERE c.tenant_id = tid AND c.start_stamp < cutoff AND privacy_phone_tail(c.dialed_e164) IS NOT NULL AND strpos(c.dialed_e164, '*') = 0;
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM call_charges c
      WHERE c.tenant_id = tid AND c.start_stamp < cutoff AND privacy_phone_tail(c.dialed_e164) IS NOT NULL AND strpos(c.dialed_e164, '*') = 0;
    END IF;
    res := res || jsonb_build_object('billing_rows', n);
    IF p_apply THEN
      UPDATE acd_contacts a SET caller_number = CASE WHEN privacy_phone_tail(a.caller_number) IS NOT NULL THEN privacy_mask_number(a.caller_number) ELSE a.caller_number END,
        caller_name = NULL
      WHERE a.tenant_id = tid AND a.status = 'ended' AND a.enqueued_at < cutoff
        AND ((privacy_phone_tail(a.caller_number) IS NOT NULL AND strpos(a.caller_number, '*') = 0) OR a.caller_name IS NOT NULL);
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM acd_contacts a WHERE a.tenant_id = tid AND a.status = 'ended' AND a.enqueued_at < cutoff
        AND ((privacy_phone_tail(a.caller_number) IS NOT NULL AND strpos(a.caller_number, '*') = 0) OR a.caller_name IS NOT NULL);
    END IF;
    res := res || jsonb_build_object('queue_contacts', n);
    IF p_apply THEN
      UPDATE csat_responses s SET caller_number = privacy_mask_number(s.caller_number)
      WHERE s.tenant_id = tid AND s.started_at < cutoff AND privacy_phone_tail(s.caller_number) IS NOT NULL AND strpos(s.caller_number, '*') = 0;
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM csat_responses s
      WHERE s.tenant_id = tid AND s.started_at < cutoff AND privacy_phone_tail(s.caller_number) IS NOT NULL AND strpos(s.caller_number, '*') = 0;
    END IF;
    res := res || jsonb_build_object('call_surveys', n);

  ELSIF p_store = 'campaign_records' THEN
    IF p_apply THEN
      DELETE FROM dialer_records r WHERE r.tenant_id = tid AND r.status IN ('done', 'blocked', 'cancelled') AND r.updated_at < cutoff;
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM dialer_records r WHERE r.tenant_id = tid AND r.status IN ('done', 'blocked', 'cancelled') AND r.updated_at < cutoff;
    END IF;
    res := res || jsonb_build_object('campaign_records', n);

  ELSIF p_store = 'callback_requests' THEN
    IF p_apply THEN
      DELETE FROM api_callback_requests r WHERE r.tenant_id = tid AND r.status IN ('cancelled', 'completed') AND r.updated_at < cutoff;
      GET DIAGNOSTICS n = ROW_COUNT;
    ELSE
      SELECT count(*) INTO n FROM api_callback_requests r WHERE r.tenant_id = tid AND r.status IN ('cancelled', 'completed') AND r.updated_at < cutoff;
    END IF;
    res := res || jsonb_build_object('callback_requests', n);

  ELSE
    RAISE EXCEPTION 'unknown store %', p_store USING ERRCODE = '22023';
  END IF;
  RETURN res;
END $$;
ALTER FUNCTION privacy_retention_run(text, integer, boolean) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION privacy_retention_run(text, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION privacy_retention_run(text, integer, boolean) TO zen_app;
