// Package compliance holds the per-country dialling rules ("country packs"),
// merges them with a campaign's own, stricter limits, and decides whether one
// number may be dialled now and, if not, when it next may be.
//
// The built-in packs are drafts written from public sources and are NOT legal
// advice. A tenant administrator copies a pack, adjusts it, and marks it
// reviewed; the dialer records which pack and status applied to every dial.
package compliance

import (
	"embed"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// Window is a local-time range "HH:MM"-"HH:MM" (end exclusive, end > start).
type Window struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

// Days are the keys of CallingHours.
var Days = []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"} // index = time.Weekday

// Modes a campaign can use. "ai_voice" is not a pacing mode; it marks calls
// handled by an AI agent and is used in consent rules.
const (
	ModePreview     = "preview"
	ModeProgressive = "progressive"
	ModePredictive  = "predictive"
	ModePower       = "power"
	ModeAIVoice     = "ai_voice"
	// ModeAIAgent is a pacing mode: every live answer goes to a named AI
	// agent instead of an ACD queue (build plan P4-08). It dials like
	// progressive (one line per free AI session) and always counts as ai_voice.
	ModeAIAgent = "ai_agent"
)

// Pack is one country's rules. Zero numeric limits mean "no limit".
type Pack struct {
	ID                    string              `json:"id"`
	Country               string              `json:"country"` // ISO 3166 alpha-2, or "*" for the default pack
	Name                  string              `json:"name"`
	Status                string              `json:"status"` // draft | reviewed
	ReviewedBy            string              `json:"reviewed_by,omitempty"`
	ReviewedAt            *time.Time          `json:"reviewed_at,omitempty"`
	Notes                 string              `json:"notes,omitempty"`
	Sources               []string            `json:"sources"`
	CallingHours          map[string][]Window `json:"calling_hours"`
	Holidays              []string            `json:"holidays"` // YYYY-MM-DD, callee local date
	MaxAbandonRatePct     float64             `json:"max_abandon_rate_pct"`
	AbandonWindow         string              `json:"abandon_window"` // "24h" | "30d"
	AbandonConnectSeconds int                 `json:"abandon_connect_seconds"`
	// AbandonClockStart is when the connect clock starts: "answer" (default,
	// strictest) or "greeting_end", which with AMD on starts it when AMD hears
	// the end of the greeting (US 47 CFR 64.1200(a)(7)(i): "within two seconds
	// of the called person's completed greeting"). Without AMD it is "answer".
	AbandonClockStart         string   `json:"abandon_clock_start,omitempty"`
	AbandonMessageRequired    bool     `json:"abandon_message_required"`
	MinRingSeconds            int      `json:"min_ring_seconds"`
	MaxRingSeconds            int      `json:"max_ring_seconds"`
	MaxAttemptsPerDay         int      `json:"max_attempts_per_day"`
	MaxAttemptsPerWeek        int      `json:"max_attempts_per_week"`
	MinMinutesBetweenAttempts int      `json:"min_minutes_between_attempts"`
	AbandonRedialHours        int      `json:"abandon_redial_hours"` // after an abandon: only preview (agent guaranteed) within this time
	AMDRedialHours            int      `json:"amd_redial_hours"`     // after a machine detected by AMD: same
	PredictiveAllowed         bool     `json:"predictive_allowed"`
	AMDAllowed                bool     `json:"amd_allowed"`
	CallerIDRequired          bool     `json:"caller_id_required"`
	ConsentRequiredFor        []string `json:"consent_required_for"`
	AIDisclosureRequired      bool     `json:"ai_disclosure_required"`
	DNCRegistryRequired       bool     `json:"dnc_registry_required"`
}

//go:embed packs/*.json
var packFS embed.FS

var builtin = map[string]Pack{}

func init() {
	ents, err := packFS.ReadDir("packs")
	if err != nil {
		panic(err)
	}
	for _, e := range ents {
		b, err := packFS.ReadFile("packs/" + e.Name())
		if err != nil {
			panic(err)
		}
		var p Pack
		if err := json.Unmarshal(b, &p); err != nil {
			panic(fmt.Sprintf("pack %s: %v", e.Name(), err))
		}
		if err := p.Validate(); err != nil {
			panic(fmt.Sprintf("pack %s: %v", e.Name(), err))
		}
		p.ID = "builtin:" + p.Country
		builtin[p.Country] = p
	}
}

// Builtin returns the built-in pack for a country ("*" = default).
func Builtin(country string) (Pack, bool) {
	p, ok := builtin[strings.ToUpper(country)]
	return clonePack(p), ok
}

// Builtins lists the built-in packs.
func Builtins() []Pack {
	out := make([]Pack, 0, len(builtin))
	for _, p := range builtin {
		out = append(out, clonePack(p))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Country < out[j].Country })
	return out
}

