-- 149: alerts of the appliance and of a company are really sent by e-mail (System > Alerts > Channels).
--
-- services/ops hands the message to the company's mail queue (145) under the new kind 'ops_alert', payload
-- {to, subject, body}; web-admin delivers it through the company's SMTP account like the other kinds. The
-- channel itself is the opt-in, so there is no extra switch in zc_mail_policy. Teams, SNMP and syslog channels
-- are still only written down ('mocked').

-- Adds the kind to whatever list the constraint has now, so that it does not undo another migration's addition.
DO $do$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'zc_mail_outbox'::regclass AND conname = 'zc_mail_outbox_kind_check';
  IF v_def IS NULL OR position('ARRAY[' IN v_def) = 0 THEN
    RAISE EXCEPTION 'zc_mail_outbox_kind_check does not have the expected list of kinds: %', v_def;
  END IF;
  IF position('''ops_alert''' IN v_def) = 0 THEN
    ALTER TABLE zc_mail_outbox DROP CONSTRAINT zc_mail_outbox_kind_check;
    EXECUTE 'ALTER TABLE zc_mail_outbox ADD CONSTRAINT zc_mail_outbox_kind_check '
         || replace(v_def, 'ARRAY[', 'ARRAY[''ops_alert''::text, ');
  END IF;
END $do$;

-- 'queued': handed to the mail queue; the row there says what became of it. error: why it was not handed over.
ALTER TABLE ops_notifications DROP CONSTRAINT ops_notifications_status_check;
ALTER TABLE ops_notifications ADD CONSTRAINT ops_notifications_status_check
  CHECK (status IN ('mocked', 'queued', 'sent', 'failed'));
ALTER TABLE ops_notifications
  ADD COLUMN error text CHECK (length(error) <= 300),
  ADD COLUMN mail_tenant uuid,
  ADD COLUMN mail_id uuid;
