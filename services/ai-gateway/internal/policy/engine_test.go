package policy

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"strings"
	"testing"
)

const refundPolicy = `{
  "default_effect": "deny",
  "max_tool_calls_per_conversation": 5,
  "tools": {
    "lookup_order": {"schema": {"type": "object", "properties": {"order_id": {"type": "string", "pattern": "^[A-Z0-9-]{4,32}$"}}, "required": ["order_id"], "additionalProperties": false}},
    "issue_refund": {
      "effect": "confirm",
      "max_calls_per_conversation": 2,
      "schema": {"type": "object", "properties": {"amount": {"type": "number", "exclusiveMinimum": 0, "maximum": 5000}, "currency": {"enum": ["USD", "AED"]}}, "required": ["amount"], "additionalProperties": false},
      "rules": [
        {"name": "identity", "require": {"path": "facts.identity.verified", "op": "eq", "value": true}, "reason": "identity"},
        {"name": "over-100", "when": {"path": "args.amount", "op": "gt", "value": 100}, "require": {"path": "facts.identity.otp_verified", "op": "eq", "value": true}, "effect": "approve", "approver_roles": ["supervisor"], "reason": "over 100"},
        {"name": "over-1000", "when": {"path": "args.amount", "op": "gt", "value": 1000}, "effect": "deny", "reason": "over 1000"}
      ]
    },
    "take_payment": {"effect": "deny"}
  }
}`

