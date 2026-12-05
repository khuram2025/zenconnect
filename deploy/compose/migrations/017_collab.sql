-- 017: presence and internal team chat for agents and staff (services/collab).
-- See docs/adr/0015-presence-and-team-chat.md.
-- Owner: services/collab. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 002 (tenants), 003 (web_users) and 006 (UNIQUE (id, tenant_id) on web_users).
--
-- Design:
--   * Every table carries tenant_id with ENABLE + FORCE row-level security on
--     app_current_tenant(); the service connects as zen_app.
--   * People are web_users rows (no parallel user table). collab_profiles holds only what
--     collab adds: the status a person picked, their status message and chat preferences.
--   * Live presence (connected apps, calls, queue state) is kept in memory by the service and
--     is not stored here.
--   * Conversations are internal only (staff to staff). Customer chat, WhatsApp and email stay
--     in services/channels (ADR 0009).
--   * Message text and file contents are personal data; events on NATS carry ids, never text.

CREATE TABLE collab_profiles (
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  -- What the person picked. 'auto' = follow the apps and the phone (the default).
  status          text NOT NULL DEFAULT 'auto'
                  CHECK (status IN ('auto', 'available', 'busy', 'dnd', 'away', 'offline')),
  status_until    timestamptz,
  message         text CHECK (length(message) <= 140),
  message_emoji   text CHECK (length(message_emoji) <= 16),
  message_until   timestamptz,
  title           text CHECK (length(title) <= 80),
  department      text CHECK (length(department) <= 80),
  -- Chat notification preferences: {"sound": true, "desktop": true, "previews": true}.
  prefs           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(prefs) = 'object'),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE collab_favorites (
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  target_user_id  uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, target_user_id),
  CHECK (user_id <> target_user_id),
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (target_user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE collab_conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- direct = two people; group = named group anyone in it can post to;
  -- announcement = only owners (supervisors) post, members read and react.
  kind             text NOT NULL CHECK (kind IN ('direct', 'group', 'announcement')),
  title            text CHECK (length(title) BETWEEN 1 AND 80),
  topic            text CHECK (length(topic) <= 250),
  -- direct only: the two user ids, sorted and joined with ':', so a pair has one conversation.
  direct_key       text,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_seq         bigint NOT NULL DEFAULT 0,
  last_message_at  timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((kind = 'direct') = (direct_key IS NOT NULL)),
  CHECK (kind = 'direct' OR title IS NOT NULL),
  FOREIGN KEY (created_by, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX collab_conversations_direct_key ON collab_conversations (tenant_id, direct_key) WHERE direct_key IS NOT NULL;

CREATE TABLE collab_members (
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  user_id          uuid NOT NULL,
  role             text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  joined_at        timestamptz NOT NULL DEFAULT now(),
  last_read_seq    bigint NOT NULL DEFAULT 0,
  last_read_at     timestamptz,
  muted            boolean NOT NULL DEFAULT false,
  pinned           boolean NOT NULL DEFAULT false,
  -- A closed direct chat; it comes back on the next message.
  hidden           boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, conversation_id, user_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES collab_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX collab_members_user_idx ON collab_members (tenant_id, user_id);

CREATE TABLE collab_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  seq              bigint NOT NULL,
  sender_id        uuid,
  -- text = written by a person; system = member added, renamed and so on; call = a shared call card.
  kind             text NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'system', 'call')),
  body             text NOT NULL DEFAULT '' CHECK (length(body) <= 8000),
  reply_to         uuid,
  mentions         uuid[] NOT NULL DEFAULT '{}',
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(meta) = 'object'),
  client_id        text CHECK (length(client_id) <= 64),
  created_at       timestamptz NOT NULL DEFAULT now(),
  edited_at        timestamptz,
  deleted_at       timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, conversation_id, seq),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES collab_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (sender_id)
);
-- Retried sends with the same client_id return the first message.
CREATE UNIQUE INDEX collab_messages_client_key ON collab_messages (tenant_id, conversation_id, sender_id, client_id)
  WHERE client_id IS NOT NULL;
CREATE INDEX collab_messages_search_idx ON collab_messages USING gin (to_tsvector('simple', body))
  WHERE deleted_at IS NULL;

CREATE TABLE collab_reactions (
  tenant_id   uuid NOT NULL,
  message_id  uuid NOT NULL,
  user_id     uuid NOT NULL,
  emoji       text NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, message_id, user_id, emoji),
  FOREIGN KEY (tenant_id, message_id) REFERENCES collab_messages (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE collab_files (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  -- Set when the file is sent in a message; unsent uploads are removed after a day.
  message_id       uuid,
  uploader_id      uuid,
  filename         text NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  content_type     text NOT NULL CHECK (length(content_type) <= 255),
  size             integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  width            integer,
  height           integer,
  content          bytea NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES collab_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, message_id) REFERENCES collab_messages (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (uploader_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (uploader_id)
);
CREATE INDEX collab_files_message_idx ON collab_files (tenant_id, message_id);
CREATE INDEX collab_files_unsent_idx ON collab_files (created_at) WHERE message_id IS NULL;

ALTER TABLE collab_profiles       ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_profiles       FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_favorites      ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_favorites      FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_conversations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_conversations  FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_members        ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_members        FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_messages       ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_messages       FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_reactions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_reactions      FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_files          ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_files          FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON collab_profiles
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_favorites
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_conversations
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_members
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_messages
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_reactions
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_files
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON collab_profiles, collab_favorites, collab_conversations,
  collab_members, collab_messages, collab_reactions, collab_files TO zen_app;

-- Removing unsent uploads runs across tenants; zen_definer sees only the columns it needs.
CREATE POLICY definer_cleanup ON collab_files FOR ALL TO zen_definer USING (message_id IS NULL);
GRANT SELECT (id, tenant_id, message_id, created_at), DELETE ON collab_files TO zen_definer;

CREATE FUNCTION collab_delete_unsent_files(older_than interval) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
    WITH d AS (DELETE FROM collab_files WHERE message_id IS NULL AND created_at < now() - older_than RETURNING 1)
    SELECT count(*)::integer FROM d
  $$;
ALTER FUNCTION collab_delete_unsent_files(interval) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION collab_delete_unsent_files(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION collab_delete_unsent_files(interval) TO zen_app;

-- Tenants that have people, for the presence engine's start-up (ids only).
CREATE FUNCTION collab_tenants() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT DISTINCT tenant_id FROM web_users WHERE tenant_id IS NOT NULL $$;
ALTER FUNCTION collab_tenants() OWNER TO zen_definer;
REVOKE ALL ON FUNCTION collab_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION collab_tenants() TO zen_app;
