-- 053: branded web chat links for a queue or a department, and offers to several agents at once
-- (first agent to accept, ACD queues with chat_assignment = first_responder from 052).
-- Owner: services/channels (ADR 0009 section "Chat links"). Applied by migrate.sh in a transaction.
-- Depends on 010 (chn_*), 029, 033 (departments) and 008 (roles).

-- A chat link is a hosted chat page at /l/<alias> that asks for a name and an e-mail before the
-- first message and routes the chat to one ACD queue. Links are private until published: an
-- unpublished, expired or disabled link answers exactly like an unknown alias (404).
CREATE TABLE chn_chat_links (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- The web chat account the conversations belong to (history, idle rules, offline text).
  account_id     uuid NOT NULL,
  -- Lowercase letters, digits and inner hyphens, 3-48 characters, unique across the appliance
  -- (the URL has no tenant in it). The API also refuses reserved words (api, admin, widget...).
  alias          text NOT NULL UNIQUE CHECK (alias ~ '^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$' AND alias !~ '--'),
  target_type    text NOT NULL CHECK (target_type IN ('queue', 'department')),
  -- ACD queue name the chats go to (for a department link: the department's chat queue).
  queue_name     text NOT NULL CHECK (queue_name ~ '^[a-z][a-z0-9_]{0,39}$'),
  department_id  uuid,
  -- Branding, shown as plain text (never as HTML) on the hosted page.
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  subtitle       text CHECK (length(subtitle) <= 160),
  greeting_text  text CHECK (length(greeting_text) <= 500),
  color          text NOT NULL DEFAULT '#2563eb' CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  language       text CHECK (language ~ '^[a-z]{2,3}$'),
  published      boolean NOT NULL DEFAULT false,
  published_at   timestamptz,
  expires_at     timestamptz,
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((target_type = 'department') = (department_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, account_id) REFERENCES chn_accounts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX chn_chat_links_account_idx ON chn_chat_links (tenant_id, account_id);

ALTER TABLE chn_chat_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE chn_chat_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chn_chat_links
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON chn_chat_links TO zen_app;

-- Conversations started from a link, and offers made to several agents at once:
-- offer_candidates = [{"agent_id", "user_id", "attempt"}] while status = 'offered' (else []).
ALTER TABLE chn_conversations
  ADD COLUMN link_id uuid,
  ADD COLUMN offer_candidates jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(offer_candidates) = 'array');

-- Public entry point: alias -> (tenant, link, account), only for a published, unexpired link of an
-- enabled chat account. Same shape and owner as chn_account_by_public_key (010).
CREATE POLICY definer_read ON chn_chat_links FOR SELECT TO zen_definer USING (true);
GRANT SELECT (id, tenant_id, account_id, alias, published, expires_at) ON chn_chat_links TO zen_definer;

CREATE FUNCTION chn_link_by_alias(p_alias text)
RETURNS TABLE (tenant_id uuid, id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT l.tenant_id, l.id, l.account_id
    FROM public.chn_chat_links l
    JOIN public.chn_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
   WHERE l.alias = p_alias AND l.published AND (l.expires_at IS NULL OR l.expires_at > now())
     AND a.kind = 'chat' AND a.enabled
$$;
ALTER FUNCTION chn_link_by_alias(text) OWNER TO zen_definer;
REVOKE ALL ON FUNCTION chn_link_by_alias(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chn_link_by_alias(text) TO zen_app;
