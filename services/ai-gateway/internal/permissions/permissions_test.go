package permissions

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/policy"
)

func f(v float64) *float64 { return &v }

func engine(t *testing.T) *policy.Engine {
	t.Helper()
	e, err := policy.Compile(policy.Config{Tools: map[string]policy.ToolConfig{
		"issue_refund": {Effect: policy.EffConfirm, Rules: []policy.Rule{{Name: "big", When: &policy.Cond{Path: "args.amount", Op: "gt", Value: 100.0},
			Effect: policy.EffApprove, ApproverRoles: []string{"supervisor"}, Reason: "big refund"}}},
		"lookup_order": {},
	}})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func TestActorsMostSpecificFirst(t *testing.T) {
	cases := []struct {
		sub   string
		roles []string
		agent string
		want  []string
	}{
		{"service:voice-agent", nil, "Noor", []string{"agent:noor", "ai_agent", "*"}},
		{"service:voice-agent", nil, "", []string{"ai_agent", "*"}},
		{"service:channels", nil, "web-bot", []string{"agent:web-bot", "chat_bot", "*"}},
		{"service:conv-intel", nil, "", []string{"copilot", "*"}},
		{"0b0c0d0e-0000-4000-8000-000000000001", []string{"tenant_admin", "agent"}, "", []string{"role:agent", "role:tenant_admin", "*"}},
		{"service:dialer", nil, "", []string{"*"}},
	}
	for _, c := range cases {
		if got := Actors(c.sub, c.roles, c.agent); !reflect.DeepEqual(got, c.want) {
			t.Errorf("Actors(%s) = %v, want %v", c.sub, got, c.want)
		}
	}
}

func TestRulesTightenOnlyAndDefaultDeny(t *testing.T) {
	e := engine(t)
	rows := []Row{
		{Tool: "issue_refund", Actor: "agent:noor", Effect: "allow", MaxAmount: f(200)},
		{Tool: "issue_refund", Actor: "copilot", Effect: "approve", ApproverRoles: []string{"tenant_admin"}},
		{Tool: "issue_refund", Actor: "role:supervisor", Effect: "deny"},
	}
	eval := func(actors []string, amount string, cc policy.CallContext) policy.Decision {
		extra, _, _ := Rules(rows, "issue_refund", actors)
		return e.EvaluateWith("issue_refund", "c1", json.RawMessage(`{"amount":`+amount+`}`), cc, policy.Usage{}, extra)
	}
	noor := Actors("service:voice-agent", nil, "noor")
	// An "allow" row never loosens the file's confirm.
	if d := eval(noor, "50", policy.CallContext{}); d.Decision != policy.NeedsConfirmation {
		t.Fatalf("allow row loosened the policy: %+v", d)
	}
	if d := eval(noor, "50", policy.CallContext{CallerConfirmed: true}); d.Decision != policy.Allow {
		t.Fatalf("confirmed small refund: %+v", d)
	}
	// Amount limit: over 200 is refused even with approval.
	d := eval(noor, "250", policy.CallContext{CallerConfirmed: true, Approvals: []policy.Approval{{Role: "supervisor", By: "u1"}}})
	if d.Decision != policy.Deny || !strings.Contains(strings.Join(d.Reasons, ";"), "limit of 200 for AI agent noor") {
		t.Fatalf("over the limit: %+v", d)
	}
	// Default deny: another AI agent, and all AI agents, have no row.
	d = eval(Actors("service:voice-agent", nil, "sara"), "10", policy.CallContext{CallerConfirmed: true})
	if d.Decision != policy.Deny || !strings.Contains(d.Reasons[0], "has not allowed AI agent sara") {
		t.Fatalf("default deny: %+v", d)
	}
	// The copilot needs a company admin's approval; a supervisor's does not count... unless the file's rule (big) adds it.
	if d := eval(Actors("service:conv-intel", nil, ""), "10", policy.CallContext{Approvals: []policy.Approval{{Role: "supervisor", By: "u"}}}); d.Decision != policy.NeedsApproval {
		t.Fatalf("copilot small refund with a supervisor's approval: %+v", d)
	}
	if d := eval(Actors("service:conv-intel", nil, ""), "10", policy.CallContext{Approvals: []policy.Approval{{Role: "tenant_admin", By: "u"}}}); d.Decision != policy.Allow {
		t.Fatalf("copilot with an admin's approval: %+v", d)
	}
	// Supervisors (as people) are denied outright.
	if d := eval(Actors("0b0c0d0e-0000-4000-8000-000000000001", []string{"supervisor"}, ""), "10", policy.CallContext{CallerConfirmed: true}); d.Decision != policy.Deny {
		t.Fatalf("supervisor row deny: %+v", d)
	}
	// A tool without rows follows the file.
	if extra, managed, _ := Rules(rows, "lookup_order", noor); extra != nil || managed {
		t.Fatalf("unmanaged tool got rules: %v", extra)
	}
	if d := e.EvaluateWith("lookup_order", "c2", nil, policy.CallContext{}, policy.Usage{}, nil); d.Decision != policy.Allow {
		t.Fatalf("lookup_order: %+v", d)
	}
}

// A copilot action started by a person (P2-11) runs under the person's role row and the copilot's row:
// the stricter wins, and with neither row the "everyone" row or the default deny decides.
func TestOnBehalfRules(t *testing.T) {
	e := engine(t)
	eval := func(rows []Row, roles []string, amount string, cc policy.CallContext) policy.Decision {
		extra, _, _ := OnBehalfRules(rows, "issue_refund", roles)
		return e.EvaluateWith("issue_refund", "c1", json.RawMessage(`{"amount":`+amount+`}`), cc, policy.Usage{}, extra)
	}
	ok := policy.CallContext{CallerConfirmed: true}
	// Unmanaged tool: the file decides.
	if extra, managed, _ := OnBehalfRules(nil, "issue_refund", []string{"agent"}); extra != nil || managed {
		t.Fatalf("unmanaged: %v", extra)
	}
	// The person's role is denied: the copilot's allow does not help.
	rows := []Row{{Tool: "issue_refund", Actor: "role:agent", Effect: "deny"}, {Tool: "issue_refund", Actor: "copilot", Effect: "allow"}}
	if d := eval(rows, []string{"agent"}, "10", ok); d.Decision != policy.Deny {
		t.Fatalf("role deny: %+v", d)
	}
	// The copilot is denied: the person's allow does not help.
	rows = []Row{{Tool: "issue_refund", Actor: "role:agent", Effect: "allow"}, {Tool: "issue_refund", Actor: "copilot", Effect: "deny"}}
	if d := eval(rows, []string{"agent"}, "10", ok); d.Decision != policy.Deny {
		t.Fatalf("copilot deny: %+v", d)
	}
	// Only a copilot row: it applies, a person without a row is not default-denied.
	rows = []Row{{Tool: "issue_refund", Actor: "copilot", Effect: "allow", MaxAmount: f(50)}}
	if d := eval(rows, []string{"agent"}, "10", ok); d.Decision != policy.Allow {
		t.Fatalf("copilot row only: %+v", d)
	}
	if d := eval(rows, []string{"agent"}, "60", ok); d.Decision != policy.Deny {
		t.Fatalf("copilot limit: %+v", d)
	}
	// Only a supervisor row: an agent falls to the default deny, a supervisor is allowed.
	rows = []Row{{Tool: "issue_refund", Actor: "role:supervisor", Effect: "allow"}}
	if d := eval(rows, []string{"agent"}, "10", ok); d.Decision != policy.Deny {
		t.Fatalf("agent without a row: %+v", d)
	}
	if d := eval(rows, []string{"agent", "supervisor"}, "10", ok); d.Decision != policy.Allow {
		t.Fatalf("supervisor row: %+v", d)
	}
	// "Everyone" row applies when neither has a row.
	rows = []Row{{Tool: "issue_refund", Actor: "*", Effect: "approve", ApproverRoles: []string{"supervisor"}}}
	if d := eval(rows, []string{"agent"}, "10", ok); d.Decision != policy.NeedsApproval {
		t.Fatalf("everyone row: %+v", d)
	}
}

func TestValidate(t *testing.T) {
	if errs := Validate(Row{Tool: "issue_refund", Actor: "agent:noor", Effect: "approve", ApproverRoles: []string{"supervisor"}}); len(errs) != 0 {
		t.Fatalf("valid row: %v", errs)
	}
	errs := Validate(Row{Tool: "Bad Tool", Actor: "agent:", Effect: "maybe", MaxAmount: f(0), ApproverRoles: []string{"Super Visor"}})
	for _, k := range []string{"tool", "actor", "effect", "max_amount", "approver_roles"} {
		if errs[k] == "" {
			t.Errorf("no error for %s: %v", k, errs)
		}
	}
}

type src struct {
	rows []Row
	err  error
	n    int
}

func (s *src) Permissions(context.Context, string) ([]Row, error) { s.n++; return s.rows, s.err }

func TestSetCachesThenAppliesWithinTTLAndFailsClosed(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := &src{rows: []Row{{Tool: "issue_refund", Actor: "*", Effect: "deny"}}}
	set := &Set{Source: s, Now: func() time.Time { return now }}
	ctx := context.Background()
	if r, _ := set.For(ctx, "t1"); len(r) != 1 {
		t.Fatal("first read")
	}
	s.rows = nil // changed on another instance
	now = now.Add(29 * time.Second)
	if r, _ := set.For(ctx, "t1"); len(r) != 1 || s.n != 1 {
		t.Fatalf("cached for 30 s: %v (%d reads)", r, s.n)
	}
	now = now.Add(2 * time.Second)
	if r, _ := set.For(ctx, "t1"); len(r) != 0 {
		t.Fatalf("change not applied after 31 s: %v", r)
	}
	// Database down: the last rows stay in force; with none cached, the caller gets the error (and denies).
	s.err = errors.New("db down")
	s.rows = []Row{{Tool: "x", Actor: "*", Effect: "deny"}}
	now = now.Add(time.Minute)
	if r, err := set.For(ctx, "t1"); err != nil || len(r) != 0 {
		t.Fatalf("stale rows not used: %v %v", r, err)
	}
	if _, err := set.For(ctx, "t2"); err == nil {
		t.Fatal("no cache and no database: want an error")
	}
	set.Forget("t1")
	if _, err := set.For(ctx, "t1"); err == nil {
		t.Fatal("forgotten and no database: want an error")
	}
}
