package server

import (
	"net/http"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Satisfaction surveys (build plan P1-03).

var servicesOnly = access{services: true}

// GET .../surveys?from&to&status&channel&limit: surveys sent in the period, newest first (supervisors).
// A survey still waiting after its answer window is reported as expired.
func (s *Server) listSurveys(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	now := time.Now().UTC()
	f := store.SurveyFilter{From: now.AddDate(0, 0, -30), To: now.Add(time.Minute), Status: q.Get("status"), Channel: q.Get("channel"), Limit: 200}
	for k, dst := range map[string]*time.Time{"from": &f.From, "to": &f.To} {
		if v := q.Get(k); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				problem(w, 400, "invalid_parameter", k+" must be an RFC 3339 time", "")
				return
			}
			*dst = t
		}
	}
	switch f.Status {
	case "", model.SurveySent, model.SurveyAnswered, model.SurveyDeclined, model.SurveyExpired:
	default:
		problem(w, 400, "invalid_parameter", "status must be sent, answered, declined or expired", "")
		return
	}
	if !f.From.Before(f.To) || f.To.Sub(f.From) > 400*24*time.Hour {
		problem(w, 400, "invalid_parameter", "from must be before to, at most 400 days apart", "")
		return
	}
	var items []model.Survey
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		items, err = tx.Surveys(r.Context(), f)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	for i := range items {
		if items[i].Status == model.SurveySent && items[i].ExpiresAt != nil && !items[i].ExpiresAt.After(now) {
			items[i].Status = model.SurveyExpired
		}
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

// GET .../surveys/voice/check?caller&call_id: may the voice agent ask this caller (services)?
func (s *Server) checkVoiceSurvey(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if len(q.Get("caller")) > 40 || len(q.Get("call_id")) > 100 {
		problem(w, 400, "invalid_parameter", "caller or call_id too long", "")
		return
	}
	ok, err := s.Svc.MayAskCaller(r.Context(), r.PathValue("tenant_id"), q.Get("caller"), q.Get("call_id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ask": ok})
}

// POST .../surveys/voice: the answer the voice agent collected at the end of an AI-handled call (services).
func (s *Server) recordVoiceSurvey(w http.ResponseWriter, r *http.Request) {
	var v core.VoiceSurvey
	if !decode(w, r, &v) {
		return
	}
	sv, created, err := s.Svc.RecordVoiceSurvey(r.Context(), r.PathValue("tenant_id"), v)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	status := 201
	if !created {
		status = 200 // the call already had its answer: the first one stands
	}
	writeJSON(w, status, sv)
}
