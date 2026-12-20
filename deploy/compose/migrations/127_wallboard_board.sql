-- 127: Live wallboard board (web-admin GET /tenants/{tid}/wallboard/board).
--
-- The wallboard counts today's messaging conversations by the hour they started, and compares them with
-- the same weekday in past weeks. chn_conversations had no index on its start time, so each of those reads
-- walked every conversation of the company. Additive: no data or behaviour changes.

CREATE INDEX IF NOT EXISTS chn_conversations_created_idx ON chn_conversations (tenant_id, created_at);
