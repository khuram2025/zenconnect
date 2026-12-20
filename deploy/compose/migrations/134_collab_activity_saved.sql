-- 134: Activity feed and saved messages for team chat (services/collab).
-- Owner: services/collab. Depends on 017 and 133.
--
--   * Activity lists what concerns a person: @mentions, replies in threads they started or replied in, and
--     reactions to their messages. activity_seen_at marks how far they have looked (the badge counts newer
--     items). Nothing new is stored per event: the feed is read from the messages and reactions.
--   * Saved messages are a personal bookmark list ("Save this message").
-- Additive.

ALTER TABLE collab_profiles ADD COLUMN activity_seen_at timestamptz;

CREATE TABLE collab_saved (
  tenant_id   uuid NOT NULL,
  user_id     uuid NOT NULL,
  message_id  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, message_id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES collab_messages (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);

-- The feed's reads: mentions of a person, a person's own messages (threads and reactions), recent reactions.
CREATE INDEX collab_messages_mentions_idx ON collab_messages USING gin (mentions) WHERE deleted_at IS NULL;
CREATE INDEX collab_messages_sender_idx ON collab_messages (tenant_id, sender_id, created_at);
CREATE INDEX collab_reactions_recent_idx ON collab_reactions (tenant_id, created_at);

ALTER TABLE collab_saved ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_saved FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON collab_saved
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON collab_saved TO zen_app;