func clonePack(p Pack) Pack {
	b, _ := json.Marshal(p)
	var c Pack
	_ = json.Unmarshal(b, &c)
	c.ID = p.ID
	return c
}

func parseHM(s string) (int, error) {
	var h, m int
	if len(s) != 5 || s[2] != ':' {
		return 0, fmt.Errorf("time %q: want HH:MM", s)
	}
	if _, err := fmt.Sscanf(s, "%02d:%02d", &h, &m); err != nil || h > 24 || m > 59 || (h == 24 && m != 0) {
		return 0, fmt.Errorf("time %q: want HH:MM", s)
	}
	return h*60 + m, nil
}

func validateHours(h map[string][]Window) error {
	for d, ws := range h {
		if !contains(Days, d) {
			return fmt.Errorf("calling_hours: unknown day %q", d)
		}
		for _, w := range ws {
			s, err := parseHM(w.Start)
			if err != nil {
				return fmt.Errorf("calling_hours.%s: %v", d, err)
			}
			e, err := parseHM(w.End)
			if err != nil {
				return fmt.Errorf("calling_hours.%s: %v", d, err)
			}
			if e <= s {
				return fmt.Errorf("calling_hours.%s: end must be after start", d)
			}
		}
	}
	return nil
}

// Validate checks a pack's fields.
func (p *Pack) Validate() error {
	if p.Country != "*" {
		if _, ok := phone.ByISO(p.Country); !ok {
			return fmt.Errorf("country %q is not supported", p.Country)
		}
	}
	if p.Status != "draft" && p.Status != "reviewed" {
		return fmt.Errorf("status must be draft or reviewed")
	}
	if strings.TrimSpace(p.Name) == "" || len(p.Name) > 120 {
		return fmt.Errorf("name is required (at most 120 characters)")
	}
	if err := validateHours(p.CallingHours); err != nil {
		return err
	}
	for _, d := range p.Holidays {
		if _, err := time.Parse("2006-01-02", d); err != nil {
			return fmt.Errorf("holiday %q: want YYYY-MM-DD", d)
		}
	}
	if p.MaxAbandonRatePct <= 0 || p.MaxAbandonRatePct > 100 {
		return fmt.Errorf("max_abandon_rate_pct must be above 0 and at most 100")
	}
	if p.AbandonWindow != "24h" && p.AbandonWindow != "30d" {
		return fmt.Errorf("abandon_window must be 24h or 30d")
	}
	if p.AbandonClockStart != "" && p.AbandonClockStart != ClockAnswer && p.AbandonClockStart != ClockGreetingEnd {
		return fmt.Errorf("abandon_clock_start must be %q or %q", ClockAnswer, ClockGreetingEnd)
	}
	if p.AbandonConnectSeconds < 1 || p.AbandonConnectSeconds > 30 {
		return fmt.Errorf("abandon_connect_seconds must be 1-30")
	}
	if p.MinRingSeconds < 0 || p.MaxRingSeconds < 0 || (p.MaxRingSeconds > 0 && p.MaxRingSeconds < p.MinRingSeconds) {
		return fmt.Errorf("ring seconds: max must be 0 or at least min")
	}
	for _, n := range []int{p.MaxAttemptsPerDay, p.MaxAttemptsPerWeek, p.MinMinutesBetweenAttempts, p.AbandonRedialHours, p.AMDRedialHours} {
		if n < 0 || n > 10000 {
			return fmt.Errorf("limits must be 0-10000")
		}
	}
	for _, m := range p.ConsentRequiredFor {
		if !contains([]string{ModePreview, ModeProgressive, ModePredictive, ModePower, ModeAIVoice, ModeAIAgent}, m) {
			return fmt.Errorf("consent_required_for: unknown mode %q", m)
		}
	}
	return nil
}

