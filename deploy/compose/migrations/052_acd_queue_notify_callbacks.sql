-- 052: queue follow-ups (ADR 0005 section 13): per-queue supervisor extensions, notifications for
-- lost calls, SLA breaches, callback results and queue voicemail, caller-requested callbacks, and an
-- opt-in "first agent to accept" assignment for chat and other digital contacts.
-- Owner: services/acd. Applied by deploy/compose/migrate.sh inside a transaction.
-- Depends on 006, 009 (acd_*), 046 (queue parity: recording, opt_out_digit, provisioner policy).
-- Nothing here touches acd_queues.number, so the number guards of 044 and 048 stay as they are.

ALTER TABLE acd_queues
  -- Extensions of the people who supervise the queue (wallboard, notifications). Each 2-8 digits.
  ADD COLUMN supervisor_extensions text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(supervisor_extensions) <= 20
           AND array_to_string(supervisor_extensions, ',') ~ '^([0-9]{2,8}(,[0-9]{2,8})*)?$'),
  -- Extra e-mail recipients (validated by the API). Notifications are never e-mailed unless the
  -- appliance has SMTP configured and QUEUE_NOTIFY_EMAIL=on (pbx-control); see ADR 0005 s13.
  ADD COLUMN notify_emails text[] NOT NULL DEFAULT '{}' CHECK (cardinality(notify_emails) <= 20),
  -- Also notify the e-mail of the web user linked to each supervisor extension.
  ADD COLUMN notify_supervisors boolean NOT NULL DEFAULT true,
  -- What is notified. Everything is off until an admin turns it on.
  ADD COLUMN notify_lost_calls boolean NOT NULL DEFAULT false,
  ADD COLUMN notify_sla_breach boolean NOT NULL DEFAULT false,
  ADD COLUMN notify_callbacks text NOT NULL DEFAULT 'off' CHECK (notify_callbacks IN ('off', 'failed', 'all')),
  -- Voicemail left by callers of this queue (overflow target voicemail): notify, attach the
  -- recording, or attach it and delete it from the box once every recipient's mail was accepted.
  ADD COLUMN notify_voicemail text NOT NULL DEFAULT 'off'
    CHECK (notify_voicemail IN ('off', 'notify', 'attach', 'attach_delete')),
  -- Callers may press callback_digit while waiting to hang up and keep their place; the ACD calls
  -- them back through an agent (agent first, then the caller's number).
  ADD COLUMN callback_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN callback_digit text NOT NULL DEFAULT '2' CHECK (callback_digit ~ '^[0-9]$'),
  ADD COLUMN callback_prompt text CHECK (callback_prompt ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  ADD COLUMN callback_max_attempts integer NOT NULL DEFAULT 3 CHECK (callback_max_attempts BETWEEN 1 AND 10),
  ADD COLUMN callback_retry_seconds integer NOT NULL DEFAULT 120 CHECK (callback_retry_seconds BETWEEN 30 AND 3600),
  -- acd: digital contacts are offered to one agent at a time by the queue strategy;
  -- first_responder: offered to every eligible agent with room at once, the first to accept gets it.
  ADD COLUMN chat_assignment text NOT NULL DEFAULT 'acd' CHECK (chat_assignment IN ('acd', 'first_responder'));

-- The callback key and the recording opt-out key cannot be the same key.
ALTER TABLE acd_queues ADD CONSTRAINT acd_queues_callback_key_check
  CHECK (NOT callback_enabled OR recording <> 'opt_out' OR callback_digit <> opt_out_digit);

-- Callbacks are contacts that keep their place in the line after the caller hung up.
-- call_id stays the caller's original call; callback_call_id is the call the agent made back.
ALTER TABLE acd_contacts
  ADD COLUMN callback boolean NOT NULL DEFAULT false,
  ADD COLUMN callback_requested_at timestamptz,
  ADD COLUMN callback_attempts integer NOT NULL DEFAULT 0 CHECK (callback_attempts >= 0),
  ADD COLUMN callback_not_before timestamptz,
  ADD COLUMN callback_call_id text,
  ADD COLUMN callback_last_cause text CHECK (callback_last_cause ~ '^[a-z_]{1,40}$');
CREATE INDEX acd_contacts_callback_idx ON acd_contacts (tenant_id, callback_requested_at) WHERE callback;

-- pbx-provisioner writes /zen/queue/notify.json (voicemail notifications) from these columns.
-- The pbx_provisioner_read policy on acd_queues comes from 046.
GRANT SELECT (id, tenant_id, name, display_name, number, enabled, overflow_type, overflow_value,
              supervisor_extensions, notify_emails, notify_supervisors, notify_voicemail)
  ON acd_queues TO zen_pbx_provisioner;
