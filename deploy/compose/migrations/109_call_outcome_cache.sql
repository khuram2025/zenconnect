-- 109: stored call outcomes, so long report periods stay fast (build plan P7-01 journey 9).
--
-- Reports work out who answered each call, when, and the talk time with rpt_call_outcome() (062, 098), once per
-- call. That is about 30 microseconds a call: six months of the Northwind demo (224,592 calls) by month with
-- answered calls needed more than the 15 s report limit. reporting now stores each finished call's outcome here
-- (in batches, a few minutes after the call ends) and reports read the stored row; calls without one (new, or
-- changed since) are still worked out on the fly, so a report is never wrong, only slower for those calls.
--
-- A stored row is used only while the call record still has the values it was worked out from (in_* columns).
-- Changes to the facts behind it remove it: a call event or queue leg for the call (rpt_calls, rpt_queue_legs),
-- or a change to its call record (cdrs: erasure and retention mask numbers). So erasing a customer also removes
-- the outcomes that held their number, and reporting stores them again from the masked record.

CREATE TABLE rpt_call_outcomes (
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_uuid     uuid NOT NULL,
  -- what the outcome was worked out from (the call record as reports see it)
  in_raw        text,
  in_caller     text,
  in_answer     timestamptz,
  in_end        timestamptz,
  in_bill       integer,
  -- rpt_call_outcome()'s result
  destination   text,
  extension     text,
  queue_id      uuid,
  answered      boolean,
  answered_at   timestamptz,
  talk_seconds  integer,
  computed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, call_uuid)
);
ALTER TABLE rpt_call_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE rpt_call_outcomes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rpt_call_outcomes FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON rpt_call_outcomes TO zen_app;
GRANT SELECT ON rpt_call_outcomes TO zen_report_reader;

-- Removing a stale outcome must work from any writer (pbx's CDR writer, reporting's ingest, the erasure
-- function), with or without app.tenant_id: a definer function that deletes by the changed row's own company.
CREATE POLICY outcome_invalidate ON rpt_call_outcomes FOR DELETE TO zen_definer USING (true);
CREATE POLICY outcome_invalidate_read ON rpt_call_outcomes FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, call_uuid), DELETE ON rpt_call_outcomes TO zen_definer;

-- TG_ARGV: the columns of the changed row that hold a call id the outcome is stored under.
CREATE FUNCTION rpt_call_outcome_forget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  r    jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  col  text;
  id   text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    id := r->>col;
    IF id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      DELETE FROM public.rpt_call_outcomes o WHERE o.tenant_id = (r->>'tenant_id')::uuid AND o.call_uuid = id::uuid;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
ALTER FUNCTION rpt_call_outcome_forget() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION rpt_call_outcome_forget() FROM PUBLIC;

-- An attended transfer's consult leg is reported under the original call's id (reporting semantic/transfers.go).
CREATE TRIGGER rpt_call_outcome_forget AFTER INSERT OR UPDATE OR DELETE ON rpt_calls
  FOR EACH ROW EXECUTE FUNCTION rpt_call_outcome_forget('call_id', 'consult_leg_id');
CREATE TRIGGER rpt_call_outcome_forget AFTER INSERT OR UPDATE OR DELETE ON rpt_queue_legs
  FOR EACH ROW EXECUTE FUNCTION rpt_call_outcome_forget('call_id');
-- New call records need nothing (nothing is stored for them yet); changed or deleted ones drop their outcome.
CREATE TRIGGER rpt_call_outcome_forget AFTER UPDATE OR DELETE ON cdrs
  FOR EACH ROW EXECUTE FUNCTION rpt_call_outcome_forget('call_uuid');
