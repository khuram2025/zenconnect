package probe

import (
	"testing"
	"time"
)

func TestTrunkJudge(t *testing.T) {
	now := time.Date(2026, 12, 22, 5, 0, 0, 0, time.UTC)
	ago := func(d time.Duration) *time.Time { at := now.Add(-d); return &at }
	yes, no := true, false
	silent := noReply + " on consecutive checks"
	for _, c := range []struct {
		name string
		f    trunkFacts
		want string
	}{
		{"registered", trunkFacts{gateway: "up", check: "up"}, "up"},
		{"does not register, answers checks", trunkFacts{gateway: "unknown", check: "up"}, "up"},
		{"ignores checks but carries calls", trunkFacts{gateway: "unknown", check: "down", checkDetail: silent, link: &yes, lastCall: ago(time.Hour)}, "up"},
		{"ignores checks, no recent call", trunkFacts{gateway: "unknown", check: "down", checkDetail: silent, link: &yes}, "unknown"},
		{"answered after the last call, then died", trunkFacts{gateway: "unknown", check: "down", checkDetail: silent, lastCall: ago(time.Hour), lastUp: ago(5 * time.Minute)}, "down"},
		{"answered once, no call, then died", trunkFacts{gateway: "unknown", check: "down", checkDetail: silent, lastUp: ago(5 * time.Minute)}, "down"},
		{"cable unplugged after a call", trunkFacts{gateway: "unknown", check: "down", checkDetail: "No physical link on eth1", link: &no, lastCall: ago(time.Minute)}, "down"},
		{"host does not resolve", trunkFacts{gateway: "unknown", check: "down", checkDetail: "Carrier host could not be resolved"}, "down"},
		{"registration refused", trunkFacts{gateway: "failed", gatewayError: "403 Forbidden", check: "unknown"}, "failed"},
		{"registered, but the line is dead", trunkFacts{gateway: "up", check: "down", checkDetail: silent, lastUp: ago(5 * time.Minute)}, "down"},
		{"never checked", trunkFacts{gateway: "unknown", check: "unknown"}, "unknown"},
	} {
		if state, detail := c.f.judge(); state != c.want {
			t.Errorf("%s: %s (%s), want %s", c.name, state, detail, c.want)
		}
	}
	if state, detail := (trunkFacts{gateway: "failed", gatewayError: "403 Forbidden", check: "unknown"}).judge(); detail != "403 Forbidden" {
		t.Errorf("detail %s %q", state, detail)
	}
}
