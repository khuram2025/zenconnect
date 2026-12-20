package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// The campaigns page (build plan P4-13): counts for the tiles, the table, the funnel and calls per hour.

// CampaignFigures are one campaign's numbers.
type CampaignFigures struct {
	CampaignID   string `json:"campaign_id"`
	Records      int    `json:"records"`        // numbers on the campaign's lists
	Called       int    `json:"called"`         // numbers dialled at least once (or finished without a dial)
	RetriesLeft  int    `json:"retries_left"`   // numbers waiting for another attempt
	Dials        int    `json:"dials"`          // all dials so far
	Live         int    `json:"live"`           // answered by a person (or an unknown AMD result)
	DNCBlocked   int    `json:"dnc_blocked"`    // numbers removed because they are on a do-not-call list
	Today        Funnel `json:"today"`          // the funnel for today
	Hourly       []Hour `json:"hourly"`         // today, local hours 0-23
	SourceLists  int    `json:"lists"`          // lists imported
	LastListName string `json:"last_list_name"` // the newest list's name
	LastSource   string `json:"last_source"`    // api | csv | integration
}

// Funnel is a campaign's stages over a period.
type Funnel struct {
	NumbersCalled int `json:"numbers_called"` // distinct numbers dialled
	Dials         int `json:"dials"`
	Live          int `json:"live"`        // answered by a person
	RightPerson   int `json:"right_party"` // reached, and not a wrong number
	Converted     int `json:"converted"`   // a success disposition (by a person or the AI agent)
	AIConnected   int `json:"ai_connected"`
	AIContained   int `json:"ai_contained"` // handled end to end by the AI agent
	Abandoned     int `json:"abandoned"`
}

// Hour is one local hour of today.
type Hour struct {
	Hour      int `json:"hour"`
	Dials     int `json:"dials"`
	Connected int `json:"connected"`
}

