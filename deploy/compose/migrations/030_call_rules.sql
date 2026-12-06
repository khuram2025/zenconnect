-- 030: call rules. Outbound rules with up to five routes (trunk, strip, prepend, caller ID), caller ID
-- rewrite rules, inbound rules (by DID, caller and business-hours state), number allow/block lists and the
-- company's call-control settings. Plan: "Call rules, billing and quotas" (thread of the same name).
-- Owners: web-admin writes (under RLS, as zen_app) and announces every change as
-- zc.<tid>.pbx.routing.updated {tenant_id}; pbx-provisioner reads every table to render the dial plan.
-- A tenant with no enabled outbound rule keeps the 014/020 routing (prefix trunks, default trunk,
-- failover order). Emergency numbers (020) always go out first and ignore every rule here.
-- "Groups" are departments (033, departments thread): referenced by uuid without a foreign key, because
-- 033 applies after this file; members come from the view department_extensions.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002, 008, 014, 018 and 020.

-- Number patterns shared by the tables below (checked again, with better messages, by web-admin):
--   prefix token   '' (any), digits with an optional leading '+', or a range of equal-length digit
--                  strings 'A-B' (3CX syntax: "0-3", "+", "00", "200-299")
--   length token   'N' or 'N-M' (digits dialled)
--   ext token      'NNNN' or 'NNNN-MMMM'
CREATE FUNCTION call_rule_tokens_ok(tokens text[], kind text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT coalesce(cardinality(tokens), 0) <= 200 AND NOT EXISTS (
    SELECT 1 FROM unnest(coalesce(tokens, '{}')) t
     WHERE NOT CASE kind
       WHEN 'prefix' THEN t ~ '^\+?[0-9*#]{1,16}$' OR t = '+'
                          OR (t ~ '^[0-9]{1,8}-[0-9]{1,8}$' AND length(split_part(t, '-', 1)) = length(split_part(t, '-', 2))
                              AND split_part(t, '-', 1) <= split_part(t, '-', 2))
       WHEN 'length' THEN t ~ '^[0-9]{1,2}(-[0-9]{1,2})?$'
                          AND split_part(t, '-', 1)::int BETWEEN 1 AND 32
                          AND (t !~ '-' OR split_part(t, '-', 1)::int <= split_part(t, '-', 2)::int)
       WHEN 'ext'    THEN t ~ '^[0-9]{2,6}(-[0-9]{2,6})?$'
                          AND (t !~ '-' OR (length(split_part(t, '-', 1)) = length(split_part(t, '-', 2))
                                            AND split_part(t, '-', 1) <= split_part(t, '-', 2)))
       ELSE false END)
$$;

-- Every element of a text array matches a regular expression (CHECK constraints cannot use subqueries).
CREATE FUNCTION call_all_match(items text[], re text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$ SELECT NOT EXISTS (SELECT 1 FROM unnest(coalesce(items, '{}')) x WHERE x IS NULL OR x !~ re) $$;

-- --------------------------------------------------------------------------- company settings
CREATE TABLE tenant_call_settings (
  tenant_id                 uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  -- Calls without a caller number (anonymous, restricted, unavailable) are refused, unless an
  -- inbound rule or the allow list says otherwise.
  reject_anonymous          boolean NOT NULL DEFAULT false,
  -- IANA zone for quota periods (a "day" and a "month") and usage reports.
  time_zone                 text NOT NULL DEFAULT 'Asia/Dubai'
                            CHECK (time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$' AND length(time_zone) <= 64),
  -- ISO 4217 code shown with costs; rate tables carry their own and should match.
  currency                  text NOT NULL DEFAULT 'AED' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Outside calls (to a trunk) at once for the whole company; NULL = no limit.
  max_concurrent_external   integer CHECK (max_concurrent_external BETWEEN 1 AND 10000),
  -- Fraud guard (checked as each call's CDR is priced); NULL = that check is off.
  fraud_intl_calls_per_hour integer CHECK (fraud_intl_calls_per_hour BETWEEN 1 AND 100000),
  fraud_intl_cost_per_day   numeric(14, 4) CHECK (fraud_intl_cost_per_day > 0),
  fraud_high_risk_alert     boolean NOT NULL DEFAULT true,
  -- alert = raise an alert only; block = also stop international and high-risk calls for the whole
  -- company until an admin lifts the block.
  fraud_action              text NOT NULL DEFAULT 'alert' CHECK (fraud_action IN ('alert', 'block')),
  -- Who gets alert e-mails (besides the console's alert list).
  alert_emails              text[] NOT NULL DEFAULT '{}'
                            CHECK (cardinality(alert_emails) <= 20
                                   AND call_all_match(alert_emails, '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- --------------------------------------------------------------------------- outbound rules
CREATE TABLE outbound_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- Lower first; the first rule that matches decides. Ties: by name.
  priority        integer NOT NULL CHECK (priority BETWEEN 1 AND 100000),
  enabled         boolean NOT NULL DEFAULT true,
  -- What is compared with the prefixes and lengths: the digits as dialled (3CX style, e.g. "9" +
  -- number) or the number made +E.164 by the company's dialling rules (e.g. "+9665").
  match_on        text NOT NULL DEFAULT 'dialed' CHECK (match_on IN ('dialed', 'e164')),
  -- Empty = any number.
  prefixes        text[] NOT NULL DEFAULT '{}' CHECK (call_rule_tokens_ok(prefixes, 'prefix')),
  -- Number of digits dialled (a leading '+' is not counted). Empty = any length.
  lengths         text[] NOT NULL DEFAULT '{}' CHECK (call_rule_tokens_ok(lengths, 'length')),
  -- Who may use the rule: extensions and ranges, and departments (033 departments.id, direct
  -- members only). Both empty = everyone. A caller in either list matches (as in 3CX).
  from_extensions    text[] NOT NULL DEFAULT '{}' CHECK (call_rule_tokens_ok(from_extensions, 'ext')),
  from_department_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(from_department_ids) <= 50),
  -- route = the routes below, in order; block = refuse the call (403) with block_message in the log.
  action          text NOT NULL DEFAULT 'route' CHECK (action IN ('route', 'block')),
  block_message   text CHECK (length(block_message) <= 200),
  description     text CHECK (length(description) <= 500),
  created_by      text NOT NULL DEFAULT 'system',
  updated_by      text NOT NULL DEFAULT 'system',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);
CREATE INDEX outbound_rules_tenant_idx ON outbound_rules (tenant_id, priority);

CREATE TABLE outbound_rule_routes (
  rule_id    uuid NOT NULL,
  tenant_id  uuid NOT NULL,
  -- 1 is tried first; the next on 5xx, 408, 480, a trunk that is down, or no answer from the
  -- carrier. 486, 404, 403 and 484 end the call.
  position   smallint NOT NULL CHECK (position BETWEEN 1 AND 5),
  trunk_id   uuid NOT NULL,
  -- Characters removed from the start of the number as matched (dialled digits, or the +E.164
  -- form where the '+' counts as one), then prepend is put in front.
  strip      smallint NOT NULL DEFAULT 0 CHECK (strip BETWEEN 0 AND 20),
  prepend    text NOT NULL DEFAULT '' CHECK (prepend ~ '^\+?[0-9*#]{0,20}$'),
  -- Caller number shown on this route; NULL = rewrite rules, then the trunk's caller ID mode.
  caller_id  text CHECK (caller_id ~ '^\+?[0-9]{3,15}$'),
  PRIMARY KEY (rule_id, position),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES outbound_rules (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX outbound_rule_routes_trunk_idx ON outbound_rule_routes (trunk_id);

-- --------------------------------------------------------------------------- caller ID rewrite
CREATE TABLE number_rewrite_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  priority     integer NOT NULL CHECK (priority BETWEEN 1 AND 100000),
  enabled      boolean NOT NULL DEFAULT true,
  -- in = the caller number of calls arriving on a trunk (before inbound rules and block lists);
  -- out = the caller number sent on outside calls (after the trunk's caller ID mode).
  direction    text NOT NULL CHECK (direction IN ('in', 'out')),
  -- NULL = every trunk of the company.
  trunk_id     uuid,
  -- Regular expression (POSIX/PCRE common subset) on the whole number; first enabled match wins.
  pattern      text NOT NULL CHECK (length(pattern) BETWEEN 1 AND 200),
  -- Digits, '+' and $1-$9 only.
  replacement  text NOT NULL CHECK (replacement ~ '^(\+|[0-9]|\$[1-9])*$' AND length(replacement) <= 40),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, trunk_id) REFERENCES sip_trunks (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX number_rewrite_rules_tenant_idx ON number_rewrite_rules (tenant_id, direction, priority);

-- --------------------------------------------------------------------------- inbound rules
CREATE TABLE inbound_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  priority        integer NOT NULL CHECK (priority BETWEEN 1 AND 100000),
  enabled         boolean NOT NULL DEFAULT true,
  -- Numbers (did_numbers.id) the rule applies to; empty = every number of the company.
  did_ids         uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(did_ids) <= 500),
  -- any = every caller; numbers = caller_patterns (+E.164 numbers, or prefixes ending in '*');
  -- anonymous = callers without a number.
  caller_match    text NOT NULL DEFAULT 'any' CHECK (caller_match IN ('any', 'numbers', 'anonymous')),
  caller_patterns text[] NOT NULL DEFAULT '{}'
                  CHECK (cardinality(caller_patterns) <= 500 AND call_all_match(caller_patterns, '^\+?[0-9]{1,15}\*?$')),
  -- When: always, or by the state of a business-hours schedule (018 ivr_schedules: override, then
  -- holidays, then weekly hours, in the schedule's time zone). not_open = closed or holiday.
  schedule_id     uuid,
  schedule_state  text NOT NULL DEFAULT 'always'
                  CHECK (schedule_state IN ('always', 'open', 'closed', 'holiday', 'not_open')),
  -- Where the call goes: as did_numbers targets, plus an outside number (+E.164) and refusals.
  -- reject = 403 (blocked), busy = 486.
  target_type     text NOT NULL CHECK (target_type IN ('extension', 'queue', 'ivr', 'voicemail', 'external', 'reject', 'busy')),
  target_value    text CHECK (length(target_value) BETWEEN 1 AND 64),
  description     text CHECK (length(description) <= 500),
  created_by      text NOT NULL DEFAULT 'system',
  updated_by      text NOT NULL DEFAULT 'system',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES ivr_schedules (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT inbound_rules_schedule_required CHECK ((schedule_state = 'always') = (schedule_id IS NULL)),
  CONSTRAINT inbound_rules_target_value CHECK (
    CASE target_type
      WHEN 'reject' THEN target_value IS NULL
      WHEN 'busy' THEN target_value IS NULL
      WHEN 'external' THEN target_value ~ '^\+[1-9][0-9]{6,14}$'
      ELSE target_value IS NOT NULL END),
  CONSTRAINT inbound_rules_callers CHECK ((caller_match = 'numbers') = (cardinality(caller_patterns) > 0))
);
CREATE INDEX inbound_rules_tenant_idx ON inbound_rules (tenant_id, priority);

-- --------------------------------------------------------------------------- number lists
CREATE TABLE call_number_lists (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- in: block = refuse this caller, allow = always let through (before anonymous rejection and
  -- block entries). out: block = never dial, allow = may be dialled whatever the caller's profile
  -- allows (not past a quota or fraud block).
  direction   text NOT NULL CHECK (direction IN ('in', 'out')),
  kind        text NOT NULL CHECK (kind IN ('allow', 'block')),
  -- +E.164 number, or a prefix ending in '*' (e.g. '+882*').
  pattern     text NOT NULL CHECK (pattern ~ '^\+[0-9]{1,15}\*?$'),
  note        text CHECK (length(note) <= 200),
  expires_at  timestamptz,
  created_by  text NOT NULL DEFAULT 'system',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, direction, pattern)
);

-- --------------------------------------------------------------------------- security
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_call_settings', 'outbound_rules', 'outbound_rule_routes', 'number_rewrite_rules',
                           'inbound_rules', 'call_number_lists']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO zen_app', t);
    EXECUTE format('CREATE POLICY pbx_provisioner_read ON %I FOR SELECT TO zen_pbx_provisioner USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_pbx_provisioner', t);
    -- the CDR pricing trigger (032) and call_policy_check run as zen_definer
    EXECUTE format('CREATE POLICY definer_read ON %I FOR SELECT TO zen_definer USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO zen_definer', t);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION call_rule_tokens_ok(text[], text), call_all_match(text[], text) TO zen_app, zen_pbx_provisioner, zen_definer;

-- The renderer needs the schedules' names (018 already grants it the rows).
-- Lab tenants: a settings row so the console shows the defaults.
INSERT INTO tenant_call_settings (tenant_id) SELECT id FROM tenants WHERE slug IN ('acme', 'globex')
  ON CONFLICT (tenant_id) DO NOTHING;
