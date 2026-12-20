-- Match the deployed constraint. Disabled drafts cannot receive calls.
ALTER TABLE sip_trunks DROP CONSTRAINT IF EXISTS sip_trunks_inbound_cidrs_required,
  ADD CONSTRAINT sip_trunks_inbound_cidrs_required
  CHECK (NOT enabled OR auth_mode = 'register' OR cardinality(inbound_cidrs) > 0);
