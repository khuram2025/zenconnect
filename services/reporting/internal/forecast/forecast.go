// Package forecast is the intraday forecast (build plan P1-05): conversations
// per hour for one day, from the same weekday in past weeks, with the error the
// same method had on the days before it.
//
// The method is deliberately plain so a supervisor can check it by hand: the
// forecast for an hour is the mean of that hour on the same weekday in the last
// Weeks weeks (fewer when the history is shorter); low and high are the
// smallest and largest of those values. With fewer than MinWeeks weeks of
// history there is no forecast.
package forecast

import (
	"context"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// Weeks is how many past same weekdays the forecast averages at most.
	Weeks = 8
	// MinWeeks is the least history that gives a forecast.
	MinWeeks = 4
	// TestDays is how many days before the forecast day are used to measure its error.
	TestDays = 28
)

// Hour is one hour of the forecast day (local time).
type Hour struct {
	Hour     int      `json:"hour"`
	Start    string   `json:"start"` // local, 2006-01-02T15:00:00
	Forecast float64  `json:"forecast"`
	Low      float64  `json:"low"`
	High     float64  `json:"high"`
	Actual   *float64 `json:"actual"` // null for hours that have not started
}

// Accuracy is the error of the same method on the days before the forecast day.
type Accuracy struct {
	DaysTested    int     `json:"days_tested"`
	From          string  `json:"from"`
	To            string  `json:"to"`
	WAPEPct       float64 `json:"wape_pct"`        // sum |forecast - actual| over every hour / sum actual
	DailyErrorPct float64 `json:"daily_error_pct"` // mean |forecast - actual| / actual of the day totals
	BiasPct       float64 `json:"bias_pct"`        // (sum forecast - sum actual) / sum actual; above 0 = forecast too high
}

// Result is the forecast for one day.
type Result struct {
	Date         string    `json:"date"`
	Weekday      string    `json:"weekday"`
	TimeZone     string    `json:"time_zone"`
	Available    bool      `json:"available"`
	Reason       string    `json:"reason,omitempty"`
	WeeksUsed    int       `json:"weeks_used"`
	HistoryWeeks int       `json:"history_weeks"`
	Method       string    `json:"method"`
	Hours        []Hour    `json:"hours"`
	Total        float64   `json:"total_forecast"`
	SoFar        float64   `json:"forecast_so_far"` // up to now, the hour in progress pro rata
	ActualSoFar  float64   `json:"actual_so_far"`
	Accuracy     *Accuracy `json:"accuracy"`
}

// Counts are conversations per local day ("2006-01-02") and hour.
type Counts map[string]*[24]float64

func (c Counts) day(d time.Time) [24]float64 {
	if v := c[d.Format(time.DateOnly)]; v != nil {
		return *v
	}
	return [24]float64{}
}

