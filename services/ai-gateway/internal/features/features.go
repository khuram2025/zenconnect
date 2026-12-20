// Package features holds the AI off switches (ADR 0024): one switch per AI
// feature, set for the whole appliance (environment), the site (site admin) or
// one company (company admin). A feature that is off is refused before any
// model is called, with the same fallback the caller already uses when the AI
// is unavailable, so the work goes to people.
package features

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"
)

// Feature is one AI feature a switch turns off.
type Feature struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	WhenOff string `json:"when_off"`
}

// All is every switchable feature, in the order the console shows them.
var All = []Feature{
	{"voice_agent", "AI voice agents on calls", "Calls for an AI agent go straight to the agent's handover queue."},
	{"chat_bot", "Chat and WhatsApp bot", "New chats go to the human queue."},
	{"copilot", "Agent assist (live copilot)", "Agents get no live suggestions; calls are not affected."},
	{"call_summary", "Call summaries", "Agents write wrap-up notes by hand."},
	{"call_insights", "Call insights", "No AI topics or sentiment for new calls."},
	{"qa_score", "Quality scoring (auto-QA)", "Supervisors score calls by hand."},
	{"analytics", "Ask your reports", "Standard reports and dashboards keep working."},
	{"ivr_author", "IVR and receptionist builder", "Call flows are edited step by step."},
}

// AllOff is the value that turns every feature off.
const AllOff = "all"

var routeFeature = map[string]string{
	"voice-fast": "voice_agent", "chat-fast": "chat_bot", "copilot": "copilot", "translate": "copilot", "call-summary": "call_summary",
	"call-insights": "call_insights", "qa-score": "qa_score", "analytics": "analytics", "ivr-author": "ivr_author",
}

var subjectFeature = map[string]string{
	"service:voice-agent": "voice_agent", "service:channels": "chat_bot", "service:reporting": "analytics",
}

// Known reports whether id names a feature (or "all").
func Known(id string) bool {
	if id == AllOff {
		return true
	}
	for _, f := range All {
		if f.ID == id {
			return true
		}
	}
	return false
}

// For says which feature a model call belongs to: the calling service decides
// for services that run one feature (every route the voice agent uses is the
// voice agent), else the route. "" means the call is not switchable (only the
// "all" switch stops it).
func For(subject, route string) string {
	if f, ok := subjectFeature[subject]; ok {
		return f
	}
	return routeFeature[route]
}

// Parse reads a comma-separated list (AI_GATEWAY_FEATURES_OFF), keeping known ids.
func Parse(s string) (ids []string, unknown []string) {
	for _, p := range strings.Split(s, ",") {
		p = strings.TrimSpace(strings.ToLower(p))
		if p == "" {
			continue
		}
		if Known(p) {
			ids = append(ids, p)
		} else {
			unknown = append(unknown, p)
		}
	}
	return Clean(ids), unknown
}

// Clean sorts and de-duplicates ids, dropping unknown ones.
func Clean(ids []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, id := range ids {
		if Known(id) && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	sort.Strings(out)
	return out
}

// Source reads the saved switches. Both lists may hold "all".
type Source interface {
	FeaturesOff(ctx context.Context, tid string) (site, company []string, err error)
}

// Who turned a feature off, strongest first.
const (
	ByAppliance = "appliance" // AI_GATEWAY_FEATURES_OFF
	BySite      = "site"      // site admin
	ByCompany   = "company"   // company admin
	ByBudget    = "budget"    // the company daily AI budget is used up (P2-19); not a switch
)

// State is one feature's switch as the console and services see it.
type State struct {
	Feature
	Enabled bool   `json:"enabled"`
	OffBy   string `json:"off_by,omitempty"`
}

// Switches answers "is this feature on for this company".
type Switches struct {
	Appliance []string // from the environment; works with no database
	Source    Source   // nil: only the appliance switches apply
	TTL       time.Duration
	Now       func() time.Time

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	at            time.Time
	site, company []string
}

func (s *Switches) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// lists returns the site and company lists, cached for TTL (5 s by default).
// When the database cannot be read the saved switches are unknown and only
// the appliance switches apply; err says so.
func (s *Switches) lists(ctx context.Context, tid string) (site, company []string, err error) {
	if s == nil || s.Source == nil {
		return nil, nil, nil
	}
	ttl := s.TTL
	if ttl == 0 {
		ttl = 5 * time.Second
	}
	s.mu.Lock()
	if c, ok := s.cache[tid]; ok && s.now().Sub(c.at) < ttl {
		s.mu.Unlock()
		return c.site, c.company, nil
	}
	s.mu.Unlock()
	site, company, err = s.Source.FeaturesOff(ctx, tid)
	if err != nil {
		return nil, nil, err
	}
	s.mu.Lock()
	if s.cache == nil {
		s.cache = map[string]cached{}
	}
	s.cache[tid] = cached{at: s.now(), site: site, company: company}
	s.mu.Unlock()
	return site, company, nil
}

// Forget drops cached switches (all tenants when tid is "").
func (s *Switches) Forget(tid string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if tid == "" {
		s.cache = nil
		return
	}
	delete(s.cache, tid)
}

func has(list []string, id string) bool {
	for _, v := range list {
		if v == id || v == AllOff {
			return true
		}
	}
	return false
}

func (s *Switches) offBy(site, company []string, id string) string {
	var appliance []string
	if s != nil {
		appliance = s.Appliance
	}
	switch {
	case has(appliance, id):
		return ByAppliance
	case has(site, id):
		return BySite
	case has(company, id):
		return ByCompany
	}
	return ""
}

// Check returns who turned the feature off for this company, or "" when it is
// on. feature "" (a call no switch names) is stopped only by "all".
func (s *Switches) Check(ctx context.Context, tid, feature string) (offBy string, err error) {
	site, company, err := s.lists(ctx, tid)
	if feature == "" {
		feature = "\x00" // matches only "all"
	}
	return s.offBy(site, company, feature), err
}

// States returns every feature's switch for a company.
func (s *Switches) States(ctx context.Context, tid string) ([]State, error) {
	site, company, err := s.lists(ctx, tid)
	out := make([]State, 0, len(All))
	for _, f := range All {
		by := s.offBy(site, company, f.ID)
		out = append(out, State{Feature: f, Enabled: by == "", OffBy: by})
	}
	return out, err
}

// SiteStates returns every feature's switch for the whole site (no company).
func (s *Switches) SiteStates(site []string) []State {
	out := make([]State, 0, len(All))
	for _, f := range All {
		by := s.offBy(site, nil, f.ID)
		out = append(out, State{Feature: f, Enabled: by == "", OffBy: by})
	}
	return out
}