// Restrictions are a campaign's own limits. They can only make the pack
// stricter: hours are intersected, numbers take the smaller non-zero value.
type Restrictions struct {
	CallingHours       map[string][]Window `json:"calling_hours,omitempty"`
	MaxAbandonRatePct  float64             `json:"max_abandon_rate_pct,omitempty"`
	MaxAttemptsPerDay  int                 `json:"max_attempts_per_day,omitempty"`
	MaxAttemptsPerWeek int                 `json:"max_attempts_per_week,omitempty"`
	MinMinutesBetween  int                 `json:"min_minutes_between_attempts,omitempty"`
}

// Validate checks campaign restrictions.
func (r *Restrictions) Validate() error {
	if err := validateHours(r.CallingHours); err != nil {
		return err
	}
	if r.MaxAbandonRatePct < 0 || r.MaxAbandonRatePct > 100 {
		return fmt.Errorf("max_abandon_rate_pct must be 0-100")
	}
	if r.MaxAttemptsPerDay < 0 || r.MaxAttemptsPerWeek < 0 || r.MinMinutesBetween < 0 {
		return fmt.Errorf("limits must not be negative")
	}
	return nil
}

// Rules are the effective rules for one dial: a pack merged with a campaign.
type Rules struct {
	Pack
	PackID     string `json:"pack_id"`
	PackStatus string `json:"pack_status"`
}

func minPos(a, b int) int {
	switch {
	case a <= 0:
		return b
	case b <= 0:
		return a
	case a < b:
		return a
	}
	return b
}

// Merge applies campaign restrictions to a pack.
func Merge(p Pack, r Restrictions) Rules {
	out := Rules{Pack: clonePack(p), PackID: p.ID, PackStatus: p.Status}
	if len(r.CallingHours) > 0 {
		out.CallingHours = intersectHours(p.CallingHours, r.CallingHours)
	}
	if r.MaxAbandonRatePct > 0 && r.MaxAbandonRatePct < out.MaxAbandonRatePct {
		out.MaxAbandonRatePct = r.MaxAbandonRatePct
	}
	out.MaxAttemptsPerDay = minPos(out.MaxAttemptsPerDay, r.MaxAttemptsPerDay)
	out.MaxAttemptsPerWeek = minPos(out.MaxAttemptsPerWeek, r.MaxAttemptsPerWeek)
	out.MinMinutesBetweenAttempts = max(out.MinMinutesBetweenAttempts, r.MinMinutesBetween)
	return out
}

func intersectHours(a, b map[string][]Window) map[string][]Window {
	out := map[string][]Window{}
	for _, d := range Days {
		for _, x := range a[d] {
			xs, _ := parseHM(x.Start)
			xe, _ := parseHM(x.End)
			for _, y := range b[d] {
				ys, _ := parseHM(y.Start)
				ye, _ := parseHM(y.End)
				s, e := max(xs, ys), min(xe, ye)
				if e > s {
					out[d] = append(out[d], Window{fmtHM(s), fmtHM(e)})
				}
			}
		}
	}
	return out
}

func fmtHM(m int) string { return fmt.Sprintf("%02d:%02d", m/60, m%60) }

