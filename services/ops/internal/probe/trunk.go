package probe

import (
	"strings"
	"time"
)

// trunkFacts is what is known about a trunk: the registration (gateway state), the trunk monitor's latest check
// (SIP OPTIONS every 30 s, migration 144) and the calls it carried.
type trunkFacts struct {
	gateway, gatewayError string     // sip_trunk_status
	check, checkDetail    string     // trunk_samples, "unknown" without a recent one
	link                  *bool      // the network link to the carrier, when it was checked
	lastCall              *time.Time // in the last 24 hours: one that came in, or one we placed that was answered
	lastUp                *time.Time // the last check in 7 days that found it up
}

// noReply is how the monitor words a check without any answer (services/pbx-control/trunkmonitor.py).
const noReply = "No valid SIP reply"

// judge returns the trunk's state. The check decides where the gateway state cannot: a trunk that does not
// register stays "unknown" there, and a dead carrier line looks registered until it expires. A check is only a
// sign, though: some carriers ignore OPTIONS and still carry calls. A trunk that carried a call works, unless its
// link is down or it answered checks after that call and stopped since; and silence from a carrier that never
// answers says nothing. The console applies the same rule to calls (web-admin server/src/lib/trunk-status.ts).
func (f trunkFacts) judge() (state, detail string) {
	state, detail = f.gateway, f.gatewayError
	if f.check == Down || state == Unknown {
		state = f.check
		if f.checkDetail != "" {
			detail = f.checkDetail
		}
	}
	if (state != Down && state != "failed") || (f.link != nil && !*f.link) {
		return state, detail
	}
	if f.lastCall != nil && (f.lastUp == nil || !f.lastUp.After(*f.lastCall)) {
		return Up, "Carrying calls. The carrier does not confirm the automatic checks."
	}
	if f.lastUp == nil && f.gateway != "failed" && f.gateway != Down && strings.HasPrefix(f.checkDetail, noReply) {
		return Unknown, "The carrier does not answer the automatic checks, and there was no call in the last 24 hours."
	}
	return state, detail
}
