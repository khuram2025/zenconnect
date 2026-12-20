-- Email replies drafted by an AI agent, sent only after a person approves them (build plan P4-05, ADR 0030 s5).
--
-- When an AI agent answers an email conversation it writes a draft here instead of sending. The conversation
-- goes to the mailbox's queue like any email; the inbox shows "Draft ready", and the person who handles it (or
-- a supervisor) approves the draft as it is or edited, or discards it. Approving sends the reply as that
-- person's message. Only an administrator can let a mailbox send AI replies without approval
-- (channel account config bot.email_auto_send); then no draft is written.
--
-- At most one draft per conversation is ready at a time: a newer draft supersedes the older one.
-- Tenant table under FORCE RLS on app_current_tenant(); the service connects as zen_app.

CREATE TABLE chn_ai_drafts (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id      uuid NOT NULL,
  reply_to_message_id  uuid,                                  -- the customer's message it answers
  agent_id             text NOT NULL CHECK (agent_id ~ '^[a-z][a-z0-9_-]{1,39}$'),
  agent_version        integer CHECK (agent_version > 0),
  subject              text CHECK (length(subject) <= 500),
  text                 text NOT NULL CHECK (length(text) BETWEEN 1 AND 65536),
  status               text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'sent', 'discarded', 'superseded')),
  edited               boolean NOT NULL DEFAULT false,         -- the person changed the text before sending
  sent_message_id      uuid,
  decided_by           uuid,                                   -- web user who approved or discarded it
  decided_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'sent') = (sent_message_id IS NOT NULL)),
  CHECK ((status IN ('sent', 'discarded')) = (decided_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES chn_conversations (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX chn_ai_drafts_ready_key ON chn_ai_drafts (tenant_id, conversation_id) WHERE status = 'ready';
CREATE INDEX chn_ai_drafts_conversation_idx ON chn_ai_drafts (tenant_id, conversation_id, created_at);

ALTER TABLE chn_ai_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_ai_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_ai_drafts
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON chn_ai_drafts TO zen_app;

-- Reporting: how many AI drafts were sent as written, edited or discarded (no text, no people).
GRANT SELECT (tenant_id, conversation_id, agent_id, agent_version, status, edited, created_at, decided_at)
  ON chn_ai_drafts TO zen_report_reader;
