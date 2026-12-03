-- 010: digital channels: customers and their identities, channel accounts (web chat
-- widgets, WhatsApp numbers, email mailboxes), conversations, messages (with the
-- outbound retry queue) and attachments. See docs/adr/0009-digital-channels.md.
-- Owner: services/channels. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 002 (tenants, cdrs) and 005 (role zen_definer).
--
-- Design:
--   * Every table carries tenant_id with ENABLE + FORCE row-level security on
--     app_current_tenant(); the service connects as zen_app.
--   * Account secrets (WhatsApp token and app secret, mailbox password) are stored only as
--     AES-256-GCM ciphertext; the key is in the service's .env, never in the database.
--   * Unauthenticated entry points (widget key, WhatsApp webhook) and background work across
--     tenants (outbox, mailbox polling, offer timers) resolve ids through SECURITY DEFINER
--     functions owned by the NOLOGIN, non-superuser role zen_definer (pattern from 003/005),
--     which return ids only.
--   * Message text and customer handles are personal data (ADR 0003 section 3).

CREATE TABLE chn_customers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  display_name  text CHECK (length(display_name) <= 200),
  language      text CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  merged_into   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, merged_into) REFERENCES chn_customers (tenant_id, id) ON DELETE SET NULL (merged_into)
);
CREATE INDEX chn_customers_tenant_idx ON chn_customers (tenant_id, created_at DESC, id);

-- phone: E.164 (voice, WhatsApp, SMS); email: lower case; web_visitor: widget visitor id.
CREATE TABLE chn_customer_identities (
  tenant_id    uuid NOT NULL,
  customer_id  uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('phone', 'email', 'web_visitor')),
  value        text NOT NULL CHECK (length(value) BETWEEN 1 AND 320),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, value),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES chn_customers (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_customer_identities_customer_idx ON chn_customer_identities (tenant_id, customer_id);

-- One row per entry point. public_key is the unguessable id in public URLs
-- (widget key, WhatsApp webhook path); it is not a secret but must not be enumerable.
CREATE TABLE chn_accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('chat', 'whatsapp', 'email')),
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  public_key         text NOT NULL UNIQUE CHECK (public_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  enabled            boolean NOT NULL DEFAULT true,
  config             jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'),
  secret_key_id      text,
  secret_ciphertext  bytea,
  secret_fields      text[] NOT NULL DEFAULT '{}',
  status             text NOT NULL DEFAULT 'unchecked'
                       CHECK (status IN ('unchecked', 'ok', 'degraded', 'down')),
  status_detail      text CHECK (length(status_detail) <= 500),
  last_checked_at    timestamptz,
  poll_state         jsonb NOT NULL DEFAULT '{}',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id),
  CHECK ((secret_ciphertext IS NULL) = (secret_key_id IS NULL))
);

