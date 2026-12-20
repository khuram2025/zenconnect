package server

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
)

// Campaign audiences from business systems (build plan P4-10): the launch wizard lists the customer lists that
// connected systems offer and reads one list's members, which the dialer then imports (do-not-call numbers are
// removed there).

func (s *Server) listAudiences(w http.ResponseWriter, r *http.Request) {
	sys, err := s.Engine.Audiences(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": sys})
}

func (s *Server) audienceMembers(w http.ResponseWriter, r *http.Request) {
	limit := connector.MaxAudience
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > connector.MaxAudience {
			problem(w, 400, "invalid_parameter", "limit must be 1 to "+strconv.Itoa(connector.MaxAudience), "")
			return
		}
		limit = n
	}
	res, err := s.Engine.AudienceMembers(r.Context(), r.PathValue("tenant_id"), r.PathValue("connection_id"), r.PathValue("audience_id"), limit)
	switch {
	case errors.Is(err, engine.ErrNoAudienceConnection):
		problem(w, 404, "not_found", "No enabled connection with customer lists has this id", "")
	case errors.Is(err, connector.ErrRecordNotFound):
		problem(w, 404, "not_found", "The system has no list with this id", "")
	case err != nil:
		if k := connector.KindOf(err); k != "" {
			problem(w, 502, string(k), "The business system did not answer", truncate(err.Error(), 300))
			return
		}
		s.internal(w, r, err)
	default:
		writeJSON(w, 200, res)
	}
}
