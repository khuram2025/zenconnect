package server

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/history"
)

// --- figures over time ---

func (s *Server) metricHistory(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("range")
	if name == "" {
		name = "24h"
	}
	g, ok := history.Ranges[name]
	if !ok {
		invalid(w, []fieldErr{{"range", "Choose 1h, 24h, 7d, 30d or 1y."}})
		return
	}
	out, err := history.Read(r.Context(), s.DB, g, time.Now())
	if err != nil {
		s.internal(w, r, err)
		return
	}
	body := map[string]any{"range": name, "step_seconds": out.Step, "at": out.At, "avg": out.Avg, "max": out.Max}
	if snap := s.Collector.Last(); snap != nil {
		body["now"], body["load"] = history.Figures(snap), snap.Load
	}
	writeJSON(w, 200, body)
}

// --- public status page ---

func (s *Server) publicStatus(w http.ResponseWriter, r *http.Request) {
	out, err := s.StatusPage.Public(r.Context(), time.Now())
	if errors.Is(err, history.ErrOff) {
		problem(w, 404, "not_found", "There is no status page here", "")
		return
	}
	if err != nil {
		if s.Log != nil {
			s.Log.Warn("status page", "err", err)
		}
		problem(w, 503, "unavailable", "The status is not known", "")
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) statusPageGet(w http.ResponseWriter, r *http.Request) {
	set, err := history.ReadSettings(r.Context(), s.DB)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	// everything written in the last year, and everything planned
	now := time.Now()
	list, err := history.Notices(r.Context(), s.DB, now.AddDate(-1, 0, 0), now.AddDate(10, 0, 0))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"settings": set, "notices": list})
}

func (s *Server) statusPagePut(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled bool   `json:"enabled"`
		NameEN  string `json:"name_en"`
		NameAR  string `json:"name_ar"`
	}
	if err := readJSON(r, &in, 16<<10); err != nil {
		problem(w, 400, "bad_request", "The request body is not valid", err.Error())
		return
	}
	set := history.Settings{Enabled: in.Enabled, NameEN: strings.TrimSpace(in.NameEN), NameAR: strings.TrimSpace(in.NameAR)}
	var errs []fieldErr
	if runes(set.NameEN) > 120 {
		errs = append(errs, fieldErr{"name_en", "Use at most 120 characters."})
	} else if set.Enabled && set.NameEN == "" {
		errs = append(errs, fieldErr{"name_en", "Enter the name people know you by."})
	}
	if runes(set.NameAR) > 120 {
		errs = append(errs, fieldErr{"name_ar", "Use at most 120 characters."})
	}
	if len(errs) > 0 {
		invalid(w, errs)
		return
	}
	if err := history.SaveSettings(r.Context(), s.DB, set, actor(r)); err != nil {
		s.internal(w, r, err)
		return
	}
	s.StatusPage.Changed()
	writeJSON(w, 200, map[string]any{"ok": true})
}

func runes(s string) int { return len([]rune(s)) }

func (s *Server) noticeSave(w http.ResponseWriter, r *http.Request) {
	n := history.Notice{}
	if err := readJSON(r, &n, 32<<10); err != nil {
		problem(w, 400, "bad_request", "The request body is not valid", err.Error())
		return
	}
	n.ID = r.PathValue("id")
	if n.ID != "" && !uuidRe.MatchString(n.ID) {
		problem(w, 404, "not_found", "Unknown notice", "")
		return
	}
	n.TitleEN, n.TitleAR = strings.TrimSpace(n.TitleEN), strings.TrimSpace(n.TitleAR)
	n.BodyEN, n.BodyAR = strings.TrimSpace(n.BodyEN), strings.TrimSpace(n.BodyAR)
	if n.StartsAt.IsZero() {
		n.StartsAt = time.Now()
	}
	var errs []fieldErr
	if n.Kind != "maintenance" && n.Kind != "incident" && n.Kind != "info" {
		errs = append(errs, fieldErr{"kind", "Choose planned work, incident or information."})
	}
	if n.TitleEN == "" || runes(n.TitleEN) > 160 {
		errs = append(errs, fieldErr{"title_en", "Give the notice a title (at most 160 characters)."})
	}
	if runes(n.TitleAR) > 160 {
		errs = append(errs, fieldErr{"title_ar", "Use at most 160 characters."})
	}
	if runes(n.BodyEN) > 2000 {
		errs = append(errs, fieldErr{"body_en", "Use at most 2,000 characters."})
	}
	if runes(n.BodyAR) > 2000 {
		errs = append(errs, fieldErr{"body_ar", "Use at most 2,000 characters."})
	}
	if n.EndsAt != nil && n.EndsAt.Before(n.StartsAt) {
		errs = append(errs, fieldErr{"ends_at", "The end is before the start."})
	}
	if len(errs) > 0 {
		invalid(w, errs)
		return
	}
	isNew := n.ID == ""
	found, err := history.SaveNotice(r.Context(), s.DB, &n, actor(r))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if !found {
		problem(w, 404, "not_found", "Unknown notice", "")
		return
	}
	s.StatusPage.Changed()
	status := 200
	if isNew {
		status = 201
	}
	writeJSON(w, status, n)
}

func (s *Server) noticeDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	found := false
	if uuidRe.MatchString(id) {
		var err error
		if found, err = history.DeleteNotice(r.Context(), s.DB, id, actor(r)); err != nil {
			s.internal(w, r, err)
			return
		}
	}
	if !found {
		problem(w, 404, "not_found", "Unknown notice", "")
		return
	}
	s.StatusPage.Changed()
	w.WriteHeader(http.StatusNoContent)
}
