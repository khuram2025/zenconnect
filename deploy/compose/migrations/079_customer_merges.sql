-- 079: customer merges that can be undone, with an audit trail (build plan P1-02 / P1-08).
--
-- A merge moves the merged-away customer's identities, conversations and survey answers to the customer that
-- stays (services/channels). Until now it kept no record of what moved, so it could not be undone. Each merge
-- now writes one row here with exactly what moved and what the staying customer's name, language and survey
-- opt-out were before. Unmerge moves those back (only what is still on the staying customer), clears
-- merged_into and stamps the row; a merge can be undone once, and only while the staying customer has not
-- itself been merged into another. Both steps also write an audit_log row (customer.merged /
-- customer.unmerged) in the same transaction, so they are in the company's hash chain (074).
-- Tenant table under FORCE RLS; channels connects as zen_app. No customer data beyond ids and identity values.

CREATE TABLE chn_customer_merges (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  survivor_id            uuid NOT NULL,
  merged_id              uuid NOT NULL,
  -- [{"kind": "phone", "value": "+9715..."}] moved from the merged customer
  identities             jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(identities) = 'array'),
  conversation_ids       uuid[] NOT NULL DEFAULT '{}',
  survey_ids             uuid[] NOT NULL DEFAULT '{}',
  survivor_name_before   text,
  survivor_lang_before   text,
  survivor_optout_before timestamptz,
  merged_by              uuid,
  merged_at              timestamptz NOT NULL DEFAULT now(),
  unmerged_by            uuid,
  unmerged_at            timestamptz,
  CHECK (survivor_id <> merged_id),
  CHECK ((unmerged_at IS NULL) OR (unmerged_at >= merged_at)),
  FOREIGN KEY (tenant_id, survivor_id) REFERENCES chn_customers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, merged_id) REFERENCES chn_customers (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_customer_merges_survivor_idx ON chn_customer_merges (tenant_id, survivor_id, merged_at DESC);
CREATE INDEX chn_customer_merges_merged_idx ON chn_customer_merges (tenant_id, merged_id, merged_at DESC);

ALTER TABLE chn_customer_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_customer_merges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_customer_merges
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- No DELETE: the record stays (with unmerged_at) as the history of the profile.
GRANT SELECT, INSERT, UPDATE ON chn_customer_merges TO zen_app;
