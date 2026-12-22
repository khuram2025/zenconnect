package server

import (
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/forecast"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// workloadForecast is GET .../reporting/forecast/workload?from=&days=&queue=&time_zone= (ADR 0163): calls per half
// hour into each queue, their handling time and the agents they need, for up to 14 days. A supervisor limited to
// their own queues gets those.
func (s *Server) workloadForecast(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	tz := q.Get("time_zone")
	if tz != "" {
		if _, err := time.LoadLocation(tz); err != nil || tz == "Local" {
			invalid(w, "time_zone", "unknown time zone")
			return
		}
	}
	days := 7
	if v := q.Get("days"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 14 {
			invalid(w, "days", "1 to 14")
			return
		}
		days = n
	}
	var queues []string // nil: every queue
	if sc := report.ScopeFrom(r.Context()); sc != nil {
		queues = append([]string{}, sc.Queues...)
	}
	if v := q.Get("queue"); v != "" {
		if !uuidRe.MatchString(v) || (queues != nil && !slices.Contains(queues, v)) {
			invalid(w, "queue", "no such queue")
			return
		}
		queues = []string{v}
	}
	var set forecast.PlanSettings
	var from time.Time
	plans := []forecast.QueuePlan{}
	err := s.Store.InTenantReadOnly(r.Context(), r.PathValue("tenant_id"), 20*time.Second, func(tx pgx.Tx) error {
		st, err := store.GetSettings(r.Context(), tx)
		if err != nil {
			return err
		}
		if tz == "" {
			tz = st.Zone
		}
		loc, err := time.LoadLocation(tz)
		if err != nil {
			loc, tz = time.UTC, "UTC"
		}
		now := s.now().In(loc)
		today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
		from = today
		if v := q.Get("from"); v != "" {
			d, err := time.Parse(time.DateOnly, v)
			if err != nil || d.Before(today.AddDate(0, 0, -120)) || d.After(today.AddDate(0, 0, 90)) {
				return errBadDate
			}
			from = d
		}
		if set, err = forecast.LoadPlanSettings(r.Context(), tx); err != nil {
			return err
		}
		adj, err := forecast.LoadAdjustments(r.Context(), tx, from, days)
		if err != nil {
			return err
		}
		hist, err := forecast.LoadWorkload(r.Context(), tx, from, days, now, queues)
		if err != nil {
			return err
		}
		for _, h := range hist {
			plans = append(plans, h.Plan(from, days, now, set, adj[h.ID]))
		}
		return nil
	})
	switch {
	case errors.Is(err, errBadDate):
		invalid(w, "from", "a date (YYYY-MM-DD) from 120 days ago to 90 days ahead")
	case err != nil:
		s.fail(w, r, err)
	default:
		writeJSON(w, 200, map[string]any{"from": from.Format(time.DateOnly), "days": days, "time_zone": tz, "settings": set, "queues": plans})
	}
}
