package features

import (
	"context"
	"errors"
	"testing"
	"time"
)

type fakeSource struct {
	site, company []string
	err           error
	calls         int
}

func (f *fakeSource) FeaturesOff(context.Context, string) ([]string, []string, error) {
	f.calls++
	return f.site, f.company, f.err
}

func TestFor(t *testing.T) {
	cases := []struct{ sub, route, want string }{
		{"service:voice-agent", "default", "voice_agent"},
		{"service:voice-agent", "voice-fast", "voice_agent"},
		{"service:channels", "default", "chat_bot"},
		{"service:conv-intel", "copilot", "copilot"},
		{"service:conv-intel", "qa-score", "qa_score"},
		{"service:reporting", "analytics", "analytics"},
		{"user-1", "ivr-author", "ivr_author"},
		{"user-1", "default", ""},
	}
	for _, c := range cases {
		if got := For(c.sub, c.route); got != c.want {
			t.Errorf("For(%q, %q) = %q, want %q", c.sub, c.route, got, c.want)
		}
	}
}

func TestParse(t *testing.T) {
	ids, unknown := Parse(" copilot, voice_agent,,bogus,copilot")
	if len(ids) != 2 || ids[0] != "copilot" || ids[1] != "voice_agent" || len(unknown) != 1 || unknown[0] != "bogus" {
		t.Fatalf("Parse = %v %v", ids, unknown)
	}
}

func TestCheckOrderAndCache(t *testing.T) {
	now := time.Unix(1000, 0)
	src := &fakeSource{site: []string{"copilot"}, company: []string{"voice_agent", "copilot"}}
	s := &Switches{Appliance: []string{"qa_score"}, Source: src, Now: func() time.Time { return now }}
	ctx := context.Background()
	for _, c := range []struct{ f, want string }{
		{"qa_score", ByAppliance}, {"copilot", BySite}, {"voice_agent", ByCompany}, {"analytics", ""}, {"", ""},
	} {
		got, err := s.Check(ctx, "t1", c.f)
		if err != nil || got != c.want {
			t.Errorf("Check(%q) = %q, %v; want %q", c.f, got, err, c.want)
		}
	}
	if src.calls != 1 {
		t.Fatalf("source read %d times, want 1 (cached)", src.calls)
	}
	src.company = nil
	if by, _ := s.Check(ctx, "t1", "voice_agent"); by != ByCompany {
		t.Fatalf("cache not used: %q", by)
	}
	s.Forget("t1")
	if by, _ := s.Check(ctx, "t1", "voice_agent"); by != "" {
		t.Fatalf("after Forget: %q", by)
	}
	now = now.Add(10 * time.Second)
	src.company = []string{AllOff}
	if by, _ := s.Check(ctx, "t1", ""); by != ByCompany {
		t.Fatalf(`"all" must stop unswitchable calls: %q`, by)
	}
	st, _ := s.States(ctx, "t1")
	for _, x := range st {
		if x.Enabled {
			t.Fatalf("%s enabled with all off", x.ID)
		}
	}
}

func TestDatabaseDownKeepsApplianceSwitches(t *testing.T) {
	s := &Switches{Appliance: []string{"voice_agent"}, Source: &fakeSource{err: errors.New("down")}}
	by, err := s.Check(context.Background(), "t1", "voice_agent")
	if by != ByAppliance || err == nil {
		t.Fatalf("Check = %q, %v", by, err)
	}
	by, _ = s.Check(context.Background(), "t1", "copilot")
	if by != "" {
		t.Fatalf("copilot = %q", by)
	}
	var nilS *Switches
	if by, err := nilS.Check(context.Background(), "t1", "copilot"); by != "" || err != nil {
		t.Fatalf("nil switches: %q %v", by, err)
	}
}
