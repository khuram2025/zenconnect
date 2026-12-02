package compliance

import (
	"testing"
	"time"
)

func mustBuiltin(t *testing.T, c string) Pack {
	p, ok := Builtin(c)
	if !ok {
		t.Fatalf("no builtin %s", c)
	}
	return p
}

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

func TestBuiltinPacksValid(t *testing.T) {
	ps := Builtins()
	if len(ps) < 3 {
		t.Fatalf("want default, US, GB; got %d", len(ps))
	}
	for _, p := range ps {
		if err := p.Validate(); err != nil {
			t.Errorf("%s: %v", p.Country, err)
		}
		if p.Status != "draft" {
			t.Errorf("%s: built-in packs must ship as draft", p.Country)
		}
	}
}

func TestCallingHoursInCalleeZone(t *testing.T) {
	r := Merge(mustBuiltin(t, "GB"), Restrictions{})
	c := Callee{E164: "+447700900123"}
	// 07:30 UTC in December = 07:30 London: too early.
	d := Check(r, c, History{}, ModePredictive, false, false, "+441130000000", at("2026-12-07T07:30:00Z"))
	if d.OK || d.Reason != ReasonOutsideHours || !d.RetryAt.Equal(at("2026-12-07T08:00:00Z")) {
		t.Fatalf("got %+v", d)
	}
	if d := Check(r, c, History{}, ModePredictive, false, false, "+441130000000", at("2026-12-07T20:59:00Z")); !d.OK {
		t.Fatalf("20:59 should be allowed: %+v", d)
	}
	if d := Check(r, c, History{}, ModePredictive, false, false, "+441130000000", at("2026-12-07T21:00:00Z")); d.OK {
		t.Fatalf("21:00 should be refused")
	}
}

func TestUSWithoutZoneUsesOverlapOfAllZones(t *testing.T) {
	r := Merge(mustBuiltin(t, "US"), Restrictions{})
	c := Callee{E164: "+12125550100"}
	// 13:00 UTC = 08:00 New York but 03:00 Honolulu: refused without a zone.
	now := at("2026-12-07T13:00:00Z")
	d := Check(r, c, History{}, ModeProgressive, false, false, "+12125550000", now)
	if d.OK {
		t.Fatal("must not call when Honolulu is outside hours")
	}
	// Earliest time all US zones are inside 08:00-21:00: 08:00 Honolulu = 18:00 UTC.
	if !d.RetryAt.Equal(at("2026-12-07T18:00:00Z")) {
		t.Fatalf("retry at %v", d.RetryAt)
	}
	c.Timezone = "America/New_York"
	if d := Check(r, c, History{}, ModeProgressive, false, false, "+12125550000", now); !d.OK {
		t.Fatalf("with the record's zone it is 08:00 local: %+v", d)
	}
}

func TestDNCConsentAndModes(t *testing.T) {
	r := Merge(mustBuiltin(t, "GB"), Restrictions{})
	c := Callee{E164: "+447700900123"}
	now := at("2026-12-07T12:00:00Z")
	if d := Check(r, c, History{}, ModePredictive, false, true, "+441130000000", now); d.OK || d.Reason != ReasonDNC || !d.RetryAt.IsZero() {
		t.Fatalf("dnc: %+v", d)
	}
	if d := Check(r, c, History{}, ModePredictive, true, false, "+441130000000", now); d.Reason != ReasonNoConsent {
		t.Fatalf("ai voice without consent: %+v", d)
	}
	c.Consent = map[string]bool{ModeAIVoice: true}
	if d := Check(r, c, History{}, ModePredictive, true, false, "+441130000000", now); !d.OK {
		t.Fatalf("ai voice with consent: %+v", d)
	}
	if d := Check(r, c, History{}, ModePredictive, false, false, "", now); d.Reason != ReasonNoCallerID {
		t.Fatalf("caller id: %+v", d)
	}
	p := mustBuiltin(t, "GB")
	p.PredictiveAllowed = false
	if d := Check(Merge(p, Restrictions{}), c, History{}, ModePower, false, false, "+441130000000", now); d.Reason != ReasonModeNotAllowed {
		t.Fatalf("predictive banned: %+v", d)
	}
}