// Callee is the number being dialled and what the record says about it.
type Callee struct {
	E164     string
	Timezone string          // IANA zone from the record; empty = derive from the number
	Consent  map[string]bool // mode -> recorded consent
}

// History is the number's recent dialling across all of the tenant's campaigns.
type History struct {
	Attempts    []time.Time // dial times in the last 8 days
	LastAbandon time.Time   // last attempt the dialer abandoned (zero = none)
	LastMachine time.Time   // last attempt AMD classed as a machine and dropped
}

// When the abandon connect clock starts (Pack.AbandonClockStart).
const (
	ClockAnswer      = "answer"
	ClockGreetingEnd = "greeting_end"
)

// Reasons a dial is refused.
const (
	ReasonDNC             = "dnc"
	ReasonNoConsent       = "no_consent"
	ReasonOutsideHours    = "outside_hours"
	ReasonHoliday         = "holiday"
	ReasonDailyCap        = "daily_cap"
	ReasonWeeklyCap       = "weekly_cap"
	ReasonTooSoon         = "too_soon"
	ReasonAbandonCooldown = "abandon_cooldown" // only preview may call within the window
	ReasonModeNotAllowed  = "mode_not_allowed"
	ReasonUnknownCountry  = "unknown_country"
	ReasonBadTimezone     = "bad_timezone"
	ReasonNoCallerID      = "no_caller_id"
)

// Decision is the result of Check.
type Decision struct {
	OK      bool      `json:"ok"`
	Reason  string    `json:"reason,omitempty"`
	RetryAt time.Time `json:"retry_at,omitempty"` // zero: never (record is done)
}

