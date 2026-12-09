-- 046: ACD queue parity with common PBX queues (ADR 0005 section 12): ordered round robin,
-- prioritized hunt and ring-all strategies, per-queue member order, SLA switched off with 0,
-- queue intro and periodic comfort prompts, per-queue recording off or caller opt-out by key.
-- Owner: services/acd. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 006 (acd_*), 009, 018 (ivr_prompts, zen_pbx_provisioner policies) and 008 (roles).
-- 044 (IVR numbers) adds a BEFORE INSERT/UPDATE number guard trigger on acd_queues; nothing here
-- touches the number column or its constraints, so that trigger stays as it is.

-- Strategies: round_robin (next member after the last one offered, in member order),
-- hunt (always the first free member in member order) and ring_all (every free member at once).
ALTER TABLE acd_queues DROP CONSTRAINT acd_queues_strategy_check;
ALTER TABLE acd_queues ADD CONSTRAINT acd_queues_strategy_check
  CHECK (strategy IN ('longest_idle', 'fewest_answered', 'most_skilled', 'round_robin', 'hunt', 'ring_all'));

-- sla_seconds = 0 switches the service level off (within_sla stays NULL, service_level_pct null).
ALTER TABLE acd_queues DROP CONSTRAINT acd_queues_sla_seconds_check;
ALTER TABLE acd_queues ADD CONSTRAINT acd_queues_sla_seconds_check CHECK (sla_seconds BETWEEN 0 AND 3600);

-- What callers hear and whether they are recorded. Prompts are names of the tenant's recordings
-- (ivr_prompts.name, any language); pbx-provisioner writes them for pbx-control.
ALTER TABLE acd_queues
  ADD COLUMN intro_prompt text CHECK (intro_prompt ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  ADD COLUMN comfort_prompt text CHECK (comfort_prompt ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  -- seconds between comfort prompts (from the end of the intro); 0 = play it once after the intro
  ADD COLUMN comfort_interval_seconds integer NOT NULL DEFAULT 30 CHECK (comfort_interval_seconds BETWEEN 0 AND 3600),
  -- language of the prompts when the caller's language (from the IVR) has no recording
  ADD COLUMN prompt_language text NOT NULL DEFAULT 'en' CHECK (prompt_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  -- policy: the recording policy decides (ADR 0021); off: calls from this queue are never recorded;
  -- opt_out: recorded by policy unless the caller presses opt_out_digit while waiting
  ADD COLUMN recording text NOT NULL DEFAULT 'policy' CHECK (recording IN ('policy', 'off', 'opt_out')),
  ADD COLUMN opt_out_digit text NOT NULL DEFAULT '3' CHECK (opt_out_digit ~ '^[0-9]$');

-- Member order (round robin, hunt, ring-all display order). Existing members keep a stable order.
ALTER TABLE acd_queue_members ADD COLUMN position integer;
UPDATE acd_queue_members m SET position = o.rn
  FROM (SELECT queue_id, agent_id, row_number() OVER (PARTITION BY queue_id ORDER BY agent_id) AS rn
          FROM acd_queue_members) o
 WHERE o.queue_id = m.queue_id AND o.agent_id = m.agent_id;
ALTER TABLE acd_queue_members ALTER COLUMN position SET NOT NULL,
  ADD CONSTRAINT acd_queue_members_position_check CHECK (position >= 1);
CREATE INDEX acd_queue_members_order_idx ON acd_queue_members (queue_id, position);

-- Recordings that enabled voice queues play, for pbx-provisioner (all tenants, read the same way
-- as 018 lets it read published IVR flows). The audio itself is read from ivr_prompts with the
-- provisioner's existing 018 policy.
CREATE POLICY pbx_provisioner_read ON acd_queues FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT (tenant_id, intro_prompt, comfort_prompt, enabled, channels) ON acd_queues TO zen_pbx_provisioner;

CREATE FUNCTION acd_queue_prompts()
RETURNS TABLE (tenant_id uuid, name text, language text, sha256 text)
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT p.tenant_id, p.name, p.language, p.sha256
    FROM acd_queues q
    JOIN ivr_prompts p ON p.tenant_id = q.tenant_id AND p.name IN (q.intro_prompt, q.comfort_prompt)
   WHERE q.enabled AND 'voice' = ANY (q.channels)
$$;
REVOKE ALL ON FUNCTION acd_queue_prompts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION acd_queue_prompts() TO zen_pbx_provisioner;
