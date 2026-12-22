-- 155: what callers hear while they wait (ADR 0005 section 15): place in line, expected wait, a built-in
-- "please stay on the line" message and more than one comfort recording, in Arabic and English.
-- Owner: services/acd. Depends on 046 (queue prompts). Everything is off by default: queues sound as before.
ALTER TABLE acd_queues
  ADD COLUMN announce_position boolean NOT NULL DEFAULT false,
  ADD COLUMN announce_wait boolean NOT NULL DEFAULT false,
  -- the built-in "thank you for waiting" message, for queues without a recording of their own
  ADD COLUMN announce_hold_message boolean NOT NULL DEFAULT false,
  -- seconds between announcements (from the end of the last one); 0 = once, on entry
  ADD COLUMN announce_interval_seconds integer NOT NULL DEFAULT 60
    CHECK (announce_interval_seconds = 0 OR announce_interval_seconds BETWEEN 20 AND 600),
  -- caller: the caller's language (from the IVR), else prompt_language; both: that one first, then the other
  ADD COLUMN announce_languages text NOT NULL DEFAULT 'caller' CHECK (announce_languages IN ('caller', 'both')),
  -- recordings played in turn after comfort_prompt, one per comfort interval
  ADD COLUMN comfort_prompts text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(comfort_prompts) <= 14 AND array_position(comfort_prompts, NULL) IS NULL);

-- callback_prompt was missing from the function in 046 (052 added the column), so that recording was never written
GRANT SELECT (comfort_prompts, callback_prompt) ON acd_queues TO zen_pbx_provisioner;

CREATE OR REPLACE FUNCTION acd_queue_prompts()
RETURNS TABLE (tenant_id uuid, name text, language text, sha256 text)
LANGUAGE sql STABLE SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT p.tenant_id, p.name, p.language, p.sha256
    FROM acd_queues q
    JOIN ivr_prompts p ON p.tenant_id = q.tenant_id
     AND (p.name IN (q.intro_prompt, q.comfort_prompt, q.callback_prompt) OR p.name = ANY (q.comfort_prompts))
   WHERE q.enabled AND 'voice' = ANY (q.channels)
$$;
