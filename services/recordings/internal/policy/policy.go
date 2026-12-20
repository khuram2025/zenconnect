// Package policy decides which calls are recorded (ADR 0021 section 2).
package policy

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
)

// Modes.
const (
	ModeAlways   = "always"    // every call in an enabled direction, except excluded extensions
	ModeSelected = "selected"  // only calls that touch a listed queue or extension
	ModeOnDemand = "on_demand" // only when a person starts it
	ModeOff      = "off"       // never, and nobody can start one
)

// Policy is a tenant's recording policy (rec_policies.policy).
type Policy struct {
	Mode       string     `json:"mode"`
	Directions Directions `json:"directions"`
	// Selected mode: record calls that touch one of these queues or extensions.
	QueueIDs   []string `json:"queue_ids"`
	Extensions []string `json:"extensions"`
	// In selected mode, nil keeps the usual queue and extension matching.
	// An explicit list limits internal calls to those involving a listed extension.
	InternalExtensions []string `json:"internal_extensions"`
	// Always mode: never record calls of these extensions automatically
	// (a person with the right can still start one).
	ExcludeExtensions []string `json:"exclude_extensions"`
	// What agents may do on their own calls. Supervisors and admins may always
	// start, pause, resume and stop (unless the mode is off).
	AgentControls AgentControls `json:"agent_controls"`
	// RetentionDays: recordings are deleted this many days after the call,
	// unless on legal hold. 0 keeps them until someone deletes them.
	RetentionDays int `json:"retention_days"`
}

// Directions enables automatic recording per call direction.
type Directions struct {
	Inbound  bool `json:"inbound"`
	Outbound bool `json:"outbound"`
	Internal bool `json:"internal"`
}

// AgentControls are the recording buttons an agent gets on their own calls.
type AgentControls struct {
	Start bool `json:"start"`
	Pause bool `json:"pause"`
	Stop  bool `json:"stop"`
}

// Default is the policy of a tenant that has not saved one: record every
// external call, keep recordings a year, agents may start and pause.
func Default() Policy {
	return Policy{
		Mode:              ModeAlways,
		Directions:        Directions{Inbound: true, Outbound: true, Internal: false},
		QueueIDs:          []string{},
		Extensions:        []string{},
		ExcludeExtensions: []string{},
		AgentControls:     AgentControls{Start: true, Pause: true, Stop: false},
		RetentionDays:     365,
	}
}

var (
	extRe   = regexp.MustCompile(`^[0-9]{2,8}$`)
	queueRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,100}$`)
)

// MaxRetentionDays is ten years.
const MaxRetentionDays = 3650

// Validate checks the policy and fills nil lists.
func (p *Policy) Validate() error {
	var errs []error
	if !slices.Contains([]string{ModeAlways, ModeSelected, ModeOnDemand, ModeOff}, p.Mode) {
		errs = append(errs, fmt.Errorf("mode must be always, selected, on_demand or off"))
	}
	if p.RetentionDays < 0 || p.RetentionDays > MaxRetentionDays {
		errs = append(errs, fmt.Errorf("retention_days must be 0 (keep) to %d", MaxRetentionDays))
	}
	check := func(name string, list []string, re *regexp.Regexp) []string {
		if list == nil {
			return []string{}
		}
		if len(list) > 500 {
			errs = append(errs, fmt.Errorf("%s: at most 500 entries", name))
		}
		for _, v := range list {
			if !re.MatchString(v) {
				errs = append(errs, fmt.Errorf("%s: %q is not valid", name, v))
				break
			}
		}
		slices.Sort(list)
		return slices.Compact(list)
	}
	p.QueueIDs = check("queue_ids", p.QueueIDs, queueRe)
	p.Extensions = check("extensions", p.Extensions, extRe)
	if p.InternalExtensions != nil {
		p.InternalExtensions = check("internal_extensions", p.InternalExtensions, extRe)
		if p.Mode == ModeSelected {
			for _, ext := range p.InternalExtensions {
				if !slices.Contains(p.Extensions, ext) {
					errs = append(errs, fmt.Errorf("internal extension %s must also be selected", ext))
				}
			}
		}
	}
	p.ExcludeExtensions = check("exclude_extensions", p.ExcludeExtensions, extRe)
	if p.Mode == ModeSelected && len(p.QueueIDs) == 0 && len(p.Extensions) == 0 {
		errs = append(errs, fmt.Errorf("selected mode needs at least one queue or extension"))
	}
	return errors.Join(errs...)
}

// Call is what the policy looks at.
type Call struct {
	Direction  string   // inbound, outbound, internal
	QueueID    string   // set when an ACD queue delivered the call
	Extensions []string // extensions on the call so far
}

// Decision says whether to record and why not.
type Decision struct {
	Record bool
	Reason string // why not, for logs and tests
}

// Decide applies the policy to a call that has just been answered by a
// person (an extension or an ACD agent).
func (p Policy) Decide(c Call) Decision {
	switch p.Mode {
	case ModeOff:
		return Decision{false, "recording is off"}
	case ModeOnDemand:
		return Decision{false, "on demand only"}
	}
	dirOK := map[string]bool{"inbound": p.Directions.Inbound, "outbound": p.Directions.Outbound, "internal": p.Directions.Internal}[c.Direction]
	if !dirOK {
		return Decision{false, "direction " + c.Direction + " not recorded"}
	}
	if p.Mode == ModeSelected {
		if c.Direction == "internal" && p.InternalExtensions != nil {
			for _, ext := range c.Extensions {
				if slices.Contains(p.InternalExtensions, ext) && slices.Contains(p.Extensions, ext) {
					return Decision{true, ""}
				}
			}
			return Decision{false, "internal call outside selected extensions"}
		}
		if c.QueueID != "" && slices.Contains(p.QueueIDs, c.QueueID) {
			return Decision{true, ""}
		}
		for _, e := range c.Extensions {
			if slices.Contains(p.Extensions, e) {
				return Decision{true, ""}
			}
		}
		return Decision{false, "no selected queue or extension on the call"}
	}
	if len(c.Extensions) > 0 {
		excluded := true
		for _, e := range c.Extensions {
			if !slices.Contains(p.ExcludeExtensions, e) {
				excluded = false
			}
		}
		if excluded {
			return Decision{false, "extension excluded"}
		}
	}
	return Decision{true, ""}
}

// Action is something a person asks for on a live call.
type Action string

const (
	Start  Action = "start"
	Pause  Action = "pause"
	Resume Action = "resume"
	Stop   Action = "stop"
)

// Valid reports whether a is a known action.
func (a Action) Valid() bool { return a == Start || a == Pause || a == Resume || a == Stop }

// AgentMay reports whether an agent may take action a on their own call.
// Resume is allowed whenever pause is.
func (p Policy) AgentMay(a Action) bool {
	if p.Mode == ModeOff {
		return false
	}
	switch a {
	case Start:
		return p.AgentControls.Start
	case Pause, Resume:
		return p.AgentControls.Pause
	case Stop:
		return p.AgentControls.Stop
	}
	return false
}
