-- 055: optional 3CX-compatible CDR export over an Active Socket (27 comma-separated fields per call, the
-- appliance connects out to a CDR collector). Contract: docs/csat-and-cdr-export.md section 4.
-- Owners: this migration (outbox + facts), services/call-export (formats the line, sends it).
--
-- Disabled by default, two keys: a company's cdr_export_settings.enabled (default false, no row = off) AND
-- the call-export worker started with CALL_EXPORT_CDR_SOCKET=on and the collector host:port on its
-- allow-list. While a company's export is off, its calls never enter the outbox.
-- cdrs is not altered. The AFTER INSERT trigger never fails the CDR insert (errors are only warnings).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 006, 013, 028, 032, 044, 054.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_cdr_export') THEN
    CREATE ROLE zen_cdr_export NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO zen_cdr_export;

-- --------------------------------------------------------------------------- settings (one row per company)
CREATE TABLE cdr_export_settings (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  enabled           boolean NOT NULL DEFAULT false,
  format            text NOT NULL DEFAULT '3cx_active_socket_v1' CHECK (format IN ('3cx_active_socket_v1')),
  -- the collector the appliance connects to (Active Socket = 3CX acts as the TCP client)
  host              text CHECK (host ~ '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$' OR host ~ '^[0-9A-Fa-f:]{2,39}$'),
  port              integer CHECK (port BETWEEN 1 AND 65535),
  -- times in the line; NULL = the company's call time zone (tenant_call_settings), else UTC
  time_zone         text CHECK (time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$'),
  -- historyid as a plain number, or "Call <n>" as seen in some 3CX CDR samples
  historyid_prefix  text NOT NULL DEFAULT '' CHECK (historyid_prefix IN ('', 'Call ')),
  line_ending       text NOT NULL DEFAULT 'crlf' CHECK (line_ending IN ('crlf', 'lf')),
  -- extension-to-extension calls too (3CX writes them); false = only calls through a trunk
  include_internal  boolean NOT NULL DEFAULT true,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text CHECK (length(updated_by) <= 200),
  CONSTRAINT cdr_export_needs_target CHECK (NOT enabled OR (host IS NOT NULL AND port IS NOT NULL))
);

CREATE FUNCTION cdr_export_settings_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.time_zone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
    RAISE EXCEPTION 'unknown time zone %', NEW.time_zone USING ERRCODE = 'check_violation', CONSTRAINT = 'cdr_export_time_zone';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER cdr_export_settings_check BEFORE INSERT OR UPDATE ON cdr_export_settings
  FOR EACH ROW EXECUTE FUNCTION cdr_export_settings_check();

-- --------------------------------------------------------------------------- outbox (one row per exported call)
CREATE TABLE cdr_export_outbox (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  cdr_id           bigint NOT NULL UNIQUE,   -- cdrs.id (no FK: cdrs has no delete path to cascade from)
  created_at       timestamptz NOT NULL DEFAULT now(),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  gave_up_at       timestamptz,
  last_error       text CHECK (length(last_error) <= 300)
);
CREATE INDEX cdr_export_outbox_due_idx ON cdr_export_outbox (tenant_id, id) WHERE sent_at IS NULL AND gave_up_at IS NULL;

ALTER TABLE cdr_export_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdr_export_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cdr_export_settings FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY cdr_export_read ON cdr_export_settings FOR SELECT TO zen_cdr_export USING (true);

ALTER TABLE cdr_export_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdr_export_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cdr_export_outbox FOR SELECT USING (tenant_id = app_current_tenant());
CREATE POLICY cdr_export_all ON cdr_export_outbox FOR ALL TO zen_cdr_export USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON cdr_export_settings TO zen_app;
GRANT SELECT ON cdr_export_outbox TO zen_app;
GRANT SELECT ON cdr_export_settings TO zen_cdr_export;
GRANT SELECT, INSERT, UPDATE ON cdr_export_outbox TO zen_cdr_export;
-- facts for the line, read one company at a time under that company's RLS (app.tenant_id set per row)
GRANT SELECT ON cdrs, call_charges, rate_tables, rates, acd_contacts, acd_queues, ring_groups, ivr_numbers, sip_trunks,
                rpt_offers, tenant_call_settings TO zen_cdr_export;
GRANT SELECT (id, tenant_id, sip_subscriber_id) ON acd_agents TO zen_cdr_export;
GRANT SELECT (id, tenant_id, username, display_name) ON sip_subscribers TO zen_cdr_export;
-- csat_surveys (054): a transfer alias is shown as an IVR destination
GRANT SELECT ON csat_surveys TO zen_cdr_export;

-- --------------------------------------------------------------------------- enqueue (AFTER INSERT ON cdrs)
CREATE FUNCTION cdr_export_enqueue_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  BEGIN
    INSERT INTO cdr_export_outbox (tenant_id, cdr_id)
    SELECT NEW.tenant_id, NEW.id FROM cdr_export_settings s
     WHERE s.tenant_id = NEW.tenant_id AND s.enabled
       AND (s.include_internal OR coalesce(NEW.direction, 'internal') <> 'internal')
    ON CONFLICT (cdr_id) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cdr export enqueue failed for cdr %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END $$;
ALTER FUNCTION cdr_export_enqueue_trigger() OWNER TO zen_cdr_export;
CREATE TRIGGER cdr_export_enqueue AFTER INSERT ON cdrs FOR EACH ROW EXECUTE FUNCTION cdr_export_enqueue_trigger();

-- --------------------------------------------------------------------------- facts of one call
-- Everything services/call-export needs to write the 27 fields, as JSON. Runs inside the call's company
-- (the caller sets app.tenant_id). Kinds: extension | queue | ivr | ring_group | voicemail | conference |
-- park | external | other.
CREATE FUNCTION cdr_export_facts(c cdrs) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  cj jsonb := to_jsonb(c);   -- billing_code (049) is read from here when that migration is applied
  v_src text := coalesce(c.caller_extension, c.caller_id_number);
  v_dst text := c.destination_number;
  src_kind text; dst_kind text; src_name text; dst_name text;
  v_final_ext text; v_final_name text; v_trunk text; ch record; v_missed text[];
BEGIN
  -- source: an extension of this company, else the outside caller
  SELECT 'extension', s.display_name INTO src_kind, src_name FROM sip_subscribers s WHERE s.username = v_src;
  IF src_kind IS NULL THEN
    src_kind := 'external'; v_src := c.caller_id_number;
  END IF;
  -- destination
  IF c.direction = 'outbound' OR c.trunk_id IS NOT NULL AND c.direction IS DISTINCT FROM 'inbound' THEN
    dst_kind := 'external'; v_dst := coalesce(c.dialed_e164, c.destination_number);
  ELSIF EXISTS (SELECT 1 FROM sip_subscribers s WHERE s.username = v_dst) THEN
    SELECT 'extension', s.display_name INTO dst_kind, dst_name FROM sip_subscribers s WHERE s.username = v_dst;
  ELSIF EXISTS (SELECT 1 FROM ivr_numbers n WHERE n.number = v_dst) THEN
    SELECT 'ivr', n.name INTO dst_kind, dst_name FROM ivr_numbers n WHERE n.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM acd_queues q WHERE q.number = v_dst) THEN
    SELECT 'queue', coalesce(q.display_name, q.name) INTO dst_kind, dst_name FROM acd_queues q WHERE q.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM ring_groups g WHERE g.number = v_dst) THEN
    SELECT 'ring_group', g.name INTO dst_kind, dst_name FROM ring_groups g WHERE g.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM csat_surveys s WHERE s.transfer_alias = v_dst) THEN
    dst_kind := 'ivr'; dst_name := 'CSAT survey';
  ELSIF v_dst ~ '^80[0-9]{2}$' THEN
    dst_kind := 'queue';
  ELSIF v_dst ~ '^\*9[89]' THEN
    dst_kind := 'voicemail';
  ELSIF v_dst ~ '^30[0-9]{2}$' THEN
    dst_kind := 'conference';
  ELSIF v_dst ~ '^(\*70|70[0-9]{2})$' THEN
    dst_kind := 'park';
  ELSIF c.direction = 'inbound' THEN
    dst_kind := 'other';  -- a DID that went to a rule, an IVR by DID, a group...
  ELSE
    dst_kind := 'other';
  END IF;
  -- who finally talked: the ACD agent who answered this call, else the extension dialled when it answered
  SELECT s.username, s.display_name INTO v_final_ext, v_final_name
    FROM acd_contacts k JOIN acd_agents a ON a.id = k.agent_id JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
   WHERE k.call_id = c.call_uuid::text AND k.answered_at IS NOT NULL
   ORDER BY k.answered_at DESC LIMIT 1;
  IF v_final_ext IS NULL AND c.answer_stamp IS NOT NULL AND dst_kind = 'extension' THEN
    v_final_ext := v_dst; v_final_name := dst_name;
  END IF;
  -- agents offered the queue call who did not take it (rpt_offers, 013); answered_elsewhere = ring-all round lost
  SELECT array_agg(DISTINCT o.extension ORDER BY o.extension) INTO v_missed
    FROM rpt_offers o
   WHERE o.call_id = c.call_uuid::text AND o.result = 'failed' AND coalesce(o.cause, '') <> 'answered_elsewhere'
     AND o.extension IS NOT NULL;
  SELECT t.name INTO v_trunk FROM sip_trunks t WHERE t.id = c.trunk_id;
  SELECT cc.cost, cc.currency, cc.rate_prefix, r.per_minute, coalesce(r.description, rt.name) AS rate_name
    INTO ch
    FROM call_charges cc LEFT JOIN rates r ON r.id = cc.rate_id LEFT JOIN rate_tables rt ON rt.id = cc.rate_table_id
   WHERE cc.cdr_id = c.id;
  RETURN jsonb_build_object(
    'cdr_id', c.id, 'call_id', c.call_uuid, 'direction', c.direction,
    'start', c.start_stamp, 'answer', c.answer_stamp, 'end', c.end_stamp,
    'duration', c.duration, 'billsec', c.billsec, 'hangup_cause', c.hangup_cause, 'sip_code', c.sip_code,
    'route', c.route_tag,
    'from_no', v_src, 'from_kind', src_kind, 'from_name', src_name,
    'to_no', v_dst, 'to_kind', dst_kind, 'to_name', dst_name,
    'dial_no', coalesce(c.dialed_e164, c.destination_number),
    'final_ext', v_final_ext, 'final_name', v_final_name,
    'trunk_name', v_trunk,
    'billing_code', cj ->> 'billing_code',
    'bill_rate', ch.per_minute, 'bill_cost', ch.cost, 'bill_name', ch.rate_name, 'currency', ch.currency,
    'missed_queue_extensions', to_jsonb(coalesce(v_missed, '{}')));
