package server

import (
	"net/http"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// qualityCoverage reports how many ended conversations were scored, how fast and why the others were
// not (build plan P2-13: every conversation scored within ten minutes).
func (s *Server) qualityCoverage(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	all, by, err := s.Store.Coverage(r.Context(), r.PathValue("tenant_id"), from, to)
	if err != nil {
		s.fail(w, err)
		return
	}
	ai, err := s.Store.AIHandledCoverage(r.Context(), r.PathValue("tenant_id"), from, to)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "target_seconds": int(store.ScoreWithin.Seconds()),
		"overall": all, "languages": by, "ai_handled": ai})
}

// aiAgentScores is quality per AI agent over a period (AI-handled conversations, migration 100).
func (s *Server) aiAgentScores(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	lang, ok := language(w, r)
	if !ok {
		return
	}
	items, err := s.Store.AIAgentScores(r.Context(), r.PathValue("tenant_id"), from, to, lang)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "items": items})
}

// qualityAgreement compares AI scores with people's reviewed scores (P2-13: 85% within 10 points).
func (s *Server) qualityAgreement(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	all, by, err := s.Store.Agreement(r.Context(), r.PathValue("tenant_id"), from, to)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "points": store.AgreementPoints, "overall": all, "languages": by})
}