CREATE TABLE chn_conversations (
  id                        uuid PRIMARY KEY,
  tenant_id                 uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  account_id                uuid NOT NULL,
  channel                   text NOT NULL CHECK (channel IN ('chat', 'whatsapp', 'email')),
  customer_id               uuid NOT NULL,
  status                    text NOT NULL
                              CHECK (status IN ('bot', 'queued', 'offered', 'assigned', 'backlog', 'closed')),
  subject                   text CHECK (length(subject) <= 500),
  language                  text,
  priority                  smallint CHECK (priority BETWEEN 0 AND 9),
  required_skills           text[] NOT NULL DEFAULT '{}',
  queue_name                text,
  queue_id                  uuid,
  contact_id                uuid,
  offer_attempt             integer NOT NULL DEFAULT 0,
  offer_agent_id            uuid,
  offer_user_id             uuid,
  offer_expires_at          timestamptz,
  agent_id                  uuid,
  user_id                   uuid,
  last_agent_id             uuid,
  -- email: Message-ID of the first message; whatsapp: customer wa_id; chat: visitor id
  external_thread           text CHECK (length(external_thread) <= 998),
  last_customer_message_at  timestamptz,
  last_message_at           timestamptz,
  first_response_at         timestamptz,
  assigned_at               timestamptz,
  closed_at                 timestamptz,
  close_reason              text CHECK (close_reason IN
                              ('closed_by_agent', 'closed_by_customer', 'expired', 'bot_resolved', 'overflow')),
  disposition               text CHECK (length(disposition) <= 100),
  note                      text CHECK (length(note) <= 4000),
  bot_turns                 integer NOT NULL DEFAULT 0,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- History is kept: an account with conversations cannot be deleted, only disabled.
  FOREIGN KEY (tenant_id, account_id) REFERENCES chn_accounts (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES chn_customers (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_conversations_list_idx ON chn_conversations (tenant_id, status, last_message_at DESC);
CREATE INDEX chn_conversations_user_idx ON chn_conversations (tenant_id, user_id, status) WHERE user_id IS NOT NULL;
CREATE INDEX chn_conversations_customer_idx ON chn_conversations (tenant_id, customer_id, created_at DESC);
CREATE INDEX chn_conversations_thread_idx ON chn_conversations (tenant_id, account_id, external_thread);
CREATE INDEX chn_conversations_offer_idx ON chn_conversations (offer_expires_at) WHERE status = 'offered';
CREATE INDEX chn_conversations_open_idx ON chn_conversations (last_message_at) WHERE status <> 'closed';
CREATE INDEX chn_conversations_backlog_idx ON chn_conversations (updated_at) WHERE status = 'backlog';

-- Messages in and out. Outbound rows double as the retry queue: status 'queued' with
-- next_attempt_at, retried with backoff until the provider accepts them or they expire.
CREATE TABLE chn_messages (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  account_id       uuid NOT NULL,
  direction        text NOT NULL CHECK (direction IN ('in', 'out')),
  author           text NOT NULL CHECK (author IN ('customer', 'agent', 'bot', 'system')),
  agent_user_id    uuid,
  agent_id         uuid,
  text             text NOT NULL DEFAULT '' CHECK (length(text) <= 65536),
  html             text CHECK (length(html) <= 1048576),
  content          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(content) = 'object'),
  external_id      text CHECK (length(external_id) <= 998),
  status           text NOT NULL CHECK (status IN ('received', 'queued', 'sent', 'delivered', 'read', 'failed')),
  error            text CHECK (length(error) <= 500),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES chn_conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, account_id) REFERENCES chn_accounts (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX chn_messages_conversation_idx ON chn_messages (tenant_id, conversation_id, created_at, id);
-- Inbound de-duplication (webhook retries, IMAP re-reads) and status updates by provider id.
CREATE UNIQUE INDEX chn_messages_external_key ON chn_messages (tenant_id, account_id, direction, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX chn_messages_outbox_idx ON chn_messages (next_attempt_at) WHERE status = 'queued';

CREATE TABLE chn_attachments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  message_id    uuid NOT NULL,
  filename      text NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  content_type  text NOT NULL CHECK (length(content_type) <= 255),
  size          integer NOT NULL CHECK (size BETWEEN 0 AND 26214400),
  content       bytea,
  external_ref  text CHECK (length(external_ref) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES chn_messages (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_attachments_message_idx ON chn_attachments (tenant_id, message_id);

ALTER TABLE chn_customers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_customers           FORCE  ROW LEVEL SECURITY;
ALTER TABLE chn_customer_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_customer_identities FORCE  ROW LEVEL SECURITY;
ALTER TABLE chn_accounts            ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_accounts            FORCE  ROW LEVEL SECURITY;
ALTER TABLE chn_conversations       ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_conversations       FORCE  ROW LEVEL SECURITY;
ALTER TABLE chn_messages            ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_messages            FORCE  ROW LEVEL SECURITY;
ALTER TABLE chn_attachments         ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_attachments         FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON chn_customers
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON chn_customer_identities
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON chn_accounts
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON chn_conversations
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON chn_messages
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON chn_attachments
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON chn_customers, chn_customer_identities, chn_accounts,
  chn_conversations, chn_messages, chn_attachments TO zen_app;

-- zen_definer reads only the id columns the functions below need.
CREATE POLICY definer_read ON chn_accounts      FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_read ON chn_conversations FOR SELECT TO zen_definer USING (true);
CREATE POLICY definer_read ON chn_messages      FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, kind, public_key, enabled) ON chn_accounts TO zen_definer;
GRANT SELECT (id, tenant_id, channel, status, offer_expires_at, last_message_at, updated_at) ON chn_conversations TO zen_definer;
GRANT SELECT (id, tenant_id, status, next_attempt_at) ON chn_messages TO zen_definer;

-- Public entry point -> (tenant, account). Only enabled accounts of the given kind.
CREATE FUNCTION chn_account_by_public_key(p_kind text, p_key text)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT a.tenant_id, a.id FROM public.chn_accounts a
   WHERE a.kind = p_kind AND a.public_key = p_key AND a.enabled
$$;

-- Enabled accounts of a kind across tenants (mailbox pollers, health checks).
CREATE FUNCTION chn_active_accounts(p_kind text)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT a.tenant_id, a.id FROM public.chn_accounts a WHERE a.kind = p_kind AND a.enabled
$$;

-- Outbound messages due for (re)delivery.
CREATE FUNCTION chn_due_outbox(p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT m.tenant_id, m.id FROM public.chn_messages m
   WHERE m.status = 'queued' AND m.next_attempt_at <= now()
   ORDER BY m.next_attempt_at
   LIMIT least(greatest(p_limit, 1), 500)
$$;

-- Work for the timer loop: offers whose time ran out, chat and WhatsApp conversations idle
-- since p_idle_before (the service applies each account's own idle limit), and backlog
-- conversations last touched before p_retry_before (re-offered to the ACD).
CREATE FUNCTION chn_due_conversations(p_idle_before timestamptz, p_retry_before timestamptz, p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status = 'offered' AND c.offer_expires_at <= now()
    LIMIT least(greatest(p_limit, 1), 500))
  UNION
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status <> 'closed' AND c.channel IN ('chat', 'whatsapp') AND c.last_message_at < p_idle_before
    ORDER BY c.last_message_at
    LIMIT least(greatest(p_limit, 1), 500))
  UNION
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status = 'backlog' AND c.updated_at < p_retry_before
    ORDER BY c.updated_at
    LIMIT least(greatest(p_limit, 1), 500))
$$;

ALTER FUNCTION chn_account_by_public_key(text, text) OWNER TO zen_definer;
ALTER FUNCTION chn_active_accounts(text) OWNER TO zen_definer;
ALTER FUNCTION chn_due_outbox(integer) OWNER TO zen_definer;
ALTER FUNCTION chn_due_conversations(timestamptz, timestamptz, integer) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION chn_account_by_public_key(text, text), chn_active_accounts(text),
  chn_due_outbox(integer), chn_due_conversations(timestamptz, timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chn_account_by_public_key(text, text), chn_active_accounts(text),
  chn_due_outbox(integer), chn_due_conversations(timestamptz, timestamptz, integer) TO zen_app;
