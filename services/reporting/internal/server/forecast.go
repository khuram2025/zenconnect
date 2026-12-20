package server

import (
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/forecast"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

type forecastQueue struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	DisplayName *string `json:"display_name"`
}

// intradayForecast is GET .../reporting/forecast/intraday?date=&time_zone=&queue= (build plan P1-05):
// conversations per hour for one day from the same weekday in past weeks, the actuals so far, and the
// error the method had on the 28 days before. queue is a queue id, name or number; without it, every
// conversation counts. time_zone defaults to the company's reporting time zone.
func (s *Server) intradayForecast(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	tid := r.PathValue("tenant_id")
	tz := q.Get("time_zone")
	if tz != "" {
		if l, err := time.LoadLocation(tz); err != nil || tz == "Local" || l == nil {
			invalid(w, "time_zone", "unknown time zone")
			return
		}
	}
	sc := report.ScopeFrom(r.Context())
	if sc != nil && q.Get("queue") == "" {
		problem(w, 403, "not_available", "The forecast for the whole company is not available to supervisors limited to their own queues", "Ask for one of your queues (queue=...).")
		return
	}
	var out forecast.Result
	var queue *forecastQueue
	err := s.Store.InTenantReadOnly(r.Context(), tid, 15*time.Second, func(tx pgx.Tx) error {
		if tz == "" {
			st, err := store.GetSettings(r.Context(), tx)
			if err != nil {
				return err
			}
			tz = st.TimeZone
		}
		loc, err := time.LoadLocation(tz)
		if err != nil {
			loc, tz = time.UTC, "UTC"
		}
		now := s.now().In(loc)
		day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
		if v := q.Get("date"); v != "" {
			d, err := time.Parse(time.DateOnly, v)
			if err != nil {
				return errBadDate
			}
			if d.Before(day.AddDate(0, 0, -400)) || d.After(day.AddDate(0, 0, 14)) {
				return errBadDate
			}
			day = d
		}
		queueID := ""
		if v := q.Get("queue"); v != "" {
			var fq forecastQueue
			err := tx.QueryRow(r.Context(), `SELECT id::text, name, display_name FROM acd_queues
			    WHERE id::text = $1 OR name = $1 OR number = $1 ORDER BY (id::text = $1) DESC LIMIT 1`, v).Scan(&fq.ID, &fq.Name, &fq.DisplayName)
			if errors.Is(err, pgx.ErrNoRows) {
				return errNoQueue
			}
			if err != nil {
				return err
			}
			if sc != nil && !slices.Contains(sc.Queues, fq.ID) {
				return errNoQueue // not one of theirs: as if it did not exist
			}
			queue, queueID = &fq, fq.ID
		}
		counts, first, err := forecast.Load(r.Context(), tx, day, loc, queueID)
		if err != nil {
			return err
		}
		out = forecast.Build(counts, day, first, now, tz)
		return nil
	})
	switch {
	case errors.Is(err, errBadDate):
		invalid(w, "date", "a date (YYYY-MM-DD) from 400 days ago to 14 days ahead")
		return
	case errors.Is(err, errNoQueue):
		invalid(w, "queue", "no such queue")
		return
	case err != nil:
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"forecast": out, "queue": queue})
}

var (
	errBadDate = errors.New("bad date")
	errNoQueue = errors.New("no such queue")
)
