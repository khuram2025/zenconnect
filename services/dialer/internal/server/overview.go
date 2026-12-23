package server

import (
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

// The campaigns page (build plan P4-13): GET .../campaigns/overview?tz=Asia/Dubai.
//
// tiles      calls placed today, connect rate today (and with / without best time over the last 7 days),
//            conversions today, the share of AI-connected calls the AI handled end to end, and the abandon
//            rate today next to the lowest limit of the running campaigns' packs
// campaigns  every campaign but archived ones: mode, status, AI agent, progress, connect rate, source, the
//            funnel and calls per hour for today, pacing (lines, calling window today, retries left)

type overviewTiles struct {
	CallsPlacedToday   int      `json:"calls_placed_today"`
	RunningCampaigns   int      `json:"running_campaigns"`
	ConnectRatePct     *float64 `json:"connect_rate_pct"`
	BestTimeLiftPts    *float64 `json:"best_time_lift_pts"`
	BestTimeRatePct    *float64 `json:"best_time_rate_pct"`
	WithoutRatePct     *float64 `json:"without_best_time_rate_pct"`
	ConversionsToday   int      `json:"conversions_today"`
	ConversionPct      *float64 `json:"conversion_pct"`
	AIHandledPct       *float64 `json:"ai_handled_pct"`
	AIConnectedToday   int      `json:"ai_connected_today"`
	AbandonRatePct     *float64 `json:"abandon_rate_pct"`
	AbandonLimitPct    *float64 `json:"abandon_limit_pct"`
	LiveAnswersToday   int      `json:"live_answers_today"`
	AbandonedToday     int      `json:"abandoned_today"`
	DNCCheckedPct      *float64 `json:"dnc_checked_pct"`
	BestTimeSampleSize int      `json:"best_time_sample"`
}

type overviewCampaign struct {
	campaign.Campaign
	Figures        *store.CampaignFigures `json:"figures"`
	ConnectRatePct *float64               `json:"connect_rate_pct"`
	SourceLabel    string                 `json:"source_label"`
	Scheduled      bool                   `json:"scheduled"`
	CallingWindow  *window                `json:"calling_window"`
	Lines          float64                `json:"lines"`
	Live           *campaign.Stats        `json:"live"`
}

type window struct {
	Start string `json:"start"`
	End   string `json:"end"`
	Zone  string `json:"zone"`
}

func pct(n, d int) *float64 {
	if d <= 0 {
		return nil
	}
	v := float64(int(float64(n)*1000/float64(d))) / 10
	return &v
}

func (s *Server) overview(w http.ResponseWriter, r *http.Request) {
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	loc := time.UTC
	if tz := r.URL.Query().Get("tz"); tz != "" {
		l, err := time.LoadLocation(tz)
		if err != nil {
			problem(w, 400, "invalid", "Unknown time zone", tz)
			return
		}
		loc = l
	}
	now := s.now()
	y, m, d := now.In(loc).Date()
	dayStart := time.Date(y, m, d, 0, 0, 0, 0, loc)
	var cs []campaign.Campaign
	for cursor := ""; ; {
		page, next, err := s.Store.ListCampaigns(ctx, tid, scopeQueues(ctx), "", 500, cursor)
		if err != nil {
			s.fail(w, err)
			return
		}
		cs = append(cs, page...)
		if next == "" {
			break
		}
		cursor = next
	}
	success := map[string][]string{}
	for _, c := range cs {
		for _, dd := range c.Dispositions {
			if dd.Success {
				success[c.ID] = append(success[c.ID], dd.Code)
			}
		}
	}
	figs, err := s.Store.OverviewFigures(ctx, tid, dayStart, loc, success)
	if err != nil {
		s.fail(w, err)
		return
	}
	var bt []store.BestTimeGroup
	if scopeFrom(ctx) == nil { // the whole company's figure
		if bt, err = s.Store.BestTimeReport(ctx, tid, "", now.Add(-7*24*time.Hour)); err != nil {
			s.fail(w, err)
			return
		}
	}
	e, _ := s.engine(r)
	tiles := overviewTiles{}
	items := []overviewCampaign{}
	limit := 0.0
	dials := 0
	for _, c := range cs {
		if c.Status == campaign.StatusArchived {
			continue
		}
		f := figs[c.ID]
		if f == nil {
			f = &store.CampaignFigures{CampaignID: c.ID, Hourly: []store.Hour{}}
		}
		oc := overviewCampaign{Campaign: c, Figures: f, ConnectRatePct: pct(f.Live, f.Dials), SourceLabel: sourceLabel(c, f),
			Scheduled: c.Status == campaign.StatusRunning && c.StartAt != nil && now.Before(*c.StartAt)}
		if e != nil {
			if st, ok := e.Stats(c.ID); ok {
				oc.Live = &st
				if c.Status == campaign.StatusRunning && st.Abandon.LimitPct > 0 && (limit == 0 || st.Abandon.LimitPct < limit) {
					limit = st.Abandon.LimitPct
				}
			}
		}
		oc.Lines = lines(c, oc.Live)
		if pack, err := s.Store.PackFor(ctx, tid, c.DefaultCountry, c.DefaultCountry); err == nil {
			oc.CallingWindow = windowToday(compliance.Merge(pack, c.Restrictions), c.DefaultCountry, now)
		}
		if c.Status == campaign.StatusRunning && !oc.Scheduled {
			tiles.RunningCampaigns++
		}
		t := f.Today
		tiles.CallsPlacedToday += t.Dials
		tiles.LiveAnswersToday += t.Live
		tiles.ConversionsToday += t.Converted
		tiles.AIConnectedToday += t.AIConnected
		tiles.AbandonedToday += t.Abandoned
		dials += t.Dials
		items = append(items, oc)
	}
	aiContained := 0
	for _, it := range items {
		aiContained += it.Figures.Today.AIContained
	}
	tiles.ConnectRatePct = pct(tiles.LiveAnswersToday, tiles.CallsPlacedToday)
	tiles.ConversionPct = pct(tiles.ConversionsToday, tiles.CallsPlacedToday)
	tiles.AIHandledPct = pct(aiContained, tiles.AIConnectedToday)
	tiles.AbandonRatePct = pct(tiles.AbandonedToday, tiles.LiveAnswersToday)
	if limit > 0 {
		tiles.AbandonLimitPct = &limit
	}
	if dials > 0 {
		hundred := 100.0 // every dial passes the do-not-call check before it is placed (compliance.Check)
		tiles.DNCCheckedPct = &hundred
	}
	var with, without *store.BestTimeGroup
	for i := range bt {
		switch bt[i].Group {
		case campaign.GroupBestTime:
			with = &bt[i]
		case "control_with_history":
			without = &bt[i]
		}
	}
	if with != nil && without != nil && with.Dials >= 20 && without.Dials >= 20 {
		a, b := with.RatePct, without.RatePct
		lift := float64(int((a-b)*10)) / 10
		tiles.BestTimeRatePct, tiles.WithoutRatePct, tiles.BestTimeLiftPts = &a, &b, &lift
		tiles.BestTimeSampleSize = with.Dials + without.Dials
	}
	sort.SliceStable(items, func(i, j int) bool { return rank(items[i]) < rank(items[j]) })
	writeJSON(w, 200, map[string]any{"tiles": tiles, "campaigns": items, "best_time": orEmpty(bt), "day_start": dayStart,
		"time_zone": loc.String(), "at": now})
}

// rank orders the table: running, scheduled, paused, draft, completed.
func rank(c overviewCampaign) int {
	switch {
	case c.Status == campaign.StatusRunning && !c.Scheduled:
		return 0
	case c.Scheduled:
		return 1
	case c.Status == campaign.StatusPaused:
		return 2
	case c.Status == campaign.StatusDraft:
		return 3
	}
	return 4
}

func sourceLabel(c campaign.Campaign, f *store.CampaignFigures) string {
	if c.Source != "" {
		return c.Source
	}
	switch f.LastSource {
	case "csv":
		return "CSV file"
	case "integration":
		if f.LastListName != "" {
			return f.LastListName
		}
		return "Integration"
	case "api":
		return "API"
	}
	return ""
}

// lines is how many lines the campaign dials per agent (or per free AI session).
func lines(c campaign.Campaign, st *campaign.Stats) float64 {
	switch c.Mode {
	case compliance.ModeAIAgent, compliance.ModePower:
		if c.Pacing.LinesPerAgent > 0 {
			return c.Pacing.LinesPerAgent
		}
		return 1
	case compliance.ModePredictive:
		if st != nil && st.Aggressive > 0 {
			return float64(int(st.Aggressive*10)) / 10
		}
	}
	return 1
}

// windowToday is today's calling window in the campaign's default country (first start to last end).
func windowToday(rules compliance.Rules, country string, now time.Time) *window {
	ctry, ok := phone.ByISO(country)
	if !ok || len(ctry.Zones) == 0 {
		return nil
	}
	loc, err := time.LoadLocation(ctry.Zones[0])
	if err != nil {
		return nil
	}
	lt := now.In(loc)
	ws := rules.CallingHours[compliance.Days[lt.Weekday()]]
	if len(ws) == 0 {
		return nil
	}
	start, end := ws[0].Start, ws[0].End
	for _, x := range ws[1:] {
		if x.Start < start {
			start = x.Start
		}
		if x.End > end {
			end = x.End
		}
	}
	return &window{Start: start, End: end, Zone: loc.String()}
}

// bestTimeReport: GET .../campaigns/{id}/best_time?days=30 (P4-11).
func (s *Server) bestTimeReport(w http.ResponseWriter, r *http.Request) {
	ctx, tid, id := r.Context(), r.PathValue("tenant_id"), r.PathValue("id")
	c, err := s.Store.GetCampaign(ctx, tid, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	days := 30
	if v, err := strconv.Atoi(r.URL.Query().Get("days")); err == nil && v >= 1 && v <= 365 {
		days = v
	}
	groups, err := s.Store.BestTimeReport(ctx, tid, id, s.now().Add(-time.Duration(days)*24*time.Hour))
	if err != nil {
		s.fail(w, err)
		return
	}
	out := map[string]any{"campaign_id": id, "enabled": c.BestTime.Enabled, "holdout_pct": c.BestTime.HoldoutPct,
		"days": days, "groups": orEmpty(groups), "lift_pts": nil,
		"method": "Hours ranked by smoothed answer rate (answers+1)/(dials+2) of the number's own history, UTC; " +
			"numbers without an answer keep the default order; holdout records by id keep the default order (ADR 0012 section 11)."}
	var a, b *store.BestTimeGroup
	for i := range groups {
		switch groups[i].Group {
		case campaign.GroupBestTime:
			a = &groups[i]
		case "control_with_history":
			b = &groups[i]
		}
	}
	if a != nil && b != nil && a.Dials > 0 && b.Dials > 0 {
		out["lift_pts"] = float64(int((a.RatePct-b.RatePct)*10)) / 10
	}
	writeJSON(w, 200, out)
}
