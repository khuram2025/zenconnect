-- 133: teams, channels and threaded posts for team chat (services/collab, ADR 0015 section "Teams and
-- channels"). The console's Team page shows chats and teams in one list, the way workplace chat apps do.
-- Owner: services/collab. Depends on 017 (collab tables).
--
--   * A team is a named set of people (owners and members), public (anyone in the company can find and
--     join it) or private (owners add people).
--   * A channel is a conversation of kind 'channel' that belongs to a team. Every team member is a member
--     of every channel of the team, so unread counts, read markers, search and the live stream work as they
--     do for chats. Each team has one General channel (is_general), made with the team.
--   * In a channel, a post can start a thread: replies carry thread_root (the post). bumped_seq on a post is
--     the seq of its newest reply, so a post with a new reply moves to the bottom of the channel.
--   * Any text message can be flagged important or urgent; a channel post can have a subject.
--   * kind 'meeting' is a "Meet now" card (meeting code and title in meta) posted to a chat or channel.
-- Additive: existing chats keep working, and the column defaults keep existing rows valid.

CREATE TABLE collab_teams (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description  text CHECK (length(description) <= 500),
  visibility   text NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  color        text NOT NULL DEFAULT 'indigo'
               CHECK (color IN ('indigo', 'violet', 'sky', 'teal', 'emerald', 'amber', 'rose', 'slate')),
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (created_by, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX collab_teams_name ON collab_teams (tenant_id, lower(name));

CREATE TABLE collab_team_members (
  tenant_id  uuid NOT NULL,
  team_id    uuid NOT NULL,
  user_id    uuid NOT NULL,
  role       text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, team_id, user_id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES collab_teams (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES web_users (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX collab_team_members_user_idx ON collab_team_members (tenant_id, user_id);

-- Channels are conversations of a team.
ALTER TABLE collab_conversations ADD COLUMN team_id uuid;
ALTER TABLE collab_conversations ADD COLUMN is_general boolean NOT NULL DEFAULT false;
ALTER TABLE collab_conversations DROP CONSTRAINT collab_conversations_kind_check;
ALTER TABLE collab_conversations ADD CONSTRAINT collab_conversations_kind_check
  CHECK (kind IN ('direct', 'group', 'announcement', 'channel'));
ALTER TABLE collab_conversations ADD CONSTRAINT collab_conversations_team_check
  CHECK ((kind = 'channel') = (team_id IS NOT NULL) AND (NOT is_general OR kind = 'channel'));
ALTER TABLE collab_conversations ADD CONSTRAINT collab_conversations_team_fk
  FOREIGN KEY (tenant_id, team_id) REFERENCES collab_teams (tenant_id, id) ON DELETE CASCADE;
CREATE UNIQUE INDEX collab_channels_name ON collab_conversations (tenant_id, team_id, lower(title)) WHERE kind = 'channel';
CREATE UNIQUE INDEX collab_channels_general ON collab_conversations (tenant_id, team_id) WHERE is_general;

-- Threads, subjects, importance and meeting cards.
ALTER TABLE collab_messages ADD COLUMN thread_root uuid;
ALTER TABLE collab_messages ADD COLUMN bumped_seq bigint;
ALTER TABLE collab_messages ADD COLUMN subject text CHECK (length(subject) <= 120);
ALTER TABLE collab_messages ADD COLUMN priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'important', 'urgent'));
ALTER TABLE collab_messages DROP CONSTRAINT collab_messages_kind_check;
ALTER TABLE collab_messages ADD CONSTRAINT collab_messages_kind_check CHECK (kind IN ('text', 'system', 'call', 'meeting'));
ALTER TABLE collab_messages ADD CONSTRAINT collab_messages_thread_fk
  FOREIGN KEY (tenant_id, thread_root) REFERENCES collab_messages (tenant_id, id) ON DELETE CASCADE;
ALTER TABLE collab_messages ADD CONSTRAINT collab_messages_thread_check CHECK (thread_root IS NULL OR bumped_seq IS NULL);
CREATE INDEX collab_messages_thread_idx ON collab_messages (tenant_id, thread_root, seq) WHERE thread_root IS NOT NULL;
-- Channel posts newest activity last: the post's own seq, or its newest reply's.
CREATE INDEX collab_messages_posts_idx ON collab_messages (tenant_id, conversation_id, (coalesce(bumped_seq, seq)))
  WHERE thread_root IS NULL;

ALTER TABLE collab_teams         ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_teams         FORCE  ROW LEVEL SECURITY;
ALTER TABLE collab_team_members  ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_team_members  FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON collab_teams
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON collab_team_members
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON collab_teams, collab_team_members TO zen_app;
