package compliance

import (
	"fmt"

	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// EnableLab adds a permissive built-in pack for the lab pseudo-country
// (phone.LabISO), so campaigns can call the telephony lab loopback trunk at
// any hour. Call phone.EnableLab first. Only for test stacks: the pack is
// never present unless DIALER_LAB_PREFIX is set.
func EnableLab() error {
	if !phone.LabEnabled() {
		return fmt.Errorf("lab numbers are not enabled")
	}
	all := map[string][]Window{}
	for _, d := range Days {
		all[d] = []Window{{Start: "00:00", End: "24:00"}}
	}
	p := Pack{
		Country:               phone.LabISO,
		Name:                  "Lab loopback trunk (test only)",
		Status:                "draft",
		Notes:                 "Test-only pack for lab numbers on the telephony loopback trunk (DIALER_LAB_PREFIX). Calls at any hour, no attempt caps. Never enable on a real install.",
		Sources:               []string{},
		CallingHours:          all,
		Holidays:              []string{},
		MaxAbandonRatePct:     3,
		AbandonWindow:         "24h",
		AbandonConnectSeconds: 2,
		AbandonClockStart:     ClockGreetingEnd,
		MinRingSeconds:        5,
		MaxRingSeconds:        120,
		PredictiveAllowed:     true,
		AMDAllowed:            true,
		ConsentRequiredFor:    []string{},
	}
	if err := p.Validate(); err != nil {
		return fmt.Errorf("lab pack: %w", err)
	}
	p.ID = "builtin:" + p.Country
	builtin[p.Country] = p
	return nil
}

// DisableLab removes the lab pack again (tests).
func DisableLab() { delete(builtin, phone.LabISO) }
