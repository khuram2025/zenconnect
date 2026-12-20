-- Attended transfers: the consultation leg of a call (pbx-control call.* events, consult_leg_id).
-- Captured only when an attended transfer bridges the original caller to the consulted party, so
-- reporting can join the two legs into one call (services/reporting semantic/transfers.go).
-- IF NOT EXISTS: some installs received this column earlier under another migration number.
ALTER TABLE rpt_calls ADD COLUMN IF NOT EXISTS consult_leg_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS rpt_calls_consult_leg
    ON rpt_calls (tenant_id, consult_leg_id) WHERE consult_leg_id IS NOT NULL;
GRANT SELECT (consult_leg_id) ON rpt_calls TO zen_report_reader;
