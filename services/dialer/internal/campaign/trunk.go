package campaign

import (
	"context"
	"errors"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// Lines for normal calls. Campaign calls leave through the tenant's default outbound trunk, the same one
// people's calls use. The carrier allows a number of calls at once on it (sip_trunks.max_channels, and
// max_outbound for outgoing ones), so a campaign may only use what other calls leave over, minus a reserve
// that stays free for the next normal call.
//
// pbx-control reports the calls on every trunk each 10 s (zc.<tid>.pbx.trunk.usage; campaign calls are in
// "out"). Between two reports the engine adds the calls it placed and takes off the ones that ended.
// Without a report, or with an old one, the engine cannot tell which lines are free and dials nothing;
// calls in progress are not touched.

const (
	// TrunkUsageMaxAge is how old a usage report may be (three missed reports).
	TrunkUsageMaxAge = 35 * time.Second
	// DefaultTrunkReservePct is the share of the trunk's lines campaigns leave free (at least one line).
	DefaultTrunkReservePct = 20

	trunkReadEvery = 10 * time.Second // how often the trunk's limits are read again
	// Calls placed this shortly before a report may be missing from it: they are counted on top.
	trunkReportLag = 2 * time.Second
	// capacityHold is how long dialling waits after pbx-control answers "capacity" or does not answer.
	capacityHold = 10 * time.Second
)

// Pacing notes when the phone system or the trunk limits a campaign.
const (
	NoteTrunkFull    = "the remaining phone lines are kept for normal calls"
	NoteTrunkUnknown = "waiting for the phone system to report how many lines are in use"
	NoteNoCapacity   = "the phone system has no free lines, trying again in a few seconds"
)

// ErrLinesBusy refuses a preview call that would use a line kept for normal calls.
var ErrLinesBusy = errors.New("all lines for campaign calls are in use")

// Trunk is the trunk a tenant's campaign calls leave through (0 = no limit).
type Trunk struct {
	ID          string
	MaxChannels int // calls in both directions
	MaxOutbound int // outgoing calls
}

// TrunkUse is one trunk in a usage report: every call on it, campaign calls included.
type TrunkUse struct {
	TrunkID string `json:"trunk_id"`
	In      int    `json:"in"`
	Out     int    `json:"out"`
}

// TrunkStats is the trunk's part of a campaign's live picture (only for a trunk with a limit).
type TrunkStats struct {
	TrunkID string `json:"trunk_id"`
	Known   bool   `json:"known"` // false: no fresh usage report, nothing is dialled
	Limit   int    `json:"limit"`
	Used    int    `json:"used"`
	Reserve int    `json:"reserve"` // lines campaigns leave free
	Room    int    `json:"room"`    // lines campaigns may still use
}

type trunkView struct {
	TrunkUse
	at  time.Time
	own int // campaign calls that are in the report
}

// OnTrunkUsage records pbx-control's usage report, made at the given time.
func (e *Engine) OnTrunkUsage(rows []TrunkUse, at time.Time) {
	now := e.now()
	if at.IsZero() || at.After(now) {
		at = now
	}
	e.lock()
	defer e.unlock(context.Background())
	own := e.ownTrunkCalls(at.Add(-trunkReportLag))
	for _, r := range rows {
		if prev, ok := e.trunkUse[r.TrunkID]; ok && at.Before(prev.at) {
			continue
		}
		e.trunkUse[r.TrunkID] = trunkView{TrunkUse: r, at: at, own: own}
	}
}

// ownTrunkCalls counts open campaign calls placed at or before t (lock held). Lab numbers use the lab trunk.
func (e *Engine) ownTrunkCalls(t time.Time) int {
	n := 0
	for _, a := range e.attempts {
		if a.DialedAt != nil && !a.DialedAt.After(t) && !phone.IsLab(a.Phone) {
			n++
		}
	}
	return n
}

// refreshTrunk reads the default outbound trunk's limits every 10 s while a campaign runs.
func (e *Engine) refreshTrunk(ctx context.Context, now time.Time) {
	e.lock()
	running := false
	for _, r := range e.runs {
		running = running || r.c.Status == StatusRunning
	}
	due := running && now.Sub(e.trunkAt) >= trunkReadEvery
	e.unlock(ctx)
	if !due {
		return
	}
	t, err := e.Store.OutboundTrunk(ctx, e.TID)
	e.lock()
	defer e.unlock(ctx)
	e.trunkAt = now
	if err != nil {
		e.log().Error("read the outbound trunk's limits", "err", err) // keep the last known limits
		return
	}
	e.trunk, e.trunkRead = t, true
}

func (e *Engine) trunkReserve(limit int) int {
	pct := e.TrunkReservePct
	if pct < 0 {
		return 0
	}
	if pct == 0 {
		pct = DefaultTrunkReservePct
	}
	return min(limit, max(1, (limit*pct+99)/100))
}

// trunkState returns the trunk's picture (nil: no limit applies) and the lines campaigns may still use,
// which is negative when more than their share is in use (lock held).
func (e *Engine) trunkState(now time.Time) (*TrunkStats, int) {
	if !e.trunkRead {
		return &TrunkStats{}, 0
	}
	t := e.trunk
	if t == nil || (t.MaxChannels <= 0 && t.MaxOutbound <= 0) {
		return nil, 0
	}
	st := &TrunkStats{TrunkID: t.ID}
	u, ok := e.trunkUse[t.ID]
	st.Known = ok && now.Sub(u.at) <= TrunkUsageMaxAge
	out := max(0, u.Out-u.own) + e.ownTrunkCalls(now)
	room, first := 0, true
	for _, x := range []struct{ limit, used int }{{t.MaxChannels, u.In + out}, {t.MaxOutbound, out}} {
		if x.limit <= 0 {
			continue
		}
		keep := e.trunkReserve(x.limit)
		if free := x.limit - keep - x.used; first || free < room {
			room, first = free, false
			st.Limit, st.Used, st.Reserve = x.limit, x.used, keep
		}
	}
	if !st.Known {
		st.Used = 0
		return st, 0
	}
	st.Room = max(0, room)
	return st, room
}

// labCampaign reports whether a campaign calls lab numbers (test stacks only).
func labCampaign(c Campaign) bool { return phone.LabEnabled() && c.DefaultCountry == phone.LabISO }

// fitTrunk cuts the planned dials to the lines campaigns may use, one line per campaign in turn so that no
// campaign takes them all (lock held).
func (e *Engine) fitTrunk(planned []*run, now time.Time) {
	if now.Before(e.holdUntil) {
		for _, r := range planned {
			if r.lastPlan.Dials > 0 {
				r.lastPlan.Dials, r.lastPlan.Why = 0, NoteNoCapacity
			}
		}
		return
	}
	var on []*run
	total := 0
	for _, r := range planned {
		if !labCampaign(r.c) {
			on = append(on, r)
			total += r.lastPlan.Dials
		}
	}
	if len(on) == 0 {
		return
	}
	st, room := e.trunkState(now)
	if st == nil || (st.Known && total <= room) {
		return
	}
	want := make([]int, len(on))
	for i, r := range on {
		want[i] = r.lastPlan.Dials
		r.lastPlan.Dials = 0
	}
	e.trunkTurn++
	for i := e.trunkTurn; room > 0; i++ { // room < total, so this ends before every wish is met
		k := i % len(on)
		if want[k] > 0 {
			want[k]--
			on[k].lastPlan.Dials++
			room--
		}
	}
	why := NoteTrunkFull
	if !st.Known {
		why = NoteTrunkUnknown
	}
	for i, r := range on {
		if want[i] > 0 {
			r.lastPlan.Why = why
		}
	}
}

// previewLineFree reports whether a reserved preview call (already counted) fits. Without a fresh report the
// call goes ahead: a person placed it, and the phone system still enforces the trunk's own limit (lock held).
func (e *Engine) previewLineFree(number string, now time.Time) bool {
	if phone.IsLab(number) {
		return true
	}
	st, room := e.trunkState(now)
	return st == nil || !st.Known || room >= 0
}
