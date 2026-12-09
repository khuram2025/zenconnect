-- 021: call recording policy, recording index, legal hold and the recording audit trail;
-- full-text search over call transcripts.
-- Owner: services/recordings (docs/adr/0021-call-recording.md); the transcript search index
-- at the end belongs to services/conv-intel (ADR 0010).
-- Applied by deploy/compose/migrate.sh inside a transaction.
--
-- Design:
--   * Every table carries tenant_id with ENABLE + FORCE row-level security on
--     app_current_tenant(); the service connects as zen_app.
--   * Files live on the zc_recordings volume (FreeSWITCH writes them); a row here is what
--     lets the retention job delete a file. Files that no row refers to are never deleted.
--   * rec_events is append-only for the app: every start, pause, stop, hold and delete,
--     with who did it.
--   * The retention job finds tenants through a SECURITY DEFINER function returning ids only.

CREATE TABLE rec_policies (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  policy      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(policy) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text CHECK (length(updated_by) <= 200)
);

-- One row per recording file (normally one per call).
CREATE TABLE rec_recordings (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id            text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  -- relative to the recordings volume: <sip_domain>/<YYYYMMDD>/<file>.wav
  path               text NOT NULL CHECK (path ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$' AND path !~ '(^|/)\.\.?(/|$)'),
  status             text NOT NULL DEFAULT 'recording'
                       CHECK (status IN ('recording', 'paused', 'ready', 'missing', 'deleted')),
  reason             text NOT NULL DEFAULT 'policy'
                       CHECK (reason IN ('policy', 'on_demand', 'extension_setting')),
  direction          text CHECK (direction IN ('inbound', 'outbound', 'internal')),
  -- what each channel of the file holds, left first: customer, agent or internal
  channel_roles      text[] CHECK (channel_roles <@ ARRAY['customer', 'agent', 'internal']::text[]),
  channels           smallint CHECK (channels BETWEEN 1 AND 2),
  duration_sec       numeric(10, 2) CHECK (duration_sec >= 0),
  size_bytes         bigint CHECK (size_bytes >= 0),
  sha256             text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  queue_id           text CHECK (length(queue_id) <= 100),
  agent_extension    text CHECK (agent_extension ~ '^[0-9]{2,8}$'),
  extensions         text[] NOT NULL DEFAULT '{}',
  started_by         text CHECK (length(started_by) <= 200),
  started_at         timestamptz NOT NULL DEFAULT now(),
  ready_at           timestamptz,
  legal_hold         boolean NOT NULL DEFAULT false,
  legal_hold_reason  text CHECK (length(legal_hold_reason) <= 500),
  legal_hold_by      text CHECK (length(legal_hold_by) <= 200),
  legal_hold_at      timestamptz,
  deleted_at         timestamptz,
  deleted_reason     text CHECK (deleted_reason IN ('retention', 'manual')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, path),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rec_recordings_tenant_idx ON rec_recordings (tenant_id, started_at DESC);
CREATE INDEX rec_recordings_call_idx ON rec_recordings (tenant_id, call_id);
CREATE INDEX rec_recordings_due_idx ON rec_recordings (tenant_id, ready_at) WHERE status IN ('ready', 'missing') AND NOT legal_hold;

-- Append-only audit trail of everything done to a recording.
CREATE TABLE rec_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  recording_id  uuid,
  call_id       text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  action        text NOT NULL CHECK (action IN ('started', 'paused', 'resumed', 'stopped', 'ready', 'missing',
                                                 'hold_set', 'hold_cleared', 'deleted', 'start_failed')),
  actor         text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  detail        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rec_events_recording_idx ON rec_events (tenant_id, recording_id, id);
CREATE INDEX rec_events_call_idx ON rec_events (tenant_id, call_id, id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rec_policies', 'rec_recordings', 'rec_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON rec_policies, rec_recordings TO zen_app;
GRANT SELECT, INSERT ON rec_events TO zen_app;

-- Reports may count recordings (no paths, no hashes).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_report_reader') THEN
    GRANT SELECT (id, tenant_id, call_id, status, reason, direction, duration_sec, queue_id, agent_extension,
                  started_at, ready_at, legal_hold, deleted_at, deleted_reason)
      ON rec_recordings TO zen_report_reader;
  END IF;
END $$;

-- Tenants that have recordings (the retention job then works per tenant under RLS).
CREATE POLICY definer_read ON rec_recordings FOR SELECT TO zen_definer USING (true);
GRANT SELECT (tenant_id) ON rec_recordings TO zen_definer;

CREATE FUNCTION rec_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT r.tenant_id FROM public.rec_recordings r
$$;
ALTER FUNCTION rec_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION rec_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rec_tenants() TO zen_app;

-- ---------- conv-intel: transcript search (ADR 0010) ----------
-- 'simple' configuration: no stemming, works the same for English and Arabic text.
CREATE INDEX insight_segments_fts_idx ON insight_segments USING gin (to_tsvector('simple', text));

-- Per-call analytics computed after the call: talk/silence statistics from the transcript
-- timing, tracker (keyword) hits, and the call reason, topics and action items
-- (model through the AI gateway route call-insights, or rules without one).
CREATE TABLE insight_call_insights (
  tenant_id            uuid NOT NULL,
  conversation_id      uuid NOT NULL,
  customer_talk_ms     bigint NOT NULL DEFAULT 0 CHECK (customer_talk_ms >= 0),
  agent_talk_ms        bigint NOT NULL DEFAULT 0 CHECK (agent_talk_ms >= 0),
  silence_ms           bigint NOT NULL DEFAULT 0 CHECK (silence_ms >= 0),
  overtalk_ms          bigint NOT NULL DEFAULT 0 CHECK (overtalk_ms >= 0),
  longest_silence_ms   bigint NOT NULL DEFAULT 0 CHECK (longest_silence_ms >= 0),
  longest_agent_monologue_ms bigint NOT NULL DEFAULT 0 CHECK (longest_agent_monologue_ms >= 0),
  agent_talk_ratio     double precision CHECK (agent_talk_ratio BETWEEN 0 AND 1),
  interruptions        integer NOT NULL DEFAULT 0 CHECK (interruptions >= 0),
  reason               text CHECK (length(reason) <= 300 AND reason !~ '[0-9]{13,19}'),
  topics               text[] NOT NULL DEFAULT '{}',
  action_items         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(action_items) = 'array'),
  tracker_hits         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tracker_hits) = 'array'),
  method               text NOT NULL CHECK (method IN ('model', 'rules')),
  model                text CHECK (length(model) <= 200),
  computed_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES insight_conversations (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE insight_call_insights ENABLE ROW LEVEL SECURITY;
ALTER TABLE insight_call_insights FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON insight_call_insights FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON insight_call_insights TO zen_app;
