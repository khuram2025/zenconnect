package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Reminders and scheduled messages (build plan P4-06, migration 105, ADR 0009 section 12).
//
// A reminder is one message to one customer at a set time over SMS, a WhatsApp template or email. It is sent
// through the normal outbox, as a closed conversation (or into the customer's open one), so the history, the
// retries and the delivery status are the same as for any message. Before sending, the sender checks:
//   - the company's reminders switch and quiet hours (local time zone): inside quiet hours the reminder waits
//     for their end, or is skipped when that is later than its not_after;
//   - the customer's opt-out (any channel; STOP over SMS or WhatsApp sets it) and the internal do-not-call list.

// ScheduleRequest is a new reminder.
type ScheduleRequest struct {
	Channel        string     `json:"channel"`
	To             string     `json:"to"`
	CustomerName   string     `json:"customer_name,omitempty"`
	Subject        string     `json:"subject,omitempty"`
	Text           string     `json:"text"`
	SendAt         time.Time  `json:"send_at"`
	NotAfter       *time.Time `json:"not_after,omitempty"`
	RefObject      string     `json:"ref_object,omitempty"`
	RefID          string     `json:"ref_id,omitempty"`
	IdempotencyKey string     `json:"idempotency_key,omitempty"`
}

var (
	refObjectRe = regexp.MustCompile(`^[a-z_]{1,40}$`)
	longDigits  = regexp.MustCompile(`[0-9]{13,19}`)
	hhmmRe      = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
	waTplRe     = regexp.MustCompile(`^[a-z0-9_]{1,512}$`)
	waLangRe    = regexp.MustCompile(`^[a-z]{2,3}(_[A-Z]{2})?$`)
	// Message opt-out keywords over SMS and WhatsApp (carrier convention plus Arabic); START undoes it.
	msgStopRe  = regexp.MustCompile(`^(stop|stopall|unsubscribe|cancel|end|quit|opt ?out|توقف|إيقاف|ايقاف|الغاء|إلغاء)$`)
	msgStartRe = regexp.MustCompile(`^(start|unstop|subscribe|ابدأ|ابدا)$`)
)

// ErrQuietHours: the reminder could only be sent after its not_after.
var ErrQuietHours = errors.New("inside quiet hours until after not_after")

// Schedule validates and stores a reminder. A repeated idempotency key returns the first reminder.
func (s *Service) Schedule(ctx context.Context, tid, source, by string, req ScheduleRequest) (model.Reminder, bool, error) {
	now := s.now()
	r := model.Reminder{ID: events.UUIDv7(), Channel: req.Channel, CustomerName: strings.TrimSpace(req.CustomerName),
		Subject: strings.TrimSpace(req.Subject), Text: strings.TrimSpace(req.Text), SendAt: req.SendAt.UTC(),
		NotAfter: req.NotAfter, RefObject: req.RefObject, RefID: req.RefID, Source: source, CreatedBy: by,
		IdempotencyKey: req.IdempotencyKey, Status: model.RemScheduled}
	var kind string
	switch r.Channel {
	case model.ChannelSMS, model.ChannelWhatsApp:
		kind = model.IdentPhone
	case model.ChannelEmail:
		kind = model.IdentEmail
		if r.Subject == "" {
			r.Subject = "Reminder"
		}
	default:
		return r, false, &FieldError{"channel", "sms, whatsapp or email"}
	}
	id, err := NormalizeIdentity(model.Identity{Kind: kind, Value: req.To})
	if err != nil {
		return r, false, &FieldError{"to", map[string]string{model.IdentPhone: "phone number in international format", model.IdentEmail: "email address"}[kind]}
	}
	r.To = id.Value
	switch {
	case r.Text == "" || len(r.Text) > 1000:
		return r, false, &FieldError{"text", "1 to 1000 characters"}
	case longDigits.MatchString(r.Text):
		return r, false, &FieldError{"text", "must not contain card-like numbers"}
	case len(r.CustomerName) > 200 || len(r.Subject) > 200:
		return r, false, &FieldError{"subject", "customer_name and subject: at most 200 characters"}
	case r.SendAt.IsZero() || r.SendAt.Before(now.Add(-5*time.Minute)) || r.SendAt.After(now.AddDate(1, 0, 0)):
		return r, false, &FieldError{"send_at", "a time from now to one year ahead"}
	case r.NotAfter != nil && r.NotAfter.Before(r.SendAt):
		return r, false, &FieldError{"not_after", "after send_at"}
	case (r.RefObject == "") != (r.RefID == "") || (r.RefObject != "" && (!refObjectRe.MatchString(r.RefObject) || len(r.RefID) > 100)):
		return r, false, &FieldError{"ref_object", "ref_object (a-z, _) and ref_id (at most 100) go together"}
	case len(r.IdempotencyKey) > 100:
		return r, false, &FieldError{"idempotency_key", "at most 100 characters"}
	}
	created := false
	err = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if r.DueAt, err = tx.ReminderDue(ctx, r.SendAt); err != nil {
			return err
		}
		if r.NotAfter != nil && r.DueAt.After(*r.NotAfter) {
			return ErrQuietHours
		}
		r, created, err = tx.InsertReminder(ctx, r)
		return err
	})
	if errors.Is(err, ErrQuietHours) {
		return r, false, &FieldError{"send_at", "falls in the company's quiet hours, and their end is after not_after"}
	}
	if err == nil && created {
		s.reminderEvent(ctx, tid, "reminder.scheduled", r)
	}
	return r, created, err
}