func TestAttemptCapsAndCooldowns(t *testing.T) {
	r := Merge(mustBuiltin(t, "*"), Restrictions{}) // 3/day, 10/week, 60 min gap, 72 h after abandon
	c := Callee{E164: "+971501234567"}              // Dubai, UTC+4
	now := at("2026-12-07T10:00:00Z")               // 14:00 Dubai
	h := History{Attempts: []time.Time{at("2026-12-07T08:30:00Z")}}
	if d := Check(r, c, h, ModePredictive, false, false, "+97140000000", now); d.Reason != ReasonTooSoon && !d.OK {
		t.Fatalf("gap ok after 90 min: %+v", d)
	}
	h.Attempts = append(h.Attempts, at("2026-12-07T09:30:00Z"))
	d := Check(r, c, h, ModePredictive, false, false, "+97140000000", now)
	if d.Reason != ReasonTooSoon || !d.RetryAt.Equal(at("2026-12-07T10:30:00Z")) {
		t.Fatalf("gap: %+v", d)
	}
	h.Attempts = []time.Time{at("2026-12-07T05:00:00Z"), at("2026-12-07T06:00:00Z"), at("2026-12-07T07:00:00Z")}
	d = Check(r, c, h, ModePredictive, false, false, "+97140000000", now)
	// Next day 09:00 Dubai = 05:00 UTC.
	if d.Reason != ReasonDailyCap || !d.RetryAt.Equal(at("2026-12-08T05:00:00Z")) {
		t.Fatalf("daily cap: %+v", d)
	}
	// Attempts before local midnight (yesterday, Dubai) do not count today.
	h.Attempts = []time.Time{at("2026-12-06T18:00:00Z"), at("2026-12-06T19:00:00Z"), at("2026-12-06T19:30:00Z")}
	if d := Check(r, c, h, ModePredictive, false, false, "+97140000000", now); !d.OK {
		t.Fatalf("yesterday's attempts: %+v", d)
	}
	h = History{LastAbandon: at("2026-12-06T10:00:00Z")}
	d = Check(r, c, h, ModePredictive, false, false, "+97140000000", now)
	if d.Reason != ReasonAbandonCooldown || !d.RetryAt.Equal(at("2026-12-09T10:00:00Z")) {
		t.Fatalf("abandon cooldown: %+v", d)
	}
	if d := Check(r, c, h, ModePreview, false, false, "+97140000000", now); !d.OK {
		t.Fatalf("preview may call back after an abandon: %+v", d)
	}
}

func TestWeeklyCap(t *testing.T) {
	p := mustBuiltin(t, "*")
	p.MaxAttemptsPerDay, p.MinMinutesBetweenAttempts = 0, 0
	r := Merge(p, Restrictions{MaxAttemptsPerWeek: 2})
	if r.MaxAttemptsPerWeek != 2 {
		t.Fatalf("campaign must tighten weekly cap, got %d", r.MaxAttemptsPerWeek)
	}
	now := at("2026-12-07T10:00:00Z")
	h := History{Attempts: []time.Time{at("2026-12-02T10:00:00Z"), at("2026-12-05T10:00:00Z")}}
	d := Check(r, Callee{E164: "+971501234567"}, h, ModePredictive, false, false, "+97140000000", now)
	if d.Reason != ReasonWeeklyCap || !d.RetryAt.Equal(at("2026-12-09T10:01:00Z")) {
		t.Fatalf("%+v", d)
	}
}

func TestMergeOnlyTightens(t *testing.T) {
	p := mustBuiltin(t, "GB")
	r := Merge(p, Restrictions{
		CallingHours:      map[string][]Window{"mon": {{"07:00", "10:00"}, {"18:00", "23:00"}}},
		MaxAbandonRatePct: 5, // looser than the pack: ignored
		MaxAttemptsPerDay: 2,
	})
	if r.MaxAbandonRatePct != 3 || r.MaxAttemptsPerDay != 2 {
		t.Fatalf("got %v %v", r.MaxAbandonRatePct, r.MaxAttemptsPerDay)
	}
	want := []Window{{"08:00", "10:00"}, {"18:00", "21:00"}}
	got := r.CallingHours["mon"]
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("mon hours %v", got)
	}
	if len(r.CallingHours["tue"]) != 0 {
		t.Fatal("days the campaign leaves out are closed")
	}
	if r.PackID != "builtin:GB" || r.PackStatus != "draft" {
		t.Fatalf("pack provenance %q %q", r.PackID, r.PackStatus)
	}
	// The pack itself is not changed.
	if len(p.CallingHours["tue"]) != 1 {
		t.Fatal("merge modified the pack")
	}
}

func TestHolidays(t *testing.T) {
	p := mustBuiltin(t, "*")
	p.Holidays = []string{"2026-12-02"}
	r := Merge(p, Restrictions{})
	d := Check(r, Callee{E164: "+971501234567"}, History{}, ModePreview, false, false, "+97140000000", at("2026-12-02T08:00:00Z"))
	if d.Reason != ReasonHoliday || !d.RetryAt.Equal(at("2026-12-03T05:00:00Z")) {
		t.Fatalf("%+v", d)
	}
}

func TestValidate(t *testing.T) {
	p := mustBuiltin(t, "GB")
	p.CallingHours["mon"] = []Window{{"21:00", "08:00"}}
	if p.Validate() == nil {
		t.Fatal("end before start must fail")
	}
	p = mustBuiltin(t, "GB")
	p.Country = "XX"
	if p.Validate() == nil {
		t.Fatal("unknown country must fail")
	}
	p = mustBuiltin(t, "GB")
	p.AbandonWindow = "7d"
	if p.Validate() == nil {
		t.Fatal("bad window must fail")
	}
}