// Zones returns the time zones a callee may be in.
func Zones(c Callee) ([]*time.Location, error) {
	names := []string{c.Timezone}
	if c.Timezone == "" {
		ctry, ok := phone.Lookup(c.E164)
		if !ok {
			return nil, fmt.Errorf("unknown country")
		}
		names = ctry.Zones
	}
	out := make([]*time.Location, 0, len(names))
	for _, n := range names {
		l, err := time.LoadLocation(n)
		if err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, nil
}

// Check decides whether the callee may be dialled at now in mode. dnc is true
// when the number is on any do-not-call list that applies to the campaign.
// callerID is the number the campaign presents.
func Check(r Rules, c Callee, h History, mode string, aiVoice bool, dnc bool, callerID string, now time.Time) Decision {
	if dnc {
		return Decision{Reason: ReasonDNC}
	}
	if r.CallerIDRequired && strings.TrimSpace(callerID) == "" {
		return Decision{Reason: ReasonNoCallerID, RetryAt: now.Add(time.Hour)}
	}
	if (mode == ModePredictive || mode == ModePower) && !r.PredictiveAllowed {
		return Decision{Reason: ReasonModeNotAllowed}
	}
	need := []string{mode}
	if aiVoice {
		need = append(need, ModeAIVoice)
	}
	for _, m := range need {
		if contains(r.ConsentRequiredFor, m) && !c.Consent[m] {
			return Decision{Reason: ReasonNoConsent}
		}
	}
	zones, err := Zones(c)
	if err != nil {
		if c.Timezone != "" {
			return Decision{Reason: ReasonBadTimezone}
		}
		return Decision{Reason: ReasonUnknownCountry}
	}
	// Redial limits after an abandon or AMD drop: only a preview call, where
	// the agent is on the line before the callee answers, may go sooner.
	if mode != ModePreview {
		if r.AbandonRedialHours > 0 && !h.LastAbandon.IsZero() {
			if until := h.LastAbandon.Add(time.Duration(r.AbandonRedialHours) * time.Hour); now.Before(until) {
				return Decision{Reason: ReasonAbandonCooldown, RetryAt: until}
			}
		}
		if r.AMDRedialHours > 0 && !h.LastMachine.IsZero() {
			if until := h.LastMachine.Add(time.Duration(r.AMDRedialHours) * time.Hour); now.Before(until) {
				return Decision{Reason: ReasonAbandonCooldown, RetryAt: until}
			}
		}
	}
	if r.MinMinutesBetweenAttempts > 0 {
		var last time.Time
		for _, t := range h.Attempts {
			if t.After(last) {
				last = t
			}
		}
		if until := last.Add(time.Duration(r.MinMinutesBetweenAttempts) * time.Minute); !last.IsZero() && now.Before(until) {
			return Decision{Reason: ReasonTooSoon, RetryAt: until}
		}
	}
	if r.MaxAttemptsPerWeek > 0 {
		week := now.Add(-7 * 24 * time.Hour)
		var in []time.Time
		for _, t := range h.Attempts {
			if t.After(week) {
				in = append(in, t)
			}
		}
		if len(in) >= r.MaxAttemptsPerWeek {
			sort.Slice(in, func(i, j int) bool { return in[i].Before(in[j]) })
			// The oldest attempt that must age out before another is allowed.
			return Decision{Reason: ReasonWeeklyCap, RetryAt: in[len(in)-r.MaxAttemptsPerWeek].Add(7*24*time.Hour + time.Minute)}
		}
	}
	if r.MaxAttemptsPerDay > 0 {
		// "Day" is the callee's local calendar day, in every zone they may be in.
		for _, z := range zones {
			y, m, d := now.In(z).Date()
			start := time.Date(y, m, d, 0, 0, 0, 0, z)
			n := 0
			for _, t := range h.Attempts {
				if !t.Before(start) {
					n++
				}
			}
			if n >= r.MaxAttemptsPerDay {
				next := start.AddDate(0, 0, 1)
				return Decision{Reason: ReasonDailyCap, RetryAt: r.NextAllowed(zones, next)}
			}
		}
	}
	if ok, reason := r.inHours(zones, now); !ok {
		return Decision{Reason: reason, RetryAt: r.NextAllowed(zones, now)}
	}
	return Decision{OK: true}
}

// inHours reports whether now is inside the calling hours in every zone.
func (r Rules) inHours(zones []*time.Location, now time.Time) (bool, string) {
	for _, z := range zones {
		lt := now.In(z)
		if contains(r.Holidays, lt.Format("2006-01-02")) {
			return false, ReasonHoliday
		}
		mins := lt.Hour()*60 + lt.Minute()
		ok := false
		for _, w := range r.CallingHours[Days[lt.Weekday()]] {
			s, _ := parseHM(w.Start)
			e, _ := parseHM(w.End)
			if mins >= s && mins < e {
				ok = true
				break
			}
		}
		if !ok {
			return false, ReasonOutsideHours
		}
	}
	return true, ""
}

// NextAllowed returns the first time at or after from that is inside the
// calling hours in every zone, looking up to 14 days ahead. Zero means never.
func (r Rules) NextAllowed(zones []*time.Location, from time.Time) time.Time {
	from = from.Truncate(time.Minute)
	if ok, _ := r.inHours(zones, from); ok {
		return from
	}
	// Candidates: every window start in every zone over the horizon. The
	// earliest candidate that is inside the hours in all zones wins.
	var cands []time.Time
	for _, z := range zones {
		base := from.In(z)
		for d := 0; d <= 14; d++ {
			day := time.Date(base.Year(), base.Month(), base.Day()+d, 0, 0, 0, 0, z)
			for _, w := range r.CallingHours[Days[day.Weekday()]] {
				s, _ := parseHM(w.Start)
				t := day.Add(time.Duration(s) * time.Minute)
				if t.After(from) {
					cands = append(cands, t)
				}
			}
		}
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].Before(cands[j]) })
	for _, t := range cands {
		if ok, _ := r.inHours(zones, t); ok {
			return t.UTC()
		}
	}
	return time.Time{}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// InHours reports whether t is inside the calling hours (and not a holiday) in every zone.
func (r Rules) InHours(zones []*time.Location, t time.Time) bool {
	ok, _ := r.inHours(zones, t)
	return ok
}