func civil(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

// predict is the forecast for day from the counts; weeks is how many past same weekdays it used.
func predict(c Counts, day, first time.Time) (mean, low, high [24]float64, weeks int) {
	var vals [][24]float64
	for k := 1; k <= Weeks; k++ {
		d := day.AddDate(0, 0, -7*k)
		if d.Before(first) {
			break
		}
		vals = append(vals, c.day(d))
	}
	if len(vals) < MinWeeks {
		return mean, low, high, len(vals)
	}
	for h := 0; h < 24; h++ {
		low[h], high[h] = math.Inf(1), math.Inf(-1)
		for _, v := range vals {
			mean[h] += v[h]
			low[h] = math.Min(low[h], v[h])
			high[h] = math.Max(high[h], v[h])
		}
		mean[h] /= float64(len(vals))
	}
	return mean, low, high, len(vals)
}

// Build computes the forecast for day (a local calendar date) from counts. first is the first
// local day with any history; now is the current local time (hours that have started get actuals).
func Build(c Counts, day, first, now time.Time, tz string) Result {
	day, first = civil(day), civil(first)
	nowCivil := time.Date(now.Year(), now.Month(), now.Day(), now.Hour(), 0, 0, 0, time.UTC)
	r := Result{Date: day.Format(time.DateOnly), Weekday: day.Weekday().String(), TimeZone: tz, Hours: []Hour{},
		Method: fmt.Sprintf("Mean of the same hour on the same weekday in the last %d weeks (at least %d)", Weeks, MinWeeks)}
	if !first.IsZero() && !first.After(day) {
		r.HistoryWeeks = int(day.Sub(first).Hours() / 24 / 7)
	}
	mean, low, high, weeks := predict(c, day, first)
	r.WeeksUsed = weeks
	if first.IsZero() || weeks < MinWeeks {
		r.Reason = fmt.Sprintf("A forecast needs %d weeks of history; there are %d.", MinWeeks, r.HistoryWeeks)
		r.WeeksUsed = 0
		return r
	}
	r.Available = true
	actual := c.day(day)
	for h := 0; h < 24; h++ {
		start := day.Add(time.Duration(h) * time.Hour)
		x := Hour{Hour: h, Start: start.Format("2006-01-02T15:04:05"), Forecast: round1(mean[h]), Low: low[h], High: high[h]}
		r.Total += mean[h]
		if !start.After(nowCivil) {
			a := actual[h]
			x.Actual = &a
			r.ActualSoFar += a
			// The hour in progress counts for the part of it that has passed, so the pace compares like with like.
			part := 1.0
			if start.Equal(nowCivil) {
				part = float64(now.Minute()*60+now.Second()) / 3600
			}
			r.SoFar += mean[h] * part
		}
		r.Hours = append(r.Hours, x)
	}
	r.Total, r.SoFar = round1(r.Total), round1(r.SoFar)
	r.Accuracy = backtest(c, day, first)
	return r
}

// backtest measures the method on the TestDays days before day, each forecast from its own past.
func backtest(c Counts, day, first time.Time) *Accuracy {
	var absErr, sumAct, sumFc, dayErr float64
	n := 0
	var from, to time.Time
	for i := TestDays; i >= 1; i-- {
		d := day.AddDate(0, 0, -i)
		mean, _, _, weeks := predict(c, d, first)
		if weeks < MinWeeks {
			continue
		}
		act := c.day(d)
		var fd, ad float64
		for h := 0; h < 24; h++ {
			absErr += math.Abs(mean[h] - act[h])
			fd += mean[h]
			ad += act[h]
		}
		sumAct += ad
		sumFc += fd
		if ad > 0 {
			dayErr += math.Abs(fd-ad) / ad
		}
		if from.IsZero() {
			from = d
		}
		to = d
		n++
	}
	if n == 0 || sumAct == 0 {
		return nil
	}
	return &Accuracy{DaysTested: n, From: from.Format(time.DateOnly), To: to.Format(time.DateOnly),
		WAPEPct: round1(100 * absErr / sumAct), DailyErrorPct: round1(100 * dayErr / float64(n)), BiasPct: round1(100 * (sumFc - sumAct) / sumAct)}
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }

// Load reads the counts the forecast for day needs (Weeks weeks before the first tested day, through
// day) and the first day with any conversation, in the caller's tenant transaction. queueID, when
// set, counts only conversations that visited that queue.
func Load(ctx context.Context, tx pgx.Tx, day time.Time, loc *time.Location, queueID string) (Counts, time.Time, error) {
	day = civil(day)
	fromDay := day.AddDate(0, 0, -(TestDays + 7*Weeks))
	from := time.Date(fromDay.Year(), fromDay.Month(), fromDay.Day(), 0, 0, 0, 0, loc)
	next := day.AddDate(0, 0, 1)
	to := time.Date(next.Year(), next.Month(), next.Day(), 0, 0, 0, 0, loc)
	q := `SELECT to_char(v.started_at AT TIME ZONE $3, 'YYYY-MM-DD'), extract(hour FROM v.started_at AT TIME ZONE $3)::int, count(*)
	    FROM rpt_conversations v WHERE v.started_at >= $1 AND v.started_at < $2`
	firstQ := `SELECT min(v.started_at) FROM rpt_conversations v WHERE v.started_at < $1`
	args := []any{from, to, loc.String()}
	fargs := []any{to}
	if queueID != "" {
		cond := ` AND EXISTS (SELECT 1 FROM rpt_conversation_segments s WHERE s.tenant_id = v.tenant_id
		    AND s.conversation_id = v.conversation_id AND s.kind = 'queue' AND s.handler = $%d)`
		q += fmt.Sprintf(cond, 4)
		// Only the window matters for a queue (a full scan of its history would be slow).
		firstQ += fmt.Sprintf(cond, 2) + ` AND v.started_at >= $3`
		args = append(args, queueID)
		fargs = append(fargs, queueID, from)
	}
	q += ` GROUP BY 1, 2`
	c := Counts{}
	rows, err := tx.Query(ctx, q, args...)
	if err != nil {
		return nil, time.Time{}, err
	}
	for rows.Next() {
		var d string
		var h int
		var n float64
		if err := rows.Scan(&d, &h, &n); err != nil {
			rows.Close()
			return nil, time.Time{}, err
		}
		if c[d] == nil {
			c[d] = &[24]float64{}
		}
		c[d][h] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, time.Time{}, err
	}
	var first *time.Time
	if err := tx.QueryRow(ctx, firstQ, fargs...).Scan(&first); err != nil {
		return nil, time.Time{}, err
	}
	if first == nil {
		return c, time.Time{}, nil
	}
	return c, first.In(loc), nil
}
