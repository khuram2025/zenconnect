package server

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// period reads from / to (RFC 3339); the default is the last 30 days.
func period(w http.ResponseWriter, r *http.Request) (time.Time, time.Time, bool) {
	to, from := time.Now(), time.Time{}
	q := r.URL.Query()
	for name, dst := range map[string]*time.Time{"from": &from, "to": &to} {
		if v := q.Get(name); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				problem(w, 400, "invalid", name+" must be an RFC 3339 time", "")
				return from, to, false
			}
			*dst = t
		}
	}
	if from.IsZero() {
		from = to.Add(-30 * 24 * time.Hour)
	}
	if !from.Before(to) || to.Sub(from) > 366*24*time.Hour {
		problem(w, 400, "invalid", "from must be before to, at most a year apart", "")
		return from, to, false
	}
	return from, to, true
}

var langCode = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)

// language reads the optional language filter (a BCP-47 code such as en or ar; empty for all).
func language(w http.ResponseWriter, r *http.Request) (string, bool) {
	l := r.URL.Query().Get("language")
	if l != "" && !langCode.MatchString(l) {
		problem(w, 400, "invalid", "language must be a language code such as en or ar", "")
		return "", false
	}
	return l, true
}

// searchTranscripts finds calls and chats by what was said.
func (s *Server) searchTranscripts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	text := strings.TrimSpace(q.Get("q"))
	if text == "" || utf8.RuneCountInString(text) > 200 {
		problem(w, 400, "invalid", "q (1-200 characters) is required", "")
		return
	}
	f := store.SearchFilter{Query: text, Speaker: q.Get("speaker")}
	switch f.Speaker {
	case "", "customer", "agent", "unknown":
	default:
		problem(w, 400, "invalid", "speaker must be customer, agent or unknown", "")
		return
	}
	if q.Get("from") != "" || q.Get("to") != "" {
		from, to, ok := period(w, r)
		if !ok {
			return
		}
		f.From, f.To = &from, &to
	}
	f.Limit, _ = strconv.Atoi(q.Get("limit"))
	own, err := s.ownExtensions(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	f.AgentExtensions, f.OrQueues = own, ownQueues(r)
	hits, err := s.Store.SearchTranscripts(r.Context(), r.PathValue("tenant_id"), f)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": hits})
}

// agentScores is the agent scorecard: quality per agent over a period.
// Agents get only their own row.
func (s *Server) agentScores(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	lang, ok := language(w, r)
	if !ok {
		return
	}
	own, err := s.ownExtensions(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	if ext := r.URL.Query().Get("agent_extension"); ext != "" && own == nil {
		own = []string{ext}
	}
	if own != nil && len(own) == 0 {
		writeJSON(w, 200, map[string]any{"from": from, "to": to, "items": []any{}})
		return
	}
	items, err := s.Store.AgentScores(r.Context(), r.PathValue("tenant_id"), from, to, own, lang)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "items": items})
}

// insightsOverview summarises topics, reasons, trackers and quality.
func (s *Server) insightsOverview(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	o, err := s.Store.InsightsOverview(r.Context(), r.PathValue("tenant_id"), from, to)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "overview": o})
}
