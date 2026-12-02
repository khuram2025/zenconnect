-- 011: outbound dialer: country packs, campaigns, contact lists, records,
-- attempts and do-not-call lists. See docs/adr/0010-outbound-dialer.md.
-- Owner: services/dialer. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 001 (app_current_tenant), 002 (tenants) and 003 (zen_definer).
-- Campaigns point at an ACD queue by id and number without a foreign key: the
-- ACD owns its queues (ADR 0005) and the dialer checks the queue when a
-- campaign starts.

-- A tenant's own copy of a country pack. Built-in packs live in the service;
-- a row here overrides the built-in pack for that country ('*' = default).
CREATE TABLE dialer_country_packs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  country      text NOT NULL CHECK (country ~ '^([A-Z]{2}|\*)$'),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed')),
  rules        jsonb NOT NULL,
  based_on     text,
  reviewed_by  text,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, country)
);

CREATE TABLE dialer_campaigns (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,39}$'),
  description       text CHECK (length(description) <= 500),
  mode              text NOT NULL CHECK (mode IN ('preview', 'progressive', 'predictive', 'power')),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'completed', 'archived')),
  status_reason     text,
  queue_id          uuid NOT NULL,
  queue_number      text NOT NULL CHECK (queue_number ~ '^80[0-9]{2}$'),
  caller_id_number  text CHECK (caller_id_number ~ '^\+[1-9][0-9]{6,14}$'),
  caller_id_name    text CHECK (length(caller_id_name) <= 40),
  default_country   text NOT NULL CHECK (default_country ~ '^[A-Z]{2}$'),
  priority          smallint NOT NULL DEFAULT 5 CHECK (priority BETWEEN 0 AND 9),
  -- ring timeout, AMD, pacing, restrictions, retry rules, dispositions, DNC lists, preview settings
  settings          jsonb NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);
-- Two running campaigns may not share an ACD queue: both would count the same free agents.
CREATE UNIQUE INDEX dialer_campaigns_running_queue_key ON dialer_campaigns (tenant_id, queue_id) WHERE status = 'running';

CREATE TABLE dialer_lists (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  campaign_id   uuid NOT NULL,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  source        text NOT NULL DEFAULT 'api' CHECK (source IN ('api', 'csv', 'integration')),
  added         integer NOT NULL DEFAULT 0,
  rejected      integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES dialer_campaigns (tenant_id, id) ON DELETE CASCADE
);

-- Numbers to call. Personal data: phone, fields. One row per number per campaign.
CREATE TABLE dialer_records (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  campaign_id         uuid NOT NULL,
  list_id             uuid,
  phone_e164          text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  timezone            text,
  consent             jsonb NOT NULL DEFAULT '{}',
  fields              jsonb NOT NULL DEFAULT '{}',
  external_ref        text CHECK (length(external_ref) <= 200),
  priority            smallint NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 9),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dialing', 'done', 'blocked', 'cancelled')),
  attempts            integer NOT NULL DEFAULT 0,
  outcome_counts      jsonb NOT NULL DEFAULT '{}',
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  last_outcome        text,
  last_attempt_at     timestamptz,
  block_reason        text,
  callback_at         timestamptz,
  callback_extension  text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (campaign_id, phone_e164),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES dialer_campaigns (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, list_id) REFERENCES dialer_lists (tenant_id, id) ON DELETE SET NULL (list_id)
);
CREATE INDEX dialer_records_due_idx ON dialer_records (campaign_id, next_attempt_at) WHERE status = 'pending';
CREATE INDEX dialer_records_tenant_idx ON dialer_records (tenant_id, campaign_id, status);

