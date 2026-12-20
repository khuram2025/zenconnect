-- 065: AI off switches, one per AI feature (build plan task P0-11).
-- Owner: services/ai-gateway (see docs/adr/0024-ai-off-switches.md).
-- Applied by deploy/compose/migrate.sh inside a transaction.
-- (064 is taken by the conversation model draft, docs/migrations-draft/064_conversation_model.sql.)
--
-- features_off lists the AI features that are turned off: voice_agent, chat_bot, copilot,
-- call_summary, call_insights, qa_score, analytics, ivr_author, or "all". The AI gateway refuses
-- model calls for a feature that is off (503 ai_feature_off with the caller's fallback), so the
-- work goes to people. The company list is set by the company admin, the site list by the site
-- admin; the appliance's AI_GATEWAY_FEATURES_OFF environment variable overrides both. Row-level
-- security is unchanged (019).

ALTER TABLE ai_tenant_settings
  ADD COLUMN features_off text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(features_off) <= 20
           AND array_to_string(features_off, ',') ~ '^([a-z_]{1,40}(,[a-z_]{1,40})*)?$');

ALTER TABLE ai_platform_settings
  ADD COLUMN features_off text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(features_off) <= 20
           AND array_to_string(features_off, ',') ~ '^([a-z_]{1,40}(,[a-z_]{1,40})*)?$');
