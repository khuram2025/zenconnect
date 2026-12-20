package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/mail"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Reminders and booking changes (build plan P4-06, ADR 0023 section 12). schedule_reminder writes a reminder
// that channels sends at its time over SMS, a WhatsApp template or email (quiet hours, opt-out and the
// do-not-call list are checked by channels when it is due). A reminder for a booking is never sent after the
// booking starts, and change_booking (or undoing a booking) cancels the booking's reminders.

func init() {
	actions = append(actions,
		Action{
			Name: "schedule_reminder",
			Description: "Send the customer a reminder later by SMS, WhatsApp or email, e.g. the day before a booking. " +
				"Give booking_id for a booking: the reminder is then cancelled if the booking changes. Ask the customer first.",
			InputSchema: obj([]string{"channel", "send_at", "message"}, map[string]any{
				"channel":        map[string]any{"enum": []string{"sms", "whatsapp", "email"}},
				"customer_phone": map[string]any{"type": "string", "pattern": `^\+?[0-9]{6,15}$`},
				"customer_email": map[string]any{"type": "string", "maxLength": 254},
				"customer_name":  map[string]any{"type": "string", "maxLength": 80},
				"send_at":        map[string]any{"type": "string", "format": "date-time"},
				"message":        map[string]any{"type": "string", "minLength": 3, "maxLength": 500},
				"booking_id":     map[string]any{"type": "string", "pattern": `^[A-Za-z0-9-]{1,40}$`},
			}),
			Kind: "write", Risk: "low", Reversible: false, Idempotency: "tool_call", Capability: "",
			DefaultEffect: "confirm", SideEffects: "sends the customer a message at the given time", RatePerMinute: 30,
			run: runScheduleReminder,
		},
		Action{
			Name:        "change_booking",
			Description: "Move a booking to a new time or cancel it. Its reminders are cancelled. Can be undone for 24 hours.",
			InputSchema: obj([]string{"booking_id"}, map[string]any{
				"booking_id": map[string]any{"type": "string", "pattern": `^[A-Za-z0-9-]{1,40}$`},
				"start":      map[string]any{"type": "string", "format": "date-time"},
				"cancel":     map[string]any{"type": "boolean"},
			}),
			Kind: "write", Risk: "medium", Reversible: true, Undo: "undo_action", Idempotency: "tool_call",
			Capability: connector.CapRecordWrite, DefaultEffect: "confirm", SideEffects: "changes a booking and cancels its reminders",
			UndoWindowSeconds: undoWindow, run: runChangeBooking,
		},
	)
}

var reCardDigits = regexp.MustCompile(`[0-9]{13,19}`)

func runScheduleReminder(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		Channel       string `json:"channel"`
		CustomerPhone string `json:"customer_phone"`
		CustomerEmail string `json:"customer_email"`
		CustomerName  string `json:"customer_name"`
		SendAt        string `json:"send_at"`
		Message       string `json:"message"`
		BookingID     string `json:"booking_id"`
	}
	if err := strictArgs(raw, &a); err != nil || len(a.CustomerName) > 80 || len(strings.TrimSpace(a.Message)) < 3 || len(a.Message) > 500 ||
		reCardDigits.MatchString(a.Message) || (a.BookingID != "" && !reRecordID.MatchString(a.BookingID)) {
		return outcome{}, errArgs
	}
	sendAt, err := time.Parse(time.RFC3339, a.SendAt)
	if err != nil {
		return outcome{}, errArgs
	}
	r := store.Reminder{Channel: a.Channel, CustomerName: strings.TrimSpace(a.CustomerName), Text: strings.TrimSpace(a.Message),
		SendAt: sendAt.UTC(), CreatedBy: ic.By, IdempotencyKey: ic.IdempotencyKey}
	switch a.Channel {
	case "sms", "whatsapp":
		if !rePhone.MatchString(a.CustomerPhone) {
			return outcome{}, errArgs
		}
		r.To = normalPhone(a.CustomerPhone)
	case "email":
		addr, err := mail.ParseAddress(a.CustomerEmail)
		if err != nil || len(a.CustomerEmail) > 254 || addr.Address != strings.TrimSpace(a.CustomerEmail) {
			return outcome{}, errArgs
		}
		r.To, r.Subject = strings.ToLower(addr.Address), "Reminder"
	default:
		return outcome{}, errArgs
	}
	now := time.Now()
	if r.SendAt.Before(now.Add(-5*time.Minute)) || r.SendAt.After(now.AddDate(1, 0, 0)) {
		return outcome{}, undoErr(422, "invalid_time", "send_at must be from now to one year ahead", "send_at out of range")
	}
	o := outcome{Ref: map[string]any{}}
	if a.BookingID != "" {
		recs, err := s.Engine.RecordsFor(ctx, tid, "booking", false, "")
		if err != nil {
			return outcome{}, err
		}
		o.ConnectionID, o.Connector = recs.ConnectionID, recs.Connector
		var rec connector.Record
		err = retry(ctx, nil, func() error {
			var e error
			rec, e = recs.Reader.GetRecord(ctx, "booking", a.BookingID)
			recs.Done(e)
			return e
		})
		if errors.Is(err, connector.ErrRecordNotFound) {
			return o, undoErr(404, "not_found", "No booking has this id", "unknown booking")
		}
		if err != nil {
			return o, err
		}
		if st, _ := rec.Fields["status"].(string); st == "cancelled" {
			return o, undoErr(409, "booking_cancelled", "The booking is cancelled", "booking cancelled")
		}
		start, err := time.Parse(time.RFC3339, fmtString(rec.Fields["start"]))
		if err != nil {
			return o, undoErr(409, "no_start", "The booking has no start time", "booking without start")
		}
		if !r.SendAt.Before(start) {
			return o, undoErr(422, "after_booking", "The reminder would arrive after the booking starts", "send_at not before the booking")
		}
		r.NotAfter, r.RefObject, r.RefID = &start, "booking", a.BookingID
		o.Ref["record_id"] = a.BookingID
	}
	due, err := s.Store.ReminderDue(ctx, tid, r.SendAt)
	if err != nil {
		return o, err
	}
	if r.NotAfter != nil && due.After(*r.NotAfter) {
		return o, undoErr(422, "quiet_hours", "That time is in the company's quiet hours, which end after the booking starts", "quiet hours")
	}
	if ic.DryRun {
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"schedule": a.Channel, "send_at": r.SendAt, "due_at": due}}
		return o, nil
	}
	got, created, err := s.Store.ScheduleReminder(ctx, tid, r)
	if err != nil {
		return o, err
	}
	o.Ref["reminder_id"] = got.ID
	res := map[string]any{"reminder_id": got.ID, "scheduled": true, "channel": got.Channel, "send_at": got.SendAt, "status": got.Status}
	if !got.DueAt.Equal(got.SendAt) {
		res["due_at"], res["note"] = got.DueAt, "moved to the end of the company's quiet hours"
	}
	if !created {
		res["replayed"] = true
	}
	o.Result = res
	return o, nil
}