// CancelReminders cancels one reminder by id, or every scheduled reminder of a business record.
func (s *Service) CancelReminders(ctx context.Context, tid, id, refObject, refID, reason string) ([]model.Reminder, error) {
	var out []model.Reminder
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		out, err = tx.CancelReminders(ctx, id, refObject, refID, reason)
		return err
	})
	for _, r := range out {
		s.reminderEvent(ctx, tid, "reminder.cancelled", r)
	}
	return out, err
}

// RunReminders sends due reminders until ctx ends.
func (s *Service) RunReminders(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.RemindersOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// RemindersOnce handles the reminders that are due now.
func (s *Service) RemindersOnce(ctx context.Context) {
	refs, err := s.Store.DueReminders(ctx, 100)
	if err != nil {
		if ctx.Err() == nil {
			s.log().Warn("reminder scan", "err", err)
		}
		return
	}
	for _, r := range refs {
		if err := s.SendReminder(ctx, r.TenantID, r.ID); err != nil {
			s.log().Warn("reminder", "reminder_id", r.ID, "err", err)
		}
	}
}

// SendReminder sends one due reminder, moves it past quiet hours, or records why it was not sent.
func (s *Service) SendReminder(ctx context.Context, tid, id string) error {
	var r model.Reminder
	var c model.Conversation
	var msg model.Message
	sent := false
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		r, err = tx.Reminder(ctx, id, true)
		if errors.Is(err, store.ErrNotFound) {
			return nil // another sender has it, or it is gone
		}
		if err != nil || r.Status != model.RemScheduled {
			return err
		}
		now := s.now()
		if r.DueAt.After(now) {
			return nil
		}
		set, err := tx.ReminderSettings(ctx)
		if err != nil {
			return err
		}
		skip := func(reason string) error {
			r.Status, r.Reason = model.RemSkipped, reason
			return tx.FinishReminder(ctx, r)
		}
		if !set.Enabled {
			return skip("reminders are switched off for the company")
		}
		due, err := tx.ReminderDue(ctx, now)
		if err != nil {
			return err
		}
		if due.After(now) {
			if r.NotAfter != nil && due.After(*r.NotAfter) {
				return skip("quiet hours: the end of quiet hours is after its latest time")
			}
			r.DueAt = due
			return tx.FinishReminder(ctx, r)
		}
		if r.NotAfter != nil && now.After(*r.NotAfter) {
			return skip("too late: its latest time has passed")
		}
		kind := model.IdentPhone
		if r.Channel == model.ChannelEmail {
			kind = model.IdentEmail
		}
		custID, _, err := tx.FindOrCreateCustomer(ctx, events.UUIDv7(), model.Identity{Kind: kind, Value: r.To}, r.CustomerName, "")
		if err != nil {
			return err
		}
		if out, err := tx.MessagesOptOut(ctx, custID); err != nil {
			return err
		} else if out {
			return skip("opted_out: the customer asked for no messages")
		}
		if kind == model.IdentPhone {
			if dnc, err := tx.OnDoNotCall(ctx, r.To, now); err != nil {
				return err
			} else if dnc {
				return skip("do_not_call: the number is on the do-not-call list")
			}
		}
		acct, err := reminderAccount(ctx, tx, set, r.Channel)
		if err != nil {
			r.Status, r.Reason = model.RemFailed, err.Error()
			return tx.FinishReminder(ctx, r)
		}
		content := model.MessageContent{}
		text := r.Text
		switch r.Channel {
		case model.ChannelEmail:
			content.Subject = r.Subject
		case model.ChannelWhatsApp:
			if set.WhatsAppTemplate == "" || set.WhatsAppLanguage == "" {
				r.Status, r.Reason = model.RemFailed, "no WhatsApp reminder template is set (Messaging channels > Reminders)"
				return tx.FinishReminder(ctx, r)
			}
			name := r.CustomerName
			if name == "" {
				name = "-"
			}
			content.Template = &model.Template{Name: set.WhatsAppTemplate, Language: set.WhatsAppLanguage, Params: []string{name, r.Text}}
		}
		// Into the customer's open conversation on that account, else a new closed one (a reply starts a
		// normal conversation, routed as usual).
		thread := ""
		switch r.Channel {
		case model.ChannelWhatsApp:
			thread = strings.TrimPrefix(r.To, "+")
		case model.ChannelSMS:
			thread = r.To
		}
		c, err = tx.LatestConversation(ctx, acct.ID, custID, "")
		if err != nil || c.Status == model.StatusClosed {
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				return err
			}
			c = model.Conversation{ID: events.UUIDv7(), TenantID: tid, AccountID: acct.ID, Channel: acct.Kind, CustomerID: custID,
				Status: model.StatusClosed, Subject: content.Subject, RequiredSkills: []string{}, ExternalThread: thread,
				CreatedAt: now, ClosedAt: tp(now), CloseReason: "reminder"}
			if err := tx.InsertConversation(ctx, c); err != nil {
				return err
			}
		}
		c.LastMessageAt = tp(now)
		if err := tx.SaveConversation(ctx, c); err != nil {
			return err
		}
		msg = model.Message{ID: events.UUIDv7(), TenantID: tid, ConversationID: c.ID, AccountID: acct.ID, Direction: "out",
			Author: "system", Text: text, Status: model.MsgQueued, NextAttemptAt: tp(now), CreatedAt: now}
		msg.Content, _ = json.Marshal(content)
		msg.Content = mergeContent(msg.Content, map[string]any{"reminder_id": r.ID})
		if _, err := tx.InsertMessage(ctx, msg); err != nil {
			return err
		}
		r.Status, r.Reason, r.ConversationID, r.MessageID, r.SentAt = model.RemSent, "", c.ID, msg.ID, tp(now)
		sent = true
		return tx.FinishReminder(ctx, r)
	})
	if err != nil {
		return err
	}
	if r.ID != "" && r.Status != model.RemScheduled {
		s.reminderEvent(ctx, tid, "reminder."+r.Status, r)
	}
	if sent {
		s.messageEvent(ctx, c, msg)
		mid := msg.ID
		s.goBG(func(ctx context.Context) { s.Deliver(ctx, tid, mid) })
	}
	return nil
}

