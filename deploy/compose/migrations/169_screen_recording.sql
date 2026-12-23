-- 169: screen recording of agents on recorded calls (docs/adr/0169-screen-recording.md).
--
-- An agent's browser records the screen in short parts while the call recording runs, and only after the agent has
-- agreed to the company's notice. The recordings service stores each part encrypted (167) and is the last check:
-- a part that touches a payment pause, an agent's pause or a stop is refused, or removed if it came first.
--   rec_screen_policies   who is covered, the notice, picture size and how long parts are kept; off by default
--   rec_screen_consents   every answer to the notice, append-only; the newest answer per person counts
--   rec_call_pauses       when a call's recording was held, by a payment or by a person
--   rec_screen_parts      one row per stored part, tied to the call recording: deleted with it, held with it
-- Additive: older services ignore these tables.

CREATE TABLE rec_screen_policies (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  policy      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(policy) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text CHECK (length(updated_by) <= 200)
);

CREATE TABLE rec_screen_consents (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('accepted', 'declined', 'withdrawn')),
  -- the exact words the person answered to, and their fingerprint: a changed notice asks again
  notice      text NOT NULL CHECK (length(notice) BETWEEN 1 AND 2000),
  notice_hash text NOT NULL CHECK (notice_hash ~ '^[0-9a-f]{64}$'),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rec_screen_consents_user_idx ON rec_screen_consents (tenant_id, user_id, id DESC);

CREATE TABLE rec_call_pauses (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  call_id     text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  kind        text NOT NULL CHECK (kind IN ('payment', 'agent', 'stopped')),
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz CHECK (ended_at >= started_at)
);
CREATE INDEX rec_call_pauses_call_idx ON rec_call_pauses (tenant_id, call_id, started_at);
CREATE UNIQUE INDEX rec_call_pauses_open_idx ON rec_call_pauses (tenant_id, call_id, kind) WHERE ended_at IS NULL;

CREATE TABLE rec_screen_parts (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  recording_id     uuid NOT NULL,
  call_id          text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 100),
  user_id          uuid NOT NULL,
  extension        text CHECK (extension ~ '^[0-9]{2,8}$'),
  path             text NOT NULL CHECK (path ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$' AND path !~ '(^|/)\.\.?(/|$)'),
  mime             text NOT NULL CHECK (mime IN ('video/webm', 'video/mp4')),
  started_at       timestamptz NOT NULL,
  ended_at         timestamptz NOT NULL CHECK (ended_at > started_at),
  size_bytes       bigint NOT NULL CHECK (size_bytes > 0),
  sha256           text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  enc_key_id       text NOT NULL CHECK (enc_key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  status           text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'deleted')),
  deleted_at       timestamptz,
  deleted_reason   text CHECK (deleted_reason IN ('retention', 'manual', 'pause')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, path),
  FOREIGN KEY (tenant_id, recording_id) REFERENCES rec_recordings (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX rec_screen_parts_call_idx ON rec_screen_parts (tenant_id, call_id, started_at) WHERE status = 'ready';
CREATE INDEX rec_screen_parts_recording_idx ON rec_screen_parts (tenant_id, recording_id) WHERE status = 'ready';
CREATE INDEX rec_screen_parts_due_idx ON rec_screen_parts (tenant_id, started_at) WHERE status = 'ready';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rec_screen_policies', 'rec_screen_consents', 'rec_call_pauses', 'rec_screen_parts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON rec_screen_policies, rec_call_pauses, rec_screen_parts TO zen_app;
GRANT SELECT, INSERT ON rec_screen_consents TO zen_app;

-- Changes to the policy show in the settings history, next to the recording policy (094).
SELECT cfg_track_table('rec_screen_policies', 'Phone system', 'Screen recording policy');
