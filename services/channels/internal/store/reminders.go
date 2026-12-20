package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Reminders (build plan P4-06, migration 105).

// DueReminders lists scheduled reminders whose time has come, across companies.
func (s *Store) DueReminders(ctx context.Context, limit int) ([]TenantRef, error) {
	return s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_due_reminders($1)`, limit)
}

// DefaultReminderSettings apply until a company saves its own.
func DefaultReminderSettings() model.ReminderSettings {
	return model.ReminderSettings{Enabled: true, TimeZone: "UTC", QuietStart: "21:00", QuietEnd: "08:00"}
}

// ReminderSettings returns the company's settings or the defaults.
func (t *Tx) ReminderSettings(ctx context.Context) (model.ReminderSettings, error) {
	r := DefaultReminderSettings()
	var sms, wa, em, tpl, lang *string
	err := t.tx.QueryRow(ctx, `SELECT enabled, time_zone, to_char(quiet_start, 'HH24:MI'), to_char(quiet_end, 'HH24:MI'),
	    sms_account_id::text, whatsapp_account_id::text, email_account_id::text, whatsapp_template, whatsapp_language
	  FROM chn_reminder_settings`).Scan(&r.Enabled, &r.TimeZone, &r.QuietStart, &r.QuietEnd, &sms, &wa, &em, &tpl, &lang)
	if err == pgx.ErrNoRows {
		return r, nil
	}
	if err != nil {
		return r, mapErr(err)
	}
	r.SMSAccountID, r.WhatsAppAccountID, r.EmailAccountID = strOr(sms), strOr(wa), strOr(em)
	r.WhatsAppTemplate, r.WhatsAppLanguage = strOr(tpl), strOr(lang)
	return r, nil
}

// SaveReminderSettings stores the company's settings.
func (t *Tx) SaveReminderSettings(ctx context.Context, r model.ReminderSettings, by string) error {
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_reminder_settings (tenant_id, enabled, time_zone, quiet_start, quiet_end,
	    sms_account_id, whatsapp_account_id, email_account_id, whatsapp_template, whatsapp_language, updated_by, updated_at)
	  VALUES ($1, $2, $3, $4::time, $5::time, $6, $7, $8, $9, $10, $11, now())
	  ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, time_zone = EXCLUDED.time_zone,
	    quiet_start = EXCLUDED.quiet_start, quiet_end = EXCLUDED.quiet_end, sms_account_id = EXCLUDED.sms_account_id,
	    whatsapp_account_id = EXCLUDED.whatsapp_account_id, email_account_id = EXCLUDED.email_account_id,
	    whatsapp_template = EXCLUDED.whatsapp_template, whatsapp_language = EXCLUDED.whatsapp_language,
	    updated_by = EXCLUDED.updated_by, updated_at = now()`,
		t.TenantID, r.Enabled, r.TimeZone, r.QuietStart, r.QuietEnd, ns(r.SMSAccountID), ns(r.WhatsAppAccountID),
		ns(r.EmailAccountID), ns(r.WhatsAppTemplate), ns(r.WhatsAppLanguage), ns(trunc(by, 100)))
	return mapErr(err)
}

const reminderCols = `id::text, channel, to_address, coalesce(customer_name, ''), coalesce(subject, ''), text, send_at, due_at,
  not_after, coalesce(ref_object, ''), coalesce(ref_id, ''), status, coalesce(reason, ''), coalesce(conversation_id::text, ''),
  coalesce(message_id::text, ''), source, coalesce(created_by, ''), coalesce(idempotency_key, ''), created_at, sent_at`

func scanReminder(row pgx.Row) (model.Reminder, error) {
	var r model.Reminder
	err := row.Scan(&r.ID, &r.Channel, &r.To, &r.CustomerName, &r.Subject, &r.Text, &r.SendAt, &r.DueAt, &r.NotAfter,
		&r.RefObject, &r.RefID, &r.Status, &r.Reason, &r.ConversationID, &r.MessageID, &r.Source, &r.CreatedBy,
		&r.IdempotencyKey, &r.CreatedAt, &r.SentAt)
	return r, mapErr(err)
}

// InsertReminder schedules a reminder. With an idempotency key already used, it returns the first one and
// created=false.
func (t *Tx) InsertReminder(ctx context.Context, r model.Reminder) (model.Reminder, bool, error) {
	got, err := scanReminder(t.tx.QueryRow(ctx, `INSERT INTO chn_reminders (id, tenant_id, channel, to_address, customer_name,
	    subject, text, send_at, due_at, not_after, ref_object, ref_id, source, created_by, idempotency_key)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
	  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
	  RETURNING `+reminderCols, r.ID, t.TenantID, r.Channel, r.To, ns(trunc(r.CustomerName, 200)), ns(r.Subject), r.Text,
		r.SendAt, r.DueAt, r.NotAfter, ns(r.RefObject), ns(r.RefID), r.Source, ns(trunc(r.CreatedBy, 100)), ns(r.IdempotencyKey)))
	if err == ErrNotFound && r.IdempotencyKey != "" {
		got, err = scanReminder(t.tx.QueryRow(ctx, `SELECT `+reminderCols+` FROM chn_reminders WHERE idempotency_key = $1`, r.IdempotencyKey))
		return got, false, err
	}
	return got, err == nil, err
}