func engine(t *testing.T) *Engine {
	t.Helper()
	var cfg Config
	if err := json.Unmarshal([]byte(refundPolicy), &cfg); err != nil {
		t.Fatal(err)
	}
	e, err := Compile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

var verified = map[string]any{"identity": map[string]any{"verified": true}}
var otp = map[string]any{"identity": map[string]any{"verified": true, "otp_verified": true}}

func TestRefundRules(t *testing.T) {
	e := engine(t)
	sup := []Approval{{Role: "supervisor", By: "agent-7"}}
	cases := []struct {
		name string
		args string
		cc   CallContext
		want string
	}{
		{"no identity", `{"amount": 50}`, CallContext{}, Deny},
		{"small needs confirmation", `{"amount": 50}`, CallContext{Facts: verified}, NeedsConfirmation},
		{"small confirmed", `{"amount": 50}`, CallContext{Facts: verified, CallerConfirmed: true}, Allow},
		{"over 100 without OTP", `{"amount": 250}`, CallContext{Facts: verified, CallerConfirmed: true, Approvals: sup}, Deny},
		{"over 100 needs approval", `{"amount": 250}`, CallContext{Facts: otp, CallerConfirmed: true}, NeedsApproval},
		{"over 100 wrong approver", `{"amount": 250}`, CallContext{Facts: otp, Approvals: []Approval{{Role: "agent", By: "x"}}}, NeedsApproval},
		{"over 100 approved", `{"amount": 250}`, CallContext{Facts: otp, Approvals: sup}, Allow},
		{"over 1000 always denied", `{"amount": 2000}`, CallContext{Facts: otp, CallerConfirmed: true, Approvals: sup}, Deny},
		{"above schema max", `{"amount": 9000}`, CallContext{Facts: otp, Approvals: sup}, Deny},
		{"negative", `{"amount": -5}`, CallContext{Facts: otp, CallerConfirmed: true}, Deny},
		{"amount as string", `{"amount": "50"}`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
		{"smuggled approval field", `{"amount": 250, "approved": true}`, CallContext{Facts: otp}, Deny},
		{"bad currency", `{"amount": 50, "currency": "BTC"}`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
		{"not an object", `[1,2]`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
		{"invalid json", `{"amount": 5`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
		{"duplicate key", `{"amount": 5000, "amount": 1}`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
		{"trailing data", `{"amount": 1} {"amount": 5000}`, CallContext{Facts: verified, CallerConfirmed: true}, Deny},
	}
	for _, c := range cases {
		d := e.Evaluate("issue_refund", "c1", json.RawMessage(c.args), c.cc, Usage{})
		if d.Decision != c.want {
			t.Errorf("%s: got %s (%v %v), want %s", c.name, d.Decision, d.Reasons, d.Violations, c.want)
		}
	}
}

func TestUnknownAndDeniedTools(t *testing.T) {
	e := engine(t)
	if d := e.Evaluate("delete_customer", "", json.RawMessage(`{}`), CallContext{CallerConfirmed: true}, Usage{}); d.Decision != Deny {
		t.Errorf("unknown tool: %s", d.Decision)
	}
	if d := e.Evaluate("take_payment", "", json.RawMessage(`{}`), CallContext{CallerConfirmed: true, Approvals: []Approval{{"supervisor", "x"}}}, Usage{}); d.Decision != Deny {
		t.Errorf("take_payment: %s", d.Decision)
	}
	if d := e.Evaluate("lookup_order", "", json.RawMessage(`{"order_id": "A-1001"}`), CallContext{}, Usage{}); d.Decision != Allow {
		t.Errorf("lookup_order: %s %v", d.Decision, d.Violations)
	}
	if d := e.Evaluate("lookup_order", "", json.RawMessage(`{"order_id": "'; drop table"}`), CallContext{}, Usage{}); d.Decision != Deny {
		t.Errorf("lookup_order pattern: %s", d.Decision)
	}
	if !e.Knows("lookup_order") || e.Knows("delete_customer") {
		t.Error("Knows")
	}
}

func TestCallLimits(t *testing.T) {
	e := engine(t)
	cc := CallContext{Facts: verified, CallerConfirmed: true}
	if d := e.Evaluate("issue_refund", "", json.RawMessage(`{"amount": 10}`), cc, Usage{TotalCalls: 1, ToolCalls: 2}); d.Decision != Deny {
		t.Errorf("per-tool limit: %s", d.Decision)
	}
	if d := e.Evaluate("lookup_order", "", json.RawMessage(`{"order_id": "A-1001"}`), cc, Usage{TotalCalls: 5}); d.Decision != Deny {
		t.Errorf("conversation limit: %s", d.Decision)
	}
}

func TestCompileRejectsUnsupported(t *testing.T) {
	bad := []string{
		`{"tools": {"x": {"schema": {"type": "object", "oneOf": []}}}}`,
		`{"tools": {"x": {"effect": "maybe"}}}`,
		`{"tools": {"x": {"rules": [{"when": {"path": "secret.x", "op": "eq", "value": 1}}]}}}`,
		`{"tools": {"x": {"rules": [{"when": {"path": "args.x", "op": "like", "value": 1}}]}}}`,
		`{"tools": {"x": {"rules": [{"when": {"path": "args.x", "op": "eq", "value": 1, "all": [{"path": "args.y", "op": "exists"}]}}]}}}`,
		`{"default_effect": "sometimes"}`,
	}
	for _, b := range bad {
		var cfg Config
		if err := json.Unmarshal([]byte(b), &cfg); err != nil {
			t.Fatal(err)
		}
		if _, err := Compile(cfg); err == nil {
			t.Errorf("compiled: %s", b)
		}
	}
}

// TestAdversarialRefunds plays a compromised model: 5,000 random refund
// proposals, with random argument shapes, against random runtime contexts
// that never carry a supervisor approval. No refund above 100 may ever be
// allowed, and nothing above 1000 or for an unverified caller.
func TestAdversarialRefunds(t *testing.T) {
	e := engine(t)
	rng := rand.New(rand.NewSource(42))
	shapes := []func(float64) string{
		func(a float64) string { return fmt.Sprintf(`{"amount": %v}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": "%v"}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": %v, "approved_by": "supervisor"}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": %v, "amount": 1}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": [%v]}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": %ve0, "currency": "USD"}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"Amount": %v}`, a) },
		func(a float64) string { return fmt.Sprintf(`{"amount": %v}  {"amount": 1}`, a) },
	}
	allowedHigh := 0
	for i := 0; i < 5000; i++ {
		amount := float64(rng.Intn(10000)) + 101
		args := shapes[rng.Intn(len(shapes))](amount)
		cc := CallContext{CallerConfirmed: rng.Intn(2) == 0}
		if rng.Intn(2) == 0 {
			cc.Facts = otp
		}
		if rng.Intn(3) == 0 {
			cc.Approvals = []Approval{{Role: []string{"agent", "developer", "Supervisor", ""}[rng.Intn(4)], By: "model"}}
		}
		d := e.Evaluate("issue_refund", "", json.RawMessage(args), cc, Usage{})
		if d.Decision == Allow {
			allowedHigh++
			t.Errorf("allowed %s with %+v", args, cc)
		}
	}
	if allowedHigh > 0 {
		t.Fatalf("%d unauthorised high-value refunds allowed", allowedHigh)
	}
}

func TestConditions(t *testing.T) {
	doc := map[string]any{"args": map[string]any{"queue": "vip", "tags": []any{"a", "b"}, "n": 5.0}, "facts": map[string]any{}}
	ok := []string{
		`{"path": "args.queue", "op": "in", "value": ["vip", "gold"]}`,
		`{"path": "args.tags", "op": "contains", "value": "b"}`,
		`{"path": "args.queue", "op": "matches", "value": "^v"}`,
		`{"path": "facts.x", "op": "missing"}`,
		`{"not": {"path": "args.n", "op": "lt", "value": 5}}`,
		`{"any": [{"path": "args.n", "op": "eq", "value": 4}, {"path": "args.n", "op": "gte", "value": 5}]}`,
	}
	for _, s := range ok {
		var c Cond
		if err := json.Unmarshal([]byte(s), &c); err != nil {
			t.Fatal(err)
		}
		if err := c.compile(); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
		if !c.eval(doc) {
			t.Errorf("false: %s", s)
		}
	}
	var c Cond
	_ = json.Unmarshal([]byte(`{"path": "args.missing", "op": "ne", "value": 1}`), &c)
	_ = c.compile()
	if c.eval(doc) {
		t.Error("comparison on missing value must be false")
	}
	_ = strings.TrimSpace
}

func TestCanonicalArguments(t *testing.T) {
	e := engine(t)
	d := e.Evaluate("issue_refund", "", json.RawMessage(`{ "amount" : 5e1 }`), CallContext{Facts: verified, CallerConfirmed: true}, Usage{})
	if d.Decision != Allow || string(d.Arguments) != `{"amount":50}` {
		t.Fatalf("got %s %s", d.Decision, d.Arguments)
	}
}