// OverviewFigures returns every non-archived campaign's figures. successCodes maps a campaign id to its
// success disposition codes; dayStart is the start of today in the viewer's time zone.
func (s *Store) OverviewFigures(ctx context.Context, tid string, dayStart time.Time, loc *time.Location,
	successCodes map[string][]string) (map[string]*CampaignFigures, error) {
	out := map[string]*CampaignFigures{}
	get := func(id string) *CampaignFigures {
		f := out[id]
		if f == nil {
			f = &CampaignFigures{CampaignID: id, Hourly: make([]Hour, 24)}
			for i := range f.Hourly {
				f.Hourly[i].Hour = i
			}
			out[id] = f
		}
		return f
	}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT c.id::text,
		    count(r.id), count(r.id) FILTER (WHERE r.attempts > 0 OR r.status IN ('done', 'blocked', 'cancelled')),
		    count(r.id) FILTER (WHERE r.status = 'pending' AND r.attempts > 0),
		    count(r.id) FILTER (WHERE r.status = 'blocked' AND r.block_reason = 'dnc')
		  FROM dialer_campaigns c LEFT JOIN dialer_records r ON r.campaign_id = c.id
		  WHERE c.status <> 'archived' GROUP BY c.id`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var n, called, retries, dnc int
			if err := rows.Scan(&id, &n, &called, &retries, &dnc); err != nil {
				rows.Close()
				return err
			}
			f := get(id)
			f.Records, f.Called, f.RetriesLeft, f.DNCBlocked = n, called, retries, dnc
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT DISTINCT ON (l.campaign_id) l.campaign_id::text, l.name, l.source,
		    count(*) OVER (PARTITION BY l.campaign_id)
		  FROM dialer_lists l JOIN dialer_campaigns c ON c.id = l.campaign_id AND c.status <> 'archived'
		  ORDER BY l.campaign_id, l.created_at DESC`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, name, src string
			var n int
			if err := rows.Scan(&id, &name, &src, &n); err != nil {
				rows.Close()
				return err
			}
			f := get(id)
			f.LastListName, f.LastSource, f.SourceLists = name, src, n
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		const live = `(a.answered_at IS NOT NULL AND coalesce(a.amd_result, '') <> 'machine' AND coalesce(a.outcome, '') <> 'machine')`
		rows, err = tx.Query(ctx, `SELECT a.campaign_id::text, count(*), count(*) FILTER (WHERE `+live+`)
		  FROM dialer_attempts a JOIN dialer_campaigns c ON c.id = a.campaign_id AND c.status <> 'archived'
		  WHERE a.dialed_at IS NOT NULL GROUP BY 1`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var d, l int
			if err := rows.Scan(&id, &d, &l); err != nil {
				rows.Close()
				return err
			}
			f := get(id)
			f.Dials, f.Live = d, l
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		// today: funnel per campaign (dispositions counted in Go against each campaign's success codes)
		rows, err = tx.Query(ctx, `SELECT a.campaign_id::text, count(DISTINCT a.record_id), count(*),
		    count(*) FILTER (WHERE `+live+`),
		    count(*) FILTER (WHERE a.connected_at IS NOT NULL AND coalesce(a.disposition, '') <> 'wrong_number'
		                       AND coalesce(a.ai_flow_outcome, '') NOT IN ('wrong_person', 'wrong_number')),
		    count(*) FILTER (WHERE a.ai_started_at IS NOT NULL),
		    count(*) FILTER (WHERE a.ai_outcome = 'contained'),
		    count(*) FILTER (WHERE a.abandoned),
		    coalesce(array_agg(a.disposition) FILTER (WHERE a.disposition IS NOT NULL), '{}')
		  FROM dialer_attempts a JOIN dialer_campaigns c ON c.id = a.campaign_id AND c.status <> 'archived'
		  WHERE a.dialed_at >= $1 GROUP BY 1`, dayStart)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var fu Funnel
			var disp []string
			if err := rows.Scan(&id, &fu.NumbersCalled, &fu.Dials, &fu.Live, &fu.RightPerson, &fu.AIConnected, &fu.AIContained,
				&fu.Abandoned, &disp); err != nil {
				rows.Close()
				return err
			}
			ok := map[string]bool{}
			for _, c := range successCodes[id] {
				ok[c] = true
			}
			for _, d := range disp {
				if ok[d] {
					fu.Converted++
				}
			}
			get(id).Today = fu
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT a.campaign_id::text, extract(hour FROM a.dialed_at AT TIME ZONE $2)::int, count(*),
		    count(*) FILTER (WHERE a.connected_at IS NOT NULL OR `+live+`)
		  FROM dialer_attempts a JOIN dialer_campaigns c ON c.id = a.campaign_id AND c.status <> 'archived'
		  WHERE a.dialed_at >= $1 GROUP BY 1, 2`, dayStart, loc.String())
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var h, d, conn int
			if err := rows.Scan(&id, &h, &d, &conn); err != nil {
				return err
			}
			if h >= 0 && h < 24 {
				f := get(id)
				f.Hourly[h].Dials, f.Hourly[h].Connected = d, conn
			}
		}
		return rows.Err()
	})
	return out, err
}

// BestTimeGroup is one best-time group's connect rate.
type BestTimeGroup struct {
	Group   string  `json:"group"`
	Dials   int     `json:"dials"`
	Live    int     `json:"live"`
	RatePct float64 `json:"rate_pct"`
}

// BestTimeReport compares connect rates of dials with and without best time since a time (P4-11).
// campaignID "" = every campaign. "control_with_history" holds the control group's numbers that had an
// answer history (a best hour existed but was not used): the fair comparison with "best_time".
func (s *Store) BestTimeReport(ctx context.Context, tid, campaignID string, since time.Time) ([]BestTimeGroup, error) {
	var out []BestTimeGroup
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT g, count(*), count(*) FILTER (WHERE answered_at IS NOT NULL
		      AND coalesce(amd_result, '') <> 'machine' AND coalesce(outcome, '') <> 'machine')
		  FROM dialer_attempts a
		  CROSS JOIN LATERAL (VALUES (coalesce(a.best_time_group, 'off')),
		                             (CASE WHEN a.best_time_group = 'control' AND a.best_hour IS NOT NULL
		                                   THEN 'control_with_history' END)) v(g)
		  WHERE a.dialed_at >= $1 AND ($2 = '' OR a.campaign_id::text = $2) AND a.mode <> 'preview'
		    AND coalesce(a.outcome, '') NOT IN ('skipped', 'no_route') AND v.g IS NOT NULL
		  GROUP BY g ORDER BY g`, since, campaignID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var g BestTimeGroup
			if err := rows.Scan(&g.Group, &g.Dials, &g.Live); err != nil {
				return err
			}
			if g.Dials > 0 {
				g.RatePct = float64(int(float64(g.Live)*1000/float64(g.Dials))) / 10
			}
			out = append(out, g)
		}
		return rows.Err()
	})
	return out, err
}
