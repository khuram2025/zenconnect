package server

import (
	"net/http"
	"sort"
	"time"
	_ "time/tzdata" // company time zones without OS zone files in the image

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Integrations overview (build plan P3-11): connected systems with their
// health, today's counts, the last 12 hours per connection and the last 24
// hours split by who acted. Built from the hourly activity counters (077).

type overviewCounts struct {
	Reads      int `json:"reads"`
	Writes     int `json:"writes"`
	ScreenPops int `json:"screen_pops"`
	Failed     int `json:"failed"`
	Approved   int `json:"approved"`
}

func (c *overviewCounts) add(kind string, n int) {
	switch kind {
	case store.ActRead:
		c.Reads += n
	case store.ActWrite:
		c.Writes += n
	case store.ActScreenPop:
		c.ScreenPops += n
	case store.ActFailed:
		c.Failed += n
	case store.ActApproved:
		c.Approved += n
	}
}

type overviewConnection struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Connector     string         `json:"connector"`
	Enabled       bool           `json:"enabled"`
	Status        string         `json:"status"`
	StatusDetail  string         `json:"status_detail,omitempty"`
	LastCheckedAt *time.Time     `json:"last_checked_at"`
	Today         overviewCounts `json:"today"`
	// Hourly is the number of events (reads, writes, screen pops, failures)
	// in each of the last 12 hours, oldest first, the current hour last.
	Hourly []int `json:"hourly"`
}

type overviewToday struct {
	AIActions     int `json:"ai_actions"`
	AIReads       int `json:"ai_reads"`
	AIWrites      int `json:"ai_writes"`
	PersonActions int `json:"person_actions"`
	ScreenPops    int `json:"screen_pops"`
	Approved      int `json:"approved"`
	Failed        int `json:"failed"`
}

type overviewHour struct {
	Hour   time.Time `json:"hour"`
	AI     int       `json:"ai"`
	People int       `json:"people"`
	System int       `json:"system"`
}

func (s *Server) overview(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	loc := time.UTC
	if tz := r.URL.Query().Get("tz"); tz != "" {
		l, err := time.LoadLocation(tz)
		if err != nil || len(tz) > 64 {
			problem(w, 400, "invalid_parameter", "Unknown time zone", "")
			return
		}
		loc = l
	}
	now := time.Now()
	if s.Engine != nil {
		now = s.Engine.Now()
	}
	nowHour := now.UTC().Truncate(time.Hour)
	local := now.In(loc)
	dayStart := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc).UTC()
	since := nowHour.Add(-23 * time.Hour)
	if dayStart.Before(since) {
		since = dayStart
	}

	// Every connection of the company (an appliance has a handful; stop at 500).
	var conns []store.Connection
	cursor := ""
	for len(conns) < 500 {
		items, next, err := s.Store.ListConnections(r.Context(), tid, cursor, 200)
		if err != nil {
			s.internal(w, r, err)
			return
		}
		conns = append(conns, items...)
		if next == "" {
			break
		}
		cursor = next
	}
	rows, err := s.Store.ActivitySince(r.Context(), tid, since)
	if err != nil {
		s.internal(w, r, err)
		return
	}

	byID := map[string]*overviewConnection{}
	out := make([]*overviewConnection, 0, len(conns))
	for _, c := range conns {
		oc := &overviewConnection{ID: c.ID, Name: c.Name, Connector: c.Connector, Enabled: c.Enabled,
			Status: c.Status, StatusDetail: c.StatusDetail, LastCheckedAt: c.LastCheckedAt, Hourly: make([]int, 12)}
		if !c.Enabled {
			oc.Status = "disabled"
		}
		byID[c.ID] = oc
		out = append(out, oc)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Enabled != out[j].Enabled {
			return out[i].Enabled
		}
		return out[i].Name < out[j].Name
	})

	var today overviewToday
	hours := make([]overviewHour, 24)
	for i := range hours {
		hours[i].Hour = nowHour.Add(time.Duration(i-23) * time.Hour)
	}
	for _, a := range rows {
		h := a.Hour.UTC()
		if !h.Before(dayStart) {
			if oc := byID[a.ConnectionID]; oc != nil {
				oc.Today.add(a.Kind, a.N)
			}
			switch {
			case a.Kind == store.ActScreenPop:
				today.ScreenPops += a.N
			case a.Kind == store.ActApproved:
				today.Approved += a.N
			case a.Kind == store.ActFailed:
				today.Failed += a.N
			case a.Actor == store.ActorAI:
				today.AIActions += a.N
				if a.Kind == store.ActWrite {
					today.AIWrites += a.N
				} else {
					today.AIReads += a.N
				}
			case a.Actor == store.ActorPerson:
				today.PersonActions += a.N
			}
		}
		if a.Kind == store.ActApproved { // approvals are already counted as a write
			continue
		}
		if back := int(nowHour.Sub(h) / time.Hour); back >= 0 && back < 12 {
			if oc := byID[a.ConnectionID]; oc != nil {
				oc.Hourly[11-back] += a.N
			}
		}
		if back := int(nowHour.Sub(h) / time.Hour); back >= 0 && back < 24 && a.Kind != store.ActFailed {
			switch a.Actor {
			case store.ActorAI:
				hours[23-back].AI += a.N
			case store.ActorPerson:
				hours[23-back].People += a.N
			default:
				hours[23-back].System += a.N
			}
		}
	}
	interval := 0
	if s.Engine != nil {
		interval = int(s.Engine.HealthInterval() / time.Second)
	}
	writeJSON(w, 200, map[string]any{
		"generated_at":            now.UTC(),
		"time_zone":               loc.String(),
		"health_interval_seconds": interval,
		"connections":             out,
		"today":                   today,
		"hours":                   hours,
	})
}
