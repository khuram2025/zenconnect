package forecast

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
)

// The workload forecast (workforce plan, ADR 0036): voice calls into each queue per half hour for the coming days,
// how long they take, and how many agents that needs. The method is the intraday forecast's: the mean of the same
// half hour on the same weekday in the last Weeks weeks, so a supervisor can check it by hand.

const (
	// Slots is half hours in a day.
	Slots       = 48
	slotSeconds = 1800
	// AssumedAHT is the handling time used until a queue has answered calls to measure.
	AssumedAHT = 300
	// minHourCalls is how many answered calls an hour of the day needs for a handling time of its own.
	minHourCalls = 30
)

// Slot is one half hour of a planned day.
type Slot struct {
	Start     time.Time `json:"start"`
	Calls     float64   `json:"calls"`
	Low       float64   `json:"low"`
	High      float64   `json:"high"`
	AHT       int       `json:"aht_seconds"`
	Answering int       `json:"agents_answering"`
	Scheduled int       `json:"agents_scheduled"`
	Actual    *int      `json:"actual"` // null until the half hour is over
}

// PlanDay is one day of a queue's workload.
type PlanDay struct {
	Date          string  `json:"date"`
	AdjustmentPct int     `json:"adjustment_pct"`
	Note          string  `json:"adjustment_note,omitempty"`
	Calls         float64 `json:"calls"`
	Slots         []Slot  `json:"slots"`
}

// QueuePlan is one queue's workload for the days asked for.
type QueuePlan struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	SLASeconds  int       `json:"sla_seconds"`
	Available   bool      `json:"available"`
	Reason      string    `json:"reason,omitempty"`
	WeeksUsed   int       `json:"weeks_used"`
	AHTMeasured bool      `json:"aht_measured"`
	Days        []PlanDay `json:"days"`
	Accuracy    *Accuracy `json:"accuracy"`
}

// PlanSettings are the company's planning rules (wfm_settings, migration 163).
type PlanSettings struct {
	TargetPct       int `json:"sla_target_pct"`
	MaxOccupancyPct int `json:"max_occupancy_pct"`
	ShrinkagePct    int `json:"shrinkage_pct"`
}

// Adjustment is a supervisor's change to one day of one queue.
type Adjustment struct {
	Pct  int
	Note string
}

// History is what is known about one queue: calls per local day and half hour, and handling times.
type History struct {
	ID, Name   string
	SLASeconds int
	First      time.Time // first local day with a call (zero: none)
	Calls      map[string]*[Slots]float64
	talk       [24]float64 // seconds, by hour of the day
	answered   [24]float64
	wrap       float64 // seconds, over every answered call
}

func (h *History) day(d time.Time) [Slots]float64 {
	if v := h.Calls[d.Format(time.DateOnly)]; v != nil {
		return *v
	}
	return [Slots]float64{}
}

// aht is the handling time (talk and wrap-up) of calls that arrive in the given hour.
func (h *History) aht(hour int) (float64, bool) {
	var talk, n float64
	for i := range h.talk {
		talk += h.talk[i]
		n += h.answered[i]
	}
	if n == 0 {
		return AssumedAHT, false
	}
	wrap := h.wrap / n
	if h.answered[hour] >= minHourCalls {
		return math.Max(1, h.talk[hour]/h.answered[hour]+wrap), true
	}
	return math.Max(1, talk/n+wrap), true
}

// predict is the forecast for day from the same weekdays before cutoff (a local day, itself left out).
func (h *History) predict(day, cutoff time.Time) (mean, low, high [Slots]float64, weeks int) {
	var vals [][Slots]float64
	for d := day.AddDate(0, 0, -7); len(vals) < Weeks && !h.First.IsZero() && !d.Before(h.First); d = d.AddDate(0, 0, -7) {
		if d.Before(cutoff) {
			vals = append(vals, h.day(d))
		}
	}
	if len(vals) < MinWeeks {
		return mean, low, high, len(vals)
	}
	for s := 0; s < Slots; s++ {
		low[s], high[s] = math.Inf(1), math.Inf(-1)
		for _, v := range vals {
			mean[s] += v[s] / float64(len(vals))
			low[s] = math.Min(low[s], v[s])
			high[s] = math.Max(high[s], v[s])
		}
	}
	return mean, low, high, len(vals)
}

