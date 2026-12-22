-- 164: workforce management, step 2: time off and shift trades (ADR 0036). Adherence needs no table: it compares
-- wfm_published_shifts with acd_agent_state_log when it is asked for.
--
-- Owner: services/web-admin (routes/workforce.ts). Depends on 163.
--
--   * Approved time off is laid over the shifts; it never changes or deletes one, so cancelling it brings the
--     shift back.
--   * A trade gives a published shift to a colleague ('give', to a named one or to whoever accepts first) or
--     exchanges two ('swap'). It keeps the times it was offered with: if a shift changes before the trade is
--     done, the trade can no longer go through.

CREATE TABLE wfm_time_off (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  agent_id       uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('vacation', 'sick', 'personal', 'other')),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  all_day        boolean NOT NULL DEFAULT true,
  note           text CHECK (length(note) <= 500),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'cancelled')),
  requested_by   uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text CHECK (length(decision_note) <= 500),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '367 days'),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_time_off_overlap EXCLUDE USING gist (agent_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
    WHERE (status IN ('pending', 'approved'))
);
CREATE INDEX wfm_time_off_time_idx ON wfm_time_off (tenant_id, starts_at);
CREATE INDEX wfm_time_off_pending_idx ON wfm_time_off (tenant_id) WHERE status = 'pending';

CREATE TABLE wfm_shift_trades (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('give', 'swap')),
  from_agent        uuid NOT NULL,
  to_agent          uuid,                   -- null: open to colleagues until one accepts
  shift_id          uuid NOT NULL,          -- wfm_published_shifts.id; no key, so the history outlives the shift
  shift_starts_at   timestamptz NOT NULL,
  shift_ends_at     timestamptz NOT NULL,
  return_shift_id   uuid,
  return_starts_at  timestamptz,
  return_ends_at    timestamptz,
  note              text CHECK (length(note) <= 500),
  -- offered: waits for the colleague. accepted: waits for a supervisor. approved: the shifts changed hands.
  status            text NOT NULL DEFAULT 'offered' CHECK (status IN ('offered', 'accepted', 'approved', 'declined', 'cancelled')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at       timestamptz,
  closed_by         uuid,
  closed_at         timestamptz,
  closed_note       text CHECK (length(closed_note) <= 500),
  CHECK ((kind = 'swap') = (return_shift_id IS NOT NULL)),
  CHECK (kind = 'give' OR (to_agent IS NOT NULL AND return_starts_at IS NOT NULL AND return_ends_at IS NOT NULL)),
  CHECK (status NOT IN ('accepted', 'approved') OR to_agent IS NOT NULL),
  CHECK (to_agent IS DISTINCT FROM from_agent),
  FOREIGN KEY (tenant_id, from_agent) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, to_agent) REFERENCES acd_agents (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX wfm_shift_trades_open_key ON wfm_shift_trades (shift_id) WHERE status IN ('offered', 'accepted');
CREATE INDEX wfm_shift_trades_status_idx ON wfm_shift_trades (tenant_id, status, created_at);
CREATE INDEX wfm_shift_trades_from_idx ON wfm_shift_trades (from_agent);
CREATE INDEX wfm_shift_trades_to_idx ON wfm_shift_trades (to_agent);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['wfm_time_off', 'wfm_shift_trades']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
-- Requests are history: they are closed, never deleted.
GRANT SELECT, INSERT, UPDATE ON wfm_time_off, wfm_shift_trades TO zen_app;
