-- 009: ACD for chat, WhatsApp and email (ADR 0005 section 11) and dialer
-- additions (play overflow target, queue auto-answer).
-- Owner: services/acd. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 006.

-- Queues: which channels they take; a number only when they take voice.
ALTER TABLE acd_queues
  ADD COLUMN channels text[] NOT NULL DEFAULT '{voice}'
    CHECK (cardinality(channels) > 0 AND channels <@ ARRAY['voice', 'chat', 'whatsapp', 'email']),
  -- Voice bridges carry auto_answer, digital offers carry auto_accept (campaign queues).
  ADD COLUMN auto_answer boolean NOT NULL DEFAULT false,
  ALTER COLUMN number DROP NOT NULL,
  ADD CONSTRAINT acd_queues_voice_number_check CHECK (number IS NOT NULL OR NOT ('voice' = ANY (channels)));

-- Overflow may play a prompt and hang up (value = prompt id).
ALTER TABLE acd_queues DROP CONSTRAINT IF EXISTS acd_queues_overflow_type_check;
ALTER TABLE acd_queues ADD CONSTRAINT acd_queues_overflow_type_check
  CHECK (overflow_type IN ('queue', 'extension', 'voicemail', 'ivr', 'play', 'hangup'));

-- Agents: parallel contacts per channel; agents without a phone take digital
-- contacts only and are reached through their web user.
ALTER TABLE acd_agents
  ADD COLUMN capacity jsonb NOT NULL DEFAULT '{"voice": 1, "chat": 3, "whatsapp": 3, "email": 2}'
    CHECK (jsonb_typeof(capacity) = 'object'),
  ALTER COLUMN sip_subscriber_id DROP NOT NULL;

-- Contacts: a call or a conversation.
ALTER TABLE acd_contacts
  ADD COLUMN channel text NOT NULL DEFAULT 'voice' CHECK (channel IN ('voice', 'chat', 'whatsapp', 'email')),
  ADD COLUMN conversation_id text,
  ADD COLUMN preferred_agent_id uuid,
  ALTER COLUMN call_id DROP NOT NULL,
  ADD CONSTRAINT acd_contacts_channel_key_check CHECK (
    CASE WHEN channel = 'voice' THEN call_id IS NOT NULL ELSE conversation_id IS NOT NULL END);
CREATE INDEX acd_contacts_conversation_idx ON acd_contacts (tenant_id, conversation_id)
  WHERE conversation_id IS NOT NULL;