END $$;
ALTER FUNCTION cdr_export_facts(cdrs) OWNER TO zen_cdr_export;
REVOKE ALL ON FUNCTION cdr_export_facts(cdrs) FROM PUBLIC;

-- --------------------------------------------------------------------------- worker side (zen_call_export)
-- Due calls, oldest first per company, leased for 60 s; settings are read at claim time, so switching a
-- company off stops its queue at once (rows stay, unsent). Every row carries the facts and the target.
CREATE FUNCTION cdr_export_claim(p_limit integer DEFAULT 100)
RETURNS TABLE (outbox_id bigint, tenant_id uuid, cdr_id bigint, attempts integer, settings jsonb, facts jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  prev text := current_setting('app.tenant_id', true);
  o record; c cdrs; s cdr_export_settings; tz text;
BEGIN
  FOR o IN
    WITH due AS (
      SELECT x.id FROM cdr_export_outbox x JOIN cdr_export_settings st ON st.tenant_id = x.tenant_id AND st.enabled
       WHERE x.sent_at IS NULL AND x.gave_up_at IS NULL AND x.next_attempt_at <= now()
       ORDER BY x.id LIMIT greatest(1, least(p_limit, 500))
       FOR UPDATE OF x SKIP LOCKED)
    UPDATE cdr_export_outbox x SET next_attempt_at = now() + interval '60 seconds', attempts = x.attempts + 1
      FROM due WHERE x.id = due.id
    RETURNING x.id, x.tenant_id, x.cdr_id, x.attempts
  LOOP
    PERFORM set_config('app.tenant_id', o.tenant_id::text, true);
    SELECT * INTO s FROM cdr_export_settings st WHERE st.tenant_id = o.tenant_id;
    SELECT * INTO c FROM cdrs WHERE id = o.cdr_id;
    IF NOT FOUND THEN
      UPDATE cdr_export_outbox SET gave_up_at = now(), last_error = 'cdr not found' WHERE id = o.id;
      CONTINUE;
    END IF;
    tz := coalesce(s.time_zone, (SELECT t.time_zone FROM tenant_call_settings t WHERE t.tenant_id = o.tenant_id), 'UTC');
    outbox_id := o.id; tenant_id := o.tenant_id; cdr_id := o.cdr_id; attempts := o.attempts;
    settings := jsonb_build_object('format', s.format, 'host', s.host, 'port', s.port, 'time_zone', tz,
                                   'historyid_prefix', s.historyid_prefix, 'line_ending', s.line_ending);
    facts := cdr_export_facts(c);
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(prev, ''), true);
END $$;
ALTER FUNCTION cdr_export_claim(integer) OWNER TO zen_cdr_export;
REVOKE ALL ON FUNCTION cdr_export_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cdr_export_claim(integer) TO zen_call_export;