// Plan is the queue's workload for days days from from (a local calendar date), as known at the start of the
// first day or now, whichever is earlier. now is in the company's zone.
func (h *History) Plan(from time.Time, days int, now time.Time, set PlanSettings, adj map[string]Adjustment) QueuePlan {
	from = civil(from)
	cutoff := civil(now)
	if from.Before(cutoff) {
		cutoff = from
	}
	p := QueuePlan{ID: h.ID, Name: h.Name, SLASeconds: h.SLASeconds, Days: []PlanDay{}}
	st := Staffing{TargetPct: float64(set.TargetPct), SLASeconds: float64(h.SLASeconds),
		MaxOccupancyPct: float64(set.MaxOccupancyPct), ShrinkagePct: float64(set.ShrinkagePct)}
	p.WeeksUsed = Weeks
	for i := 0; i < days; i++ {
		day := from.AddDate(0, 0, i)
		mean, low, high, weeks := h.predict(day, cutoff)
		p.WeeksUsed = min(p.WeeksUsed, weeks)
		if weeks < MinWeeks {
			p.Reason = fmt.Sprintf("A forecast needs %d weeks of calls in this queue; there are %d.", MinWeeks, weeks)
			p.Days = []PlanDay{}
			return p
		}
		date := day.Format(time.DateOnly)
		a := adj[date]
		k := 1 + float64(a.Pct)/100
		actual := h.day(day)
		pd := PlanDay{Date: date, AdjustmentPct: a.Pct, Note: a.Note, Slots: []Slot{}}
		var total float64
		for s := 0; s < Slots; s++ {
			start := time.Date(day.Year(), day.Month(), day.Day(), s/2, s%2*30, 0, 0, now.Location())
			if start.Hour() != s/2 {
				continue // the clock skips this half hour today
			}
			aht, measured := h.aht(s / 2)
			p.AHTMeasured = measured
			x := Slot{Start: start.UTC(), Calls: round1(mean[s] * k), Low: round1(low[s] * k), High: round1(high[s] * k), AHT: int(math.Round(aht))}
			x.Answering, x.Scheduled = st.Agents(mean[s]*k, aht)
			if !start.Add(slotSeconds * time.Second).After(now) {
				n := int(actual[s])
				x.Actual = &n
			}
			total += mean[s] * k
			pd.Slots = append(pd.Slots, x)
		}
		pd.Calls = round1(total)
		p.Days = append(p.Days, pd)
	}
	p.Available = true
	p.Accuracy = h.backtest(cutoff)
	return p
}

