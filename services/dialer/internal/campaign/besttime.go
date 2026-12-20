package campaign

import (
	"hash/fnv"
	"sort"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
)

// Best-time dialling (build plan P4-11, ADR 0012 section 11).
//
// Every dial adds to the number's hour (UTC) in dialer_contact_hours: one dial, and one answer when a person
// (or an unknown AMD result) picked up. Before a record is dialled, the engine ranks the hours in which the
// number has answered at least once by their smoothed answer rate (answers + 1) / (dials + 2), the mean of a
// Beta(1, 1) prior updated with the number's own history, so one lucky answer does not outrank a steady hour.
// Ties go to the hour with more answers, then the earlier hour. The record is called in the best-ranked hour
// whose next start (plus a spread of up to 45 minutes from the record id) falls within max_delay_hours and
// inside the calling hours of every zone the number may be in. If that hour is the current one, it is dialled
// now; if no ranked hour qualifies, or the number has never answered, the record keeps the default order
// (callbacks, priority, due time). A holdout share of records (by record id) always keeps the default order,
// so the campaign's connect rate can be reported with and without best time (best_time_group on each attempt).

// Best-time groups stored on attempts.
const (
	GroupBestTime  = "best_time"
	GroupControl   = "control"
	GroupNoHistory = "no_history"
)

// RankedHours returns the UTC hours in which the number answered at least once, best first.
func RankedHours(h [24]HourStat) []int {
	var hours []int
	for i, s := range h {
		if s.Answers > 0 {
			hours = append(hours, i)
		}
	}
	score := func(i int) float64 { return float64(h[i].Answers+1) / float64(h[i].Dials+2) }
	sort.SliceStable(hours, func(a, b int) bool {
		x, y := hours[a], hours[b]
		if sa, sb := score(x), score(y); sa != sb {
			return sa > sb
		}
		if h[x].Answers != h[y].Answers {
			return h[x].Answers > h[y].Answers
		}
		return x < y
	})
	return hours
}

func idHash(id string) uint32 {
	f := fnv.New32a()
	_, _ = f.Write([]byte(id))
	return f.Sum32()
}

// InHoldout reports whether a record keeps the default order (the control group).
func InHoldout(recordID string, pct int) bool {
	return pct > 0 && int(idHash(recordID)%100) < pct
}

// BestTimePlan decides for one record. It returns the group, the chosen hour (-1 for none) and, when the
// record should wait for that hour, the time to dial it (zero time = dial now).
func BestTimePlan(s BestTimeSettings, recordID string, hist [24]HourStat, rules compliance.Rules, zones []*time.Location, now time.Time) (group string, hour int, at time.Time) {
	now = now.UTC()
	ranked := RankedHours(hist)
	if InHoldout(recordID, s.HoldoutPct) {
		// The control group keeps the default order; its best hour is kept for the report (the number
		// had history), so connect rates compare numbers with history in both groups.
		if len(ranked) > 0 {
			return GroupControl, ranked[0], time.Time{}
		}
		return GroupControl, -1, time.Time{}
	}
	if len(ranked) == 0 {
		return GroupNoHistory, -1, time.Time{}
	}
	maxDelay := time.Duration(max(1, s.MaxDelayHours)) * time.Hour
	spread := time.Duration(idHash(recordID+"/m")%45) * time.Minute
	for _, h := range ranked {
		if h == now.Hour() {
			return GroupBestTime, h, time.Time{}
		}
		start := time.Date(now.Year(), now.Month(), now.Day(), h, 0, 0, 0, time.UTC)
		if !start.After(now) {
			start = start.Add(24 * time.Hour)
		}
		t := start.Add(spread)
		if t.Sub(now) > maxDelay || !rules.InHours(zones, t) {
			continue
		}
		return GroupBestTime, h, t
	}
	return GroupBestTime, -1, time.Time{}
}
