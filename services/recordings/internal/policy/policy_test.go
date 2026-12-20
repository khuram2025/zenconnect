package policy

import "testing"

func TestDecide(t *testing.T) {
	d := Default()
	cases := []struct {
		name string
		p    func(*Policy)
		c    Call
		want bool
	}{
		{"default inbound", nil, Call{Direction: "inbound", Extensions: []string{"1001"}}, true},
		{"default outbound", nil, Call{Direction: "outbound", Extensions: []string{"1001"}}, true},
		{"default internal", nil, Call{Direction: "internal", Extensions: []string{"1001", "1002"}}, false},
		{"excluded extension", func(p *Policy) { p.ExcludeExtensions = []string{"1001"} }, Call{Direction: "inbound", Extensions: []string{"1001"}}, false},
		{"excluded one of two", func(p *Policy) { p.ExcludeExtensions = []string{"1001"} }, Call{Direction: "inbound", Extensions: []string{"1001", "1002"}}, true},
		{"selected queue", func(p *Policy) { p.Mode, p.QueueIDs = ModeSelected, []string{"q1"} }, Call{Direction: "inbound", QueueID: "q1"}, true},
		{"selected other queue", func(p *Policy) { p.Mode, p.QueueIDs = ModeSelected, []string{"q1"} }, Call{Direction: "inbound", QueueID: "q2", Extensions: []string{"1001"}}, false},
		{"selected extension", func(p *Policy) { p.Mode, p.Extensions = ModeSelected, []string{"1002"} }, Call{Direction: "outbound", Extensions: []string{"1002"}}, true},
		{"selected but direction off", func(p *Policy) { p.Mode, p.Extensions, p.Directions.Outbound = ModeSelected, []string{"1002"}, false }, Call{Direction: "outbound", Extensions: []string{"1002"}}, false},
		{"on demand", func(p *Policy) { p.Mode = ModeOnDemand }, Call{Direction: "inbound"}, false},
		{"off", func(p *Policy) { p.Mode = ModeOff }, Call{Direction: "inbound"}, false},
	}
	for _, c := range cases {
		p := d
		p.Directions = d.Directions
		if c.p != nil {
			c.p(&p)
		}
		if got := p.Decide(c.c).Record; got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestValidate(t *testing.T) {
	p := Default()
	if err := p.Validate(); err != nil {
		t.Fatal(err)
	}
	bad := []Policy{
		{Mode: "sometimes"},
		{Mode: ModeAlways, RetentionDays: -1},
		{Mode: ModeAlways, RetentionDays: MaxRetentionDays + 1},
		{Mode: ModeSelected},
		{Mode: ModeAlways, Extensions: []string{"abc"}},
		{Mode: ModeAlways, QueueIDs: []string{"bad queue"}},
	}
	for i, b := range bad {
		if b.Validate() == nil {
			t.Errorf("case %d accepted: %+v", i, b)
		}
	}
	p = Policy{Mode: ModeSelected, Extensions: []string{"1002", "1001", "1002"}}
	if err := p.Validate(); err != nil || len(p.Extensions) != 2 || p.QueueIDs == nil {
		t.Fatalf("normalise: %v %+v", err, p)
	}
}

func TestAgentMay(t *testing.T) {
	p := Default()
	if !p.AgentMay(Start) || !p.AgentMay(Pause) || !p.AgentMay(Resume) || p.AgentMay(Stop) {
		t.Fatal("default agent controls")
	}
	p.Mode = ModeOff
	if p.AgentMay(Start) {
		t.Fatal("start with recording off")
	}
}

func TestInternalSubset(t *testing.T) {
	p := Default()
	p.Mode = ModeSelected
	p.Extensions = []string{"1001", "2443"}
	p.QueueIDs = []string{"q1"}
	p.Directions.Internal = true
	c := Call{Direction: "internal", QueueID: "q1", Extensions: []string{"2443", "1003"}}
	if !p.Decide(c).Record {
		t.Fatal("existing selected policy changed")
	}
	p.InternalExtensions = []string{"1001"}
	if err := p.Validate(); err != nil || p.Decide(c).Record {
		t.Fatal("internal queue must respect the internal subset", err)
	}
	for _, direction := range []string{"inbound", "outbound"} {
		if !p.Decide(Call{Direction: direction, Extensions: c.Extensions}).Record {
			t.Fatal("external call lost", direction)
		}
	}
	for _, pair := range [][]string{{"1001", "1003"}, {"1003", "1001"}} {
		if !p.Decide(Call{Direction: "internal", Extensions: pair}).Record {
			t.Fatal("selected extension missed", pair)
		}
	}
	p.InternalExtensions = []string{}
	if p.Decide(c).Record {
		t.Fatal("empty subset must disable internal recording")
	}
	p.InternalExtensions = []string{"1003"}
	if p.Validate() == nil || p.Decide(c).Record {
		t.Fatal("unselected extension must be rejected")
	}
}
