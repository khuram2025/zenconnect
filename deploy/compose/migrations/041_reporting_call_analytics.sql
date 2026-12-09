-- 041: what the reporting service's call analytics may read (services/reporting, Analytics page).
-- Owner: reporting thread. Read-only grants to zen_report_reader (013) so report specs can split
-- calls by what was dialled, by extension and by trunk. Still no caller numbers, dialled numbers,
-- names of callers, recording paths or secrets.
--  - cdrs.call_class / caller_extension / trunk_id: set by the dial plan (032).
--  - sip_subscribers username + display_name: to label extensions ("201 · Front desk").
--  - sip_trunks name: to label trunks.
-- Both lookup tables already have tenant RLS policies for every role (002, 014).
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 013, 014 and 032.

GRANT SELECT (call_class, caller_extension, trunk_id) ON cdrs TO zen_report_reader;
GRANT SELECT (tenant_id, username, display_name) ON sip_subscribers TO zen_report_reader;
GRANT SELECT (id, tenant_id, name) ON sip_trunks TO zen_report_reader;
