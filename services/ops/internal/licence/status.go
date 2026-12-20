package licence

import (
	"fmt"
	"sort"
	"time"
)

// GracePeriod is how long an expired or exceeded licence only warns.
const GracePeriod = 30 * 24 * time.Hour

// WarnBefore is how early the console warns about the expiry date.
const WarnBefore = 30 * 24 * time.Hour

// States, from best to worst.
const (
	StateUnlicensed = "unlicensed" // no licence installed: evaluation, everything works, a warning shows
	StateValid      = "valid"
	StateWarning    = "warning"    // expires within 30 days or a limit is at 90% or more
	StateGrace      = "grace"      // expired, over a limit or on other hardware: warnings for 30 days
	StateRestricted = "restricted" // grace is over: nothing more of what is over the limit can be added
)

// Warning is one message for the console banner and the alerts.
type Warning struct {
	Code        string     `json:"code"`
	Severity    string     `json:"severity"` // info, warning, critical
	Resource    string     `json:"resource,omitempty"`
	Message     string     `json:"message"`
	GraceEndsAt *time.Time `json:"grace_ends_at,omitempty"`
}

// Status is what the appliance's licence allows now.
type Status struct {
	State       string          `json:"state"`
	Licence     *Licence        `json:"licence,omitempty"`
	KeyID       string          `json:"key_id,omitempty"`
	DaysLeft    *int            `json:"days_left,omitempty"`
	Usage       map[string]int  `json:"usage"`
	Limits      map[string]int  `json:"limits"`
	Warnings    []Warning       `json:"warnings"`
	CanAdd      map[string]bool `json:"can_add"`
	GraceEndsAt *time.Time      `json:"grace_ends_at,omitempty"`
	// Always false: a licence never ends or refuses a call, chat or AI session, and never disables
	// lines, agents or AI agents already configured.
	CallsAffected bool `json:"calls_affected"`
}

// Breach is a limit (or the expiry date, or the appliance binding) crossed since FirstSeen.
type Breach struct {
	Resource  string
	FirstSeen time.Time
	Limit     int
	Used      int
}

// Evaluate works out the status. breaches holds the first time each open breach was seen (the caller
// keeps them in ops_licence_breaches); Evaluate also returns the breaches that hold now, so the caller
// can open new ones and clear the rest.
func Evaluate(f *File, usage map[string]int, applianceID string, known map[string]time.Time, now time.Time) (Status, []Breach) {
	st := Status{Usage: map[string]int{}, Limits: map[string]int{}, CanAdd: map[string]bool{}, Warnings: []Warning{}}
	for _, r := range Resources {
		st.Usage[r] = usage[r]
		st.CanAdd[r] = true
	}
	if f == nil {
		st.State = StateUnlicensed
		st.Warnings = append(st.Warnings, Warning{Code: "unlicensed", Severity: "warning",
			Message: "No licence is installed. ZenConnect runs as an evaluation; install the licence file from your supplier."})
		return st, nil
	}
	l := f.Licence
	st.Licence, st.KeyID = &l, f.KeyID
	days := int(l.ExpiresAt.Sub(now).Hours() / 24) // whole days, towards zero
	st.DaysLeft = &days
	for k, v := range l.Limits {
		st.Limits[k] = v
	}
	var now_ []Breach
	if now.After(l.ExpiresAt) {
		now_ = append(now_, Breach{Resource: "expiry"})
	}
	if l.ApplianceID != "" && applianceID != "" && l.ApplianceID != applianceID {
		now_ = append(now_, Breach{Resource: "appliance"})
	}
	warn := false
	for _, r := range Resources {
		lim, ok := l.Limits[r]
		if !ok {
			continue
		}
		used := usage[r]
		switch {
		case used > lim:
			now_ = append(now_, Breach{Resource: r, Limit: lim, Used: used})
		case lim > 0 && used*10 >= lim*9:
			warn = true
			st.Warnings = append(st.Warnings, Warning{Code: "limit_near", Severity: "warning", Resource: r,
				Message: fmt.Sprintf("%s: %d of %d licensed are in use.", label(r), used, lim)})
		}
	}
	if now.Before(l.NotBefore) {
		warn = true
		st.Warnings = append(st.Warnings, Warning{Code: "not_yet_valid", Severity: "warning",
			Message: fmt.Sprintf("This licence starts on %s.", l.NotBefore.UTC().Format("2 January 2006"))})
	} else if !now.After(l.ExpiresAt) && l.ExpiresAt.Sub(now) <= WarnBefore {
		warn = true
		st.Warnings = append(st.Warnings, Warning{Code: "expires_soon", Severity: "warning",
			Message: fmt.Sprintf("The licence expires on %s (%s).", l.ExpiresAt.UTC().Format("2 January 2006"), inDays(days))})
	}

	worst := ""
	var graceEnd *time.Time
	for i := range now_ {
		b := &now_[i]
		first, ok := known[b.Resource]
		if !ok || first.After(now) {
			first = now
		}
		if b.Resource == "expiry" {
			first = l.ExpiresAt // the grace runs from the expiry date, even if the appliance was off then
		}
		b.FirstSeen = first
		end := first.Add(GracePeriod)
		over := !now.Before(end)
		sev := "critical"
		msg := ""
		switch b.Resource {
		case "expiry":
			msg = fmt.Sprintf("The licence expired on %s.", l.ExpiresAt.UTC().Format("2 January 2006"))
		case "appliance":
			msg = "This licence was issued for another appliance."
		default:
			msg = fmt.Sprintf("%s: %d in use, %d licensed.", label(b.Resource), b.Used, b.Limit)
		}
		if over {
			msg += " Calls and chats continue, but nothing more can be added until a new licence is installed."
			worst = StateRestricted
			switch b.Resource {
			case "expiry", "appliance":
				for _, r := range Resources {
					st.CanAdd[r] = false
				}
			default:
				st.CanAdd[b.Resource] = false
			}
		} else {
			msg += fmt.Sprintf(" Calls and chats continue; install a new licence by %s.", end.UTC().Format("2 January 2006"))
			if worst != StateRestricted {
				worst = StateGrace
			}
		}
		e := end
		if graceEnd == nil || e.Before(*graceEnd) {
			graceEnd = &e
		}
		st.Warnings = append(st.Warnings, Warning{Code: "breach_" + b.Resource, Severity: sev, Resource: b.Resource, Message: msg, GraceEndsAt: &e})
	}
	st.GraceEndsAt = graceEnd
	switch {
	case worst != "":
		st.State = worst
	case warn:
		st.State = StateWarning
	default:
		st.State = StateValid
	}
	sort.SliceStable(st.Warnings, func(i, j int) bool { return sevRank(st.Warnings[i].Severity) > sevRank(st.Warnings[j].Severity) })
	return st, now_
}

func sevRank(s string) int {
	switch s {
	case "critical":
		return 2
	case "warning":
		return 1
	}
	return 0
}

func label(r string) string {
	switch r {
	case "agents":
		return "Agents"
	case "ai_agents":
		return "AI agents"
	case "channels":
		return "Messaging channels"
	}
	return r
}

func inDays(d int) string {
	switch {
	case d <= 0:
		return "today"
	case d == 1:
		return "in 1 day"
	}
	return fmt.Sprintf("in %d days", d)
}