-- sent: the collector took the line (TCP write completed). Otherwise retry with backoff (30 s doubling, at
-- most 15 min); give up after 50 attempts.
CREATE FUNCTION cdr_export_done(p_id bigint, p_sent boolean, p_error text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE cdr_export_outbox
     SET sent_at = CASE WHEN p_sent THEN now() END,
         gave_up_at = CASE WHEN NOT p_sent AND attempts >= 50 THEN now() END,
         next_attempt_at = now() + least(interval '15 minutes', interval '30 seconds' * power(2, least(greatest(attempts - 1, 0), 10))),
         last_error = CASE WHEN p_sent THEN NULL ELSE left(p_error, 300) END
   WHERE id = p_id AND sent_at IS NULL AND gave_up_at IS NULL
$$;
ALTER FUNCTION cdr_export_done(bigint, boolean, text) OWNER TO zen_cdr_export;
REVOKE ALL ON FUNCTION cdr_export_done(bigint, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cdr_export_done(bigint, boolean, text) TO zen_call_export;

-- Old sent / given-up rows (call-export runs it hourly).
CREATE FUNCTION cdr_export_tidy(p_keep interval DEFAULT interval '30 days') RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  WITH d AS (DELETE FROM cdr_export_outbox WHERE coalesce(sent_at, gave_up_at) < now() - p_keep RETURNING 1)
  SELECT count(*)::integer FROM d
$$;
ALTER FUNCTION cdr_export_tidy(interval) OWNER TO zen_cdr_export;
GRANT DELETE ON cdr_export_outbox TO zen_cdr_export;
REVOKE ALL ON FUNCTION cdr_export_tidy(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cdr_export_tidy(interval) TO zen_call_export;
