-- Topics and signals (build plan P2-14). Owner: services/conv-intel.
--
-- Contact reasons are found per conversation after it ends (insight_call_insights.topics, by the model or
-- by rules). insight_topics is the company's managed list on top of those raw labels: an administrator can
-- rename a topic, merge one into another, mark it an opportunity (a sales or upsell reason) or hide it.
-- A topic is keyed by its folded label (lower case, single spaces), so "Delivery Delay" from the model and
-- "delivery delay" from rules are the same topic. Rows only exist for topics someone changed; every other
-- topic shows as found. Merges are one level deep (the API refuses a merge into a topic that is merged).
--
-- insight_topic_signals records surges found by conv-intel's hourly check: a topic whose last hour is far
-- above its usual level for that hour (new_spike) or clearly above it (rising). One row per topic and hour,
-- so a surge is raised once; the check publishes zc.<tid>.insight.topic_signal for each new row.

CREATE TABLE insight_topics (
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  key           text NOT NULL CHECK (length(key) BETWEEN 1 AND 60 AND key = lower(key) AND key = btrim(key)
                                     AND key !~ '\s\s' AND key !~ '[\n\r\t]'),
  display_name  text CHECK (length(btrim(display_name)) BETWEEN 1 AND 60),
  kind          text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'opportunity')),
  merged_into   text CHECK (merged_into IS NULL OR (length(merged_into) BETWEEN 1 AND 60 AND merged_into <> key)),
  hidden        boolean NOT NULL DEFAULT false,
  updated_by    text CHECK (length(updated_by) <= 200),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE insight_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE insight_topics FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON insight_topics FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON insight_topics TO zen_app;

CREATE TABLE insight_topic_signals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  topic         text NOT NULL CHECK (length(topic) BETWEEN 1 AND 60),
  signal        text NOT NULL CHECK (signal IN ('new_spike', 'rising')),
  hour_start    timestamptz NOT NULL,
  window_count  integer NOT NULL CHECK (window_count >= 0),
  baseline      double precision NOT NULL CHECK (baseline >= 0),
  raised_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, topic, hour_start)
);
CREATE INDEX insight_topic_signals_recent ON insight_topic_signals (tenant_id, raised_at DESC);

ALTER TABLE insight_topic_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE insight_topic_signals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON insight_topic_signals FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON insight_topic_signals TO zen_app;