// backtest is the error on the TestDays days before cutoff, each forecast a week ahead, as a schedule is made.
func (h *History) backtest(cutoff time.Time) *Accuracy {
	var absErr, sumAct, sumFc, dayErr float64
	var from, to time.Time
	n, busy := 0, 0
	for i := TestDays; i >= 1; i-- {
		d := cutoff.AddDate(0, 0, -i)
		mean, _, _, weeks := h.predict(d, d.AddDate(0, 0, -6))
		if weeks < MinWeeks {
			continue
		}
		act := h.day(d)
		var fd, ad float64
		for s := 0; s < Slots; s++ {
			absErr += math.Abs(mean[s] - act[s])
			fd += mean[s]
			ad += act[s]
		}
		sumAct += ad
		sumFc += fd
		if ad > 0 {
			dayErr += math.Abs(fd-ad) / ad
			busy++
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
		WAPEPct: round1(100 * absErr / sumAct), DailyErrorPct: round1(100 * dayErr / float64(busy)), BiasPct: round1(100 * (sumFc - sumAct) / sumAct)}
}

// LoadWorkload reads the history the plan for from..from+days needs, for every enabled queue (or only those in
// queues), in the caller's tenant transaction. Only calls count: a queue's chats and e-mails are handled several
// at a time, which these staffing rules do not cover. Callers who hung up at once (short_abandon) are left out.
func LoadWorkload(ctx context.Context, tx pgx.Tx, from time.Time, days int, now time.Time, queues []string) ([]*History, error) {
	loc := now.Location()
	cutoff := civil(now)
	if from = civil(from); from.Before(cutoff) {
		cutoff = from
	}
	at := func(d time.Time) time.Time { return time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, loc) }
	// The oldest day read: Weeks weeks before the first tested day, whose own last week is left out.
	since := at(cutoff.AddDate(0, 0, -(TestDays + 7*(Weeks+1))))
	until := at(from.AddDate(0, 0, days))

	var out []*History
	byID := map[string]*History{}
	rows, err := tx.Query(ctx, `SELECT id::text, coalesce(display_name, name), sla_seconds FROM acd_queues
	    WHERE enabled AND ($1::text[] IS NULL OR id::text = ANY ($1)) ORDER BY number`, queues)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		h := &History{Calls: map[string]*[Slots]float64{}}
		if err := rows.Scan(&h.ID, &h.Name, &h.SLASeconds); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, h)
		byID[h.ID] = h
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = tx.Query(ctx, `
	    SELECT queue_id::text, to_char(l, 'YYYY-MM-DD'), extract(hour FROM l)::int * 2 + (extract(minute FROM l)::int / 30),
	           count(*), count(talk_seconds) FILTER (WHERE answered_at IS NOT NULL),
	           coalesce(sum(talk_seconds) FILTER (WHERE answered_at IS NOT NULL), 0)
	      FROM (SELECT queue_id, answered_at, talk_seconds, leg_started_at AT TIME ZONE $3 AS l FROM rpt_queue_legs
	             WHERE leg_started_at >= $1 AND leg_started_at < $2 AND channel = 'voice' AND NOT short_abandon) x
	     GROUP BY 1, 2, 3`, since, until, loc.String())
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id, day string
		var slot int
		var calls, answered, talk float64
		if err := rows.Scan(&id, &day, &slot, &calls, &answered, &talk); err != nil {
			rows.Close()
			return nil, err
		}
		h := byID[id]
		if h == nil {
			continue
		}
		if h.Calls[day] == nil {
			h.Calls[day] = &[Slots]float64{}
		}
		h.Calls[day][slot] = calls
		if d, err := time.Parse(time.DateOnly, day); err == nil && (h.First.IsZero() || d.Before(h.First)) {
			h.First = d
		}
		h.answered[slot/2] += answered
		h.talk[slot/2] += talk
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Wrap-up belongs to the queue the call was answered from.
	// Months of both tables are read, so join them by hashing: with stale statistics PostgreSQL would look up every
	// wrap-up on its own and run out of time.
	if _, err := tx.Exec(ctx, `SELECT set_config('enable_nestloop', 'off', true)`); err != nil {
		return nil, err
	}
	rows, err = tx.Query(ctx, `
	    SELECT l.queue_id::text, sum(extract(epoch FROM s.ended_at - s.started_at))::float8
	      FROM rpt_agent_states s JOIN rpt_queue_legs l
	        ON l.tenant_id = s.tenant_id AND l.contact_id = s.contact_id AND l.agent_id = s.agent_id AND l.answered_at IS NOT NULL
	     WHERE s.state = 'wrap_up' AND s.ended_at IS NOT NULL AND s.started_at >= $1 AND s.started_at < $2
	       AND l.channel = 'voice' AND l.leg_started_at >= $1 AND l.leg_started_at < $2 AND NOT l.short_abandon
	     GROUP BY 1`, since, until)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var wrap float64
		if err := rows.Scan(&id, &wrap); err != nil {
			return nil, err
		}
		if h := byID[id]; h != nil {
			h.wrap = wrap
		}
	}
	return out, rows.Err()
}

// LoadPlanSettings reads the company's planning rules (the table's defaults when it has set none).
func LoadPlanSettings(ctx context.Context, tx pgx.Tx) (PlanSettings, error) {
	s := PlanSettings{TargetPct: 80, MaxOccupancyPct: 85, ShrinkagePct: 10}
	err := tx.QueryRow(ctx, `SELECT sla_target_pct, max_occupancy_pct, shrinkage_pct FROM wfm_settings`).
		Scan(&s.TargetPct, &s.MaxOccupancyPct, &s.ShrinkagePct)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, nil
	}
	return s, err
}

// LoadAdjustments reads the supervisors' changes for the days asked for, by queue and day.
func LoadAdjustments(ctx context.Context, tx pgx.Tx, from time.Time, days int) (map[string]map[string]Adjustment, error) {
	rows, err := tx.Query(ctx, `SELECT queue_id::text, to_char(day, 'YYYY-MM-DD'), percent, coalesce(note, '')
	    FROM wfm_forecast_adjustments WHERE day >= $1::date AND day < $1::date + $2::int`, from.Format(time.DateOnly), days)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]map[string]Adjustment{}
	for rows.Next() {
		var q, d string
		var a Adjustment
		if err := rows.Scan(&q, &d, &a.Pct, &a.Note); err != nil {
			return nil, err
		}
		if out[q] == nil {
			out[q] = map[string]Adjustment{}
		}
		out[q][d] = a
	}
	return out, rows.Err()
}
