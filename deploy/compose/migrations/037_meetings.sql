-- 037: Meetings (video meetings on the appliance's LiveKit SFU) for services/web-admin.
-- Owner: web-admin (routes/meetings.ts) as zen_app, under RLS. LiveKit itself stores nothing.
-- Plan: https://claude.ai/artifact/P4HN8MaWVHJWjw1n4jfgRd
--
--  - meetings: one row per meeting (instant "Meet now", scheduled, or one made from a call).
--    The join code is global (guest links carry no company), so guests resolve it through
--    meeting_resolve_code(), a SECURITY DEFINER function that returns ids only.
--  - meeting_invitees: colleagues (user_id) and outside people (email) invited, with their answer.
--  - meeting_lobby: people waiting to be let in (guests, or everyone when the lobby rule says so).
--    The browser holds a random ticket; only its SHA-256 is stored.
--  - meeting_attendance: who joined and left, from LiveKit's webhooks and the join API.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 002 and 003.

CREATE TABLE meetings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- 10 lower-case letters, shown as abc-defg-hij. Unique across all companies.
  code                text NOT NULL UNIQUE CHECK (code ~ '^[a-z]{10}$'),
  title               text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  description         text CHECK (length(description) <= 4000),
  kind                text NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('instant', 'scheduled', 'call')),
  organizer_id        uuid,
  starts_at           timestamptz,
  duration_minutes    integer NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 5 AND 1440),
  time_zone           text CHECK (length(time_zone) <= 64),
  recurrence          text CHECK (recurrence IN ('daily', 'weekdays', 'weekly', 'monthly')),
  recurrence_until    date,
  -- Who waits in the lobby: nobody, guests only (default), or everyone except hosts.
  lobby               text NOT NULL DEFAULT 'guests' CHECK (lobby IN ('nobody', 'guests', 'everyone')),
  allow_guests        boolean NOT NULL DEFAULT true,
  -- Digits shown in the invite; guests type it, colleagues never need it.
  passcode            text CHECK (passcode ~ '^[0-9]{4,10}$'),
  mute_on_entry       boolean NOT NULL DEFAULT false,
  camera_off_on_entry boolean NOT NULL DEFAULT false,
  chat_enabled        boolean NOT NULL DEFAULT true,
  -- Only hosts may share their screen when false.
  attendees_can_share boolean NOT NULL DEFAULT true,
  locked              boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'ended', 'cancelled')),
  started_at          timestamptz,
  ended_at            timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  CHECK (kind <> 'scheduled' OR starts_at IS NOT NULL),
  CHECK (recurrence IS NULL OR starts_at IS NOT NULL),
  FOREIGN KEY (organizer_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (organizer_id)
);
CREATE INDEX meetings_upcoming_idx ON meetings (tenant_id, starts_at) WHERE status IN ('scheduled', 'live');
CREATE INDEX meetings_organizer_idx ON meetings (tenant_id, organizer_id, created_at DESC);

CREATE TABLE meeting_invitees (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  meeting_id  uuid NOT NULL,
  user_id     uuid,
  email       text CHECK (email = lower(email) AND email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  name        text CHECK (length(name) BETWEEN 1 AND 120),
  -- cohost = same controls as the organizer.
  role        text NOT NULL DEFAULT 'attendee' CHECK (role IN ('cohost', 'attendee')),
  response    text NOT NULL DEFAULT 'none' CHECK (response IN ('none', 'accepted', 'tentative', 'declined')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (email IS NULL)),
  FOREIGN KEY (meeting_id, tenant_id) REFERENCES meetings (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX meeting_invitees_user_key ON meeting_invitees (tenant_id, meeting_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX meeting_invitees_email_key ON meeting_invitees (tenant_id, meeting_id, email) WHERE email IS NOT NULL;
CREATE INDEX meeting_invitees_user_idx ON meeting_invitees (tenant_id, user_id) WHERE user_id IS NOT NULL;

CREATE TABLE meeting_lobby (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  meeting_id   uuid NOT NULL,
  ticket_hash  bytea NOT NULL UNIQUE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  user_id      uuid,
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'admitted', 'denied', 'left')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  seen_at      timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  decided_by   uuid,
  FOREIGN KEY (meeting_id, tenant_id) REFERENCES meetings (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX meeting_lobby_waiting_idx ON meeting_lobby (tenant_id, meeting_id) WHERE status = 'waiting';

CREATE TABLE meeting_attendance (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  meeting_id  uuid NOT NULL,
  -- LiveKit identity: u:<user id> or g:<lobby id>.
  identity    text NOT NULL CHECK (length(identity) <= 80),
  user_id     uuid,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  guest       boolean NOT NULL DEFAULT false,
  joined_at   timestamptz NOT NULL DEFAULT now(),
  left_at     timestamptz,
  FOREIGN KEY (meeting_id, tenant_id) REFERENCES meetings (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (user_id)
);
CREATE INDEX meeting_attendance_meeting_idx ON meeting_attendance (tenant_id, meeting_id, joined_at);
CREATE INDEX meeting_attendance_open_idx ON meeting_attendance (tenant_id, meeting_id, identity) WHERE left_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['meetings', 'meeting_invitees', 'meeting_lobby', 'meeting_attendance']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL
                      USING (tenant_id = app_current_tenant())
                      WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON meetings, meeting_invitees, meeting_lobby, meeting_attendance TO zen_app;

-- Guest links and LiveKit webhooks carry no company: they resolve a code or room to its ids here.
-- zen_definer sees only the id columns, and only through these two functions.
CREATE POLICY definer_resolve ON meetings FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, code) ON meetings TO zen_definer;

CREATE FUNCTION meeting_resolve_code(p_code text) RETURNS TABLE (tenant_id uuid, meeting_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT m.tenant_id, m.id FROM meetings m WHERE m.code = lower(p_code) $$;
ALTER FUNCTION meeting_resolve_code(text) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION meeting_resolve_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION meeting_resolve_code(text) TO zen_app;

CREATE FUNCTION meeting_resolve_id(p_id uuid) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT m.tenant_id FROM meetings m WHERE m.id = p_id $$;
ALTER FUNCTION meeting_resolve_id(uuid) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION meeting_resolve_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION meeting_resolve_id(uuid) TO zen_app;