// Reminder loads one reminder; lock takes it FOR UPDATE.
func (t *Tx) Reminder(ctx context.Context, id string, lock bool) (model.Reminder, error) {
	q := `SELECT ` + reminderCols + ` FROM chn_reminders WHERE id = $1`
	if lock {
		q += ` FOR UPDATE SKIP LOCKED`
	}
	return scanReminder(t.tx.QueryRow(ctx, q, id))
}

// ReminderFilter selects reminders for the list endpoint.
type ReminderFilter struct {
	Status, RefObject, RefID, To string
	Limit                        int
}

// Reminders lists reminders, newest send time first.
func (t *Tx) Reminders(ctx context.Context, f ReminderFilter) ([]model.Reminder, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+reminderCols+` FROM chn_reminders
	  WHERE ($1 = '' OR status = $1) AND ($2 = '' OR ref_object = $2) AND ($3 = '' OR ref_id = $3) AND ($4 = '' OR to_address = $4)
	  ORDER BY send_at DESC, id LIMIT $5`, f.Status, f.RefObject, f.RefID, f.To, f.Limit)
	if err != nil {
		return nil, err
	}
	out := []model.Reminder{}
	for rows.Next() {
		r, err := scanReminder(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// FinishReminder records a reminder's outcome.
func (t *Tx) FinishReminder(ctx context.Context, r model.Reminder) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_reminders SET status = $2, reason = $3, due_at = $4, conversation_id = $5,
	    message_id = $6, sent_at = $7, updated_at = now() WHERE id = $1`,
		r.ID, r.Status, ns(trunc(r.Reason, 300)), r.DueAt, ns(r.ConversationID), ns(r.MessageID), r.SentAt)
	return mapErr(err)
}

// CancelReminders cancels the still-scheduled reminders of one id, or of a business record, and returns them.
func (t *Tx) CancelReminders(ctx context.Context, id, refObject, refID, reason string) ([]model.Reminder, error) {
	rows, err := t.tx.Query(ctx, `UPDATE chn_reminders SET status = 'cancelled', reason = $4, updated_at = now()
	  WHERE status = 'scheduled' AND (($1 <> '' AND id::text = $1) OR ($2 <> '' AND ref_object = $2 AND ref_id = $3))
	  RETURNING `+reminderCols, id, refObject, refID, trunc(reason, 300))
	if err != nil {
		return nil, mapErr(err)
	}
	out := []model.Reminder{}
	for rows.Next() {
		r, err := scanReminder(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// MessagesOptOut tells whether the customer opted out of messages (following merges to the survivor).
func (t *Tx) MessagesOptOut(ctx context.Context, customerID string) (bool, error) {
	var out bool
	err := t.tx.QueryRow(ctx, `WITH RECURSIVE up AS (
	    SELECT id, merged_into, messages_opted_out_at FROM chn_customers WHERE id = $1
	    UNION SELECT c.id, c.merged_into, c.messages_opted_out_at FROM chn_customers c JOIN up ON c.id = up.merged_into)
	  SELECT coalesce(bool_or(messages_opted_out_at IS NOT NULL), false) FROM up`, customerID).Scan(&out)
	return out, mapErr(err)
}

// SetMessagesOptOut records (or, with nil, clears) a customer's opt-out of reminders and other messages.
func (t *Tx) SetMessagesOptOut(ctx context.Context, customerID string, at *time.Time, channel string) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_customers SET messages_opted_out_at = $2,
	    messages_opt_out_channel = CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE $3 END, updated_at = now() WHERE id = $1`,
		customerID, at, ns(channel))
	return mapErr(err)
}

// ReminderDue applies the company's quiet hours to t (SQL chn_reminder_due, shared with integrations).
func (t *Tx) ReminderDue(ctx context.Context, at time.Time) (time.Time, error) {
	var due time.Time
	err := t.tx.QueryRow(ctx, `SELECT chn_reminder_due($1)`, at).Scan(&due)
	return due, mapErr(err)
}

// OnDoNotCall tells whether a number is on the company's internal do-not-call list (dialer, 038).
func (t *Tx) OnDoNotCall(ctx context.Context, phone string, now time.Time) (bool, error) {
	var hit bool
	err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM dialer_dnc WHERE phone_e164 = $1 AND list = 'internal'
	  AND (expires_at IS NULL OR expires_at > $2))`, phone, now).Scan(&hit)
	return hit, mapErr(err)
}