func fmtString(v any) string {
	s, _ := v.(string)
	return s
}

func runChangeBooking(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		BookingID string `json:"booking_id"`
		Start     string `json:"start"`
		Cancel    bool   `json:"cancel"`
	}
	if err := strictArgs(raw, &a); err != nil || !reRecordID.MatchString(a.BookingID) || (a.Start == "") == !a.Cancel || (a.Start != "" && a.Cancel) {
		return outcome{}, errArgs
	}
	change := map[string]any{}
	if a.Cancel {
		change["status"] = "cancelled"
	} else {
		start, err := time.Parse(time.RFC3339, a.Start)
		if err != nil {
			return outcome{}, errArgs
		}
		change["start"] = start.UTC().Format(time.RFC3339)
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, "booking", true, "")
	if err != nil {
		return outcome{}, queueRecords(err, ic, "records:booking", "booking system")
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID, "record_id": a.BookingID}}
	var cur connector.Record
	err = retry(ctx, nil, func() error {
		var e error
		cur, e = recs.Reader.GetRecord(ctx, "booking", a.BookingID)
		recs.Done(e)
		return e
	})
	if errors.Is(err, connector.ErrRecordNotFound) {
		return o, undoErr(404, "not_found", "No booking has this id", "unknown booking")
	}
	if err != nil {
		return o, queueRecords(err, ic, recs.ConnectionID, "booking system")
	}
	if st, _ := cur.Fields["status"].(string); st == "cancelled" {
		return o, undoErr(409, "booking_cancelled", "The booking is already cancelled", "booking cancelled")
	}
	if ic.DryRun {
		diff := map[string]any{}
		for k, v := range change {
			diff[k] = map[string]any{"from": cur.Fields[k], "to": v}
		}
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"update": "booking", "id": a.BookingID, "changes": diff, "cancel_reminders": true}}
		return o, nil
	}
	before, after, err := recs.Writer.UpdateRecord(ctx, "booking", a.BookingID, change, cur.Version)
	recs.Done(err)
	if err != nil {
		return o, queueRecords(err, ic, recs.ConnectionID, "booking system")
	}
	n, err := s.Store.CancelRemindersFor(ctx, tid, "booking", a.BookingID, "booking changed")
	if err != nil {
		s.Log.Error("cancel booking reminders", "booking", a.BookingID, "err", err)
	}
	restore := map[string]any{}
	for k := range change {
		restore[k] = before.Fields[k]
	}
	o.Result = map[string]any{"booking_id": a.BookingID, "updated": true, "status": after.Fields["status"], "start": after.Fields["start"],
		"reminders_cancelled": n}
	o.Undo = &undoPlan{ConnectionID: recs.ConnectionID, Object: "booking", ID: a.BookingID, IfVersion: after.Version, Fields: restore,
		Says: "booking change reversed"}
	return o, nil
}
