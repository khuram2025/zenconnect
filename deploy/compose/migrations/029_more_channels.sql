-- 029: more messaging channels (Lines rebuild): Facebook Messenger, Instagram Direct, Telegram and
-- SMS join web chat, WhatsApp and email in services/channels, and the ACD routes them.
-- Depends on 009 (ACD channels) and 010 (channels).

-- Customers are reached by a Messenger page-scoped id, an Instagram-scoped id or a Telegram
-- chat id; SMS uses the existing phone identity.
ALTER TABLE chn_customer_identities DROP CONSTRAINT chn_customer_identities_kind_check;
ALTER TABLE chn_customer_identities ADD CONSTRAINT chn_customer_identities_kind_check
  CHECK (kind IN ('phone', 'email', 'web_visitor', 'messenger', 'instagram', 'telegram'));

ALTER TABLE chn_accounts DROP CONSTRAINT chn_accounts_kind_check;
ALTER TABLE chn_accounts ADD CONSTRAINT chn_accounts_kind_check
  CHECK (kind IN ('chat', 'whatsapp', 'email', 'messenger', 'instagram', 'telegram', 'sms'));

ALTER TABLE chn_conversations DROP CONSTRAINT chn_conversations_channel_check;
ALTER TABLE chn_conversations ADD CONSTRAINT chn_conversations_channel_check
  CHECK (channel IN ('chat', 'whatsapp', 'email', 'messenger', 'instagram', 'telegram', 'sms'));

-- ACD: queues may take the new channels; contacts carry them.
ALTER TABLE acd_queues DROP CONSTRAINT acd_queues_channels_check;
ALTER TABLE acd_queues ADD CONSTRAINT acd_queues_channels_check
  CHECK (cardinality(channels) > 0
         AND channels <@ ARRAY['voice', 'chat', 'whatsapp', 'email', 'messenger', 'instagram', 'telegram', 'sms']);
ALTER TABLE acd_contacts DROP CONSTRAINT acd_contacts_channel_check;
ALTER TABLE acd_contacts ADD CONSTRAINT acd_contacts_channel_check
  CHECK (channel IN ('voice', 'chat', 'whatsapp', 'email', 'messenger', 'instagram', 'telegram', 'sms'));

-- Idle conversations are closed on every messaging channel, not only chat and WhatsApp (email
-- stays open until someone closes it).
CREATE OR REPLACE FUNCTION chn_due_conversations(p_idle_before timestamptz, p_retry_before timestamptz, p_limit integer)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status = 'offered' AND c.offer_expires_at <= now()
    LIMIT least(greatest(p_limit, 1), 500))
  UNION
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status <> 'closed' AND c.channel <> 'email' AND c.last_message_at < p_idle_before
    ORDER BY c.last_message_at
    LIMIT least(greatest(p_limit, 1), 500))
  UNION
  (SELECT c.tenant_id, c.id FROM public.chn_conversations c
    WHERE c.status = 'backlog' AND c.updated_at < p_retry_before
    ORDER BY c.updated_at
    LIMIT least(greatest(p_limit, 1), 500))
$$;