-- One row per dial (or preview, or final compliance refusal). The audit trail
-- for "no call outside hours or to a DNC number" and the source for campaign
-- reports. phone_e164 is personal data and is left out of the reporting grant.
CREATE TABLE dialer_attempts (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL,
  campaign_id         uuid NOT NULL,
  record_id           uuid NOT NULL,
  list_id             uuid,
  mode                text NOT NULL,
  call_id             text,
  phone_e164          text NOT NULL,
  attempt_no          integer NOT NULL,
  created_at          timestamptz NOT NULL,
  dialed_at           timestamptz,
  answered_at         timestamptz,
  amd_result          text CHECK (amd_result IN ('human', 'machine', 'unknown')),
  enqueued_at         timestamptz,
  connected_at        timestamptz,
  ended_at            timestamptz,
  outcome             text,
  abandoned           boolean NOT NULL DEFAULT false,
  hangup_cause        text,
  agent_extension     text,
  wait_to_connect_ms  bigint,
  talk_seconds        integer,
  disposition         text,
  disposition_note    text CHECK (length(disposition_note) <= 2000),
  dispositioned_at    timestamptz,
  dispositioned_by    text,
  callback_at         timestamptz,
  pack_id             text,
  pack_status         text,
  block_reason        text,
  preview_agent       text,
  preview_until       timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES dialer_campaigns (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, record_id) REFERENCES dialer_records (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX dialer_attempts_phone_idx ON dialer_attempts (tenant_id, phone_e164, dialed_at);
CREATE INDEX dialer_attempts_campaign_idx ON dialer_attempts (campaign_id, created_at);
CREATE INDEX dialer_attempts_live_idx ON dialer_attempts (campaign_id, answered_at) WHERE answered_at IS NOT NULL;
CREATE INDEX dialer_attempts_open_idx ON dialer_attempts (campaign_id) WHERE outcome IS NULL;
CREATE INDEX dialer_attempts_record_idx ON dialer_attempts (record_id);

-- Do-not-call entries. 'internal' is checked by every campaign; other lists
-- (for example a national registry import) by the campaigns that name them.
CREATE TABLE dialer_dnc (
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  list         text NOT NULL CHECK (list ~ '^[a-z][a-z0-9_]{0,39}$'),
  phone_e164   text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  source       text NOT NULL CHECK (source IN ('agent', 'customer_request', 'import', 'api')),
  reason       text CHECK (length(reason) <= 200),
  expires_at   timestamptz,
  added_by     text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, list, phone_e164)
);
CREATE INDEX dialer_dnc_phone_idx ON dialer_dnc (tenant_id, phone_e164);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dialer_country_packs', 'dialer_campaigns', 'dialer_lists', 'dialer_records',
                           'dialer_attempts', 'dialer_dnc'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON dialer_country_packs, dialer_campaigns, dialer_lists, dialer_records,
  dialer_dnc TO zen_app;
GRANT SELECT, INSERT, UPDATE ON dialer_attempts TO zen_app;

-- The dialer finds the tenants with live campaigns at start-up. This function
-- returns tenant ids only; nothing else crosses tenants.
CREATE FUNCTION dialer_active_tenants() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT DISTINCT tenant_id FROM dialer_campaigns WHERE status IN ('running', 'paused') $$;
ALTER FUNCTION dialer_active_tenants() OWNER TO zen_definer;
CREATE POLICY definer_read ON dialer_campaigns FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id, status) ON dialer_campaigns TO zen_definer;
REVOKE ALL ON FUNCTION dialer_active_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dialer_active_tenants() TO zen_app;

-- Reporting (services/reporting) reads campaigns and attempts without phone numbers,
-- through its NOLOGIN role when that role exists (its migration grants the same if it runs later).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_report_reader') THEN
    GRANT SELECT ON dialer_campaigns, dialer_lists TO zen_report_reader;
    GRANT SELECT (id, tenant_id, campaign_id, record_id, list_id, mode, call_id, attempt_no, created_at, dialed_at,
                  answered_at, amd_result, enqueued_at, connected_at, ended_at, outcome, abandoned, hangup_cause,
                  agent_extension, wait_to_connect_ms, talk_seconds, disposition, dispositioned_at, callback_at,
                  pack_id, pack_status, block_reason)
      ON dialer_attempts TO zen_report_reader;
  END IF;
END $$;
