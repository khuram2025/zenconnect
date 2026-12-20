package server

import (
	"net/http"
	"strings"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Reminders and scheduled messages (build plan P4-06). AI agents schedule them through integrations'
// schedule_reminder action, which writes chn_reminders directly; people and services use these routes.

func (s *Server) listReminders(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	f := store.ReminderFilter{Status: q.Get("status"), RefObject: q.Get("ref_object"), RefID: q.Get("ref_id"), Limit: limit}
	if to := q.Get("to"); to != "" {
		kind := model.IdentPhone
		if strings.Contains(to, "@") {
			kind = model.IdentEmail
		}
		id, err := core.NormalizeIdentity(model.Identity{Kind: kind, Value: to})
		if err != nil {
			problem(w, 400, "invalid_parameter", "to is not a phone number or email address", "")
			return
		}
		f.To = id.Value
	}
	var items []model.Reminder
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		items, err = tx.Reminders(r.Context(), f)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (s *Server) scheduleReminder(w http.ResponseWriter, r *http.Request) {
	var b core.ScheduleRequest
	if !decode(w, r, &b) {
		return
	}
	c := claimsOf(r)
	source := "person"
	if c.IsService() {
		source = "api"
	}
	rem, created, err := s.Svc.Schedule(r.Context(), r.PathValue("tenant_id"), source, c.Subject, b)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	status := 201
	if !created {
		status = 200
	}
	writeJSON(w, status, rem)
}

func (s *Server) cancelReminder(w http.ResponseWriter, r *http.Request) {
	out, err := s.Svc.CancelReminders(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), "", "", "cancelled by "+claimsOf(r).Subject)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(out) == 0 {
		problem(w, 409, "not_scheduled", "No scheduled reminder has this id (already sent, skipped or cancelled)", "")
		return
	}
	writeJSON(w, 200, out[0])
}

func (s *Server) getReminderSettings(w http.ResponseWriter, r *http.Request) {
	var set model.ReminderSettings
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		set, err = tx.ReminderSettings(r.Context())
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, set)
}

func (s *Server) putReminderSettings(w http.ResponseWriter, r *http.Request) {
	var b model.ReminderSettings
	if !decode(w, r, &b) {
		return
	}
	if err := core.ValidReminderSettings(b); err != nil {
		s.fail(w, r, err)
		return
	}
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		for kind, id := range map[string]string{model.ChannelSMS: b.SMSAccountID, model.ChannelWhatsApp: b.WhatsAppAccountID, model.ChannelEmail: b.EmailAccountID} {
			if id == "" {
				continue
			}
			if a, err := tx.Account(r.Context(), id); err != nil || a.Kind != kind {
				return &core.FieldError{Field: kind + "_account_id", Message: "not a " + kind + " account of this company"}
			}
		}
		if err := tx.SaveReminderSettings(r.Context(), b, claimsOf(r).Subject); err != nil {
			return err
		}
		var err error
		b, err = tx.ReminderSettings(r.Context())
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, b)
}