// reminderAccount picks the account for a channel: the one in the settings, else the only enabled one.
func reminderAccount(ctx context.Context, tx *store.Tx, set model.ReminderSettings, channel string) (model.Account, error) {
	want := map[string]string{model.ChannelSMS: set.SMSAccountID, model.ChannelWhatsApp: set.WhatsAppAccountID, model.ChannelEmail: set.EmailAccountID}[channel]
	if want != "" {
		a, err := tx.Account(ctx, want)
		if err == nil && a.Enabled && a.Kind == channel {
			return a, nil
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return a, err
		}
		return a, fmt.Errorf("the %s account set for reminders is missing, off or of another kind", channel)
	}
	all, err := tx.Accounts(ctx, channel)
	if err != nil {
		return model.Account{}, err
	}
	var on []model.Account
	for _, a := range all {
		if a.Enabled {
			on = append(on, a)
		}
	}
	switch len(on) {
	case 1:
		return on[0], nil
	case 0:
		return model.Account{}, fmt.Errorf("no enabled %s account", channel)
	}
	return model.Account{}, fmt.Errorf("%d %s accounts: choose one for reminders (Messaging channels > Reminders)", len(on), channel)
}

// ValidReminderSettings checks settings from the API.
func ValidReminderSettings(r model.ReminderSettings) error {
	if _, err := time.LoadLocation(r.TimeZone); err != nil || r.TimeZone == "" || r.TimeZone == "Local" {
		return &FieldError{"time_zone", "an IANA time zone such as Asia/Riyadh"}
	}
	if !hhmmRe.MatchString(r.QuietStart) || !hhmmRe.MatchString(r.QuietEnd) {
		return &FieldError{"quiet_start", "quiet_start and quiet_end as HH:MM"}
	}
	if (r.WhatsAppTemplate != "" && !waTplRe.MatchString(r.WhatsAppTemplate)) || (r.WhatsAppLanguage != "" && !waLangRe.MatchString(r.WhatsAppLanguage)) {
		return &FieldError{"whatsapp_template", "template name (a-z, 0-9, _) and language such as en or en_US"}
	}
	return nil
}

// messagesOptOutKeyword reports whether an inbound text asks for no more messages (stop) or for them again.
func messagesOptOutKeyword(text string) (stop, start bool) {
	t := strings.TrimSpace(strings.ToLower(text))
	t = strings.TrimFunc(t, func(r rune) bool { return r == '.' || r == '!' || r == '‏' || r == '‎' })
	return msgStopRe.MatchString(t), msgStartRe.MatchString(t)
}

func (s *Service) reminderEvent(ctx context.Context, tid, typ string, r model.Reminder) {
	if s.Bus == nil {
		return
	}
	// No address or text on the bus: the event says what happened, not to whom.
	data := map[string]any{"reminder_id": r.ID, "channel": r.Channel, "status": r.Status, "source": r.Source,
		"send_at": r.SendAt, "ref_object": r.RefObject, "ref_id": r.RefID}
	if r.Reason != "" {
		data["reason"] = r.Reason
	}
	if r.ConversationID != "" {
		data["conversation_id"] = r.ConversationID
	}
	s.Bus.Publish(ctx, tid, "conversation."+typ, r.ID, "reminder/"+r.ID, data)
}
