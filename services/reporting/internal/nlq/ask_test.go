package nlq_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// standIn is a stand-in for the model behind the AI gateway. Each test scripts
// its replies; it records every request so the tests can check what the
// service sent (system prompt, tool schema, repair turns, token).
type standIn struct {
	mu     sync.Mutex
	reqs   []nlq.ChatRequest
	tokens []string
	reply  func(n int, req nlq.ChatRequest) (*nlq.ChatResponse, error)
}

func (s *standIn) Chat(_ context.Context, _, token string, req nlq.ChatRequest) (*nlq.ChatResponse, error) {
	s.mu.Lock()
	n := len(s.reqs)
	s.reqs = append(s.reqs, req)
	s.tokens = append(s.tokens, token)
	s.mu.Unlock()
	return s.reply(n, req)
}

// call is a reply proposing report_query with args, allowed by the gateway policy.
func call(args string) *nlq.ChatResponse {
	return &nlq.ChatResponse{StopReason: "tool_use", Provider: "mock-local", Model: "mock",
		ToolCalls: []nlq.ToolCall{{ID: "call_1", Name: nlq.ToolName, Arguments: json.RawMessage(args),
			Policy: &nlq.Decision{Decision: "allow", Arguments: json.RawMessage(args)}}}}
}

func text(s string) *nlq.ChatResponse {
	return &nlq.ChatResponse{StopReason: "end_turn", OutputText: s, Provider: "mock-local", Model: "mock"}
}

func asker(f *fixture.F, gw nlq.Gateway) *nlq.Asker {
	return &nlq.Asker{Engine: f.Eng, Store: f.St, GW: gw, Log: f.Log}
}

func num(t *testing.T, m map[string]any, k string) float64 {
	t.Helper()
	v, ok := m[k].(*float64)
	if !ok || v == nil {
		t.Fatalf("%s is null in %v", k, m)
	}
	return *v
}

const slSales = `{"metrics":["service_level_pct","offered","answered"],"filters":[{"dimension":"queue","values":["sales"]}],"period":{"preset":"last_week"}}`

func TestAskAnswersFromTheTenantsData(t *testing.T) {
	f := fixture.Seed(t, 7)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) { return call(slSales), nil }}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "sup-1", "tok-123", "What was the service level on the sales queue last week?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" || ans.Result == nil {
		t.Fatalf("status %s: %s", ans.Status, ans.Message)
	}

	// The same numbers as the report builder, and as the raw events.
	spec, _ := semantic.ParseSpec([]byte(slSales))
	want := f.Run(t, f.Tenant, spec)
	for _, m := range []string{"service_level_pct", "offered", "answered"} {
		if got, w := num(t, ans.Result.Totals, m), num(t, want.Totals, m); got != w {
			t.Errorf("%s: answer %v, report %v", m, got, w)
		}
	}
	offered := 0
	for _, l := range f.Res.Truth.Legs {
		if l.QueueID == fixture.Sales.ID {
			offered++
		}
	}
	if got := num(t, ans.Result.Totals, "offered"); int(got) != offered || offered == 0 {
		t.Errorf("offered: answer %v, events %d", got, offered)
	}

	// What went to the gateway.
	req := gw.reqs[0]
	if gw.tokens[0] != "tok-123" || req.Route != "analytics" || len(req.Tools) != 1 || req.Tools[0].Name != "report_query" {
		t.Fatalf("request: token %q route %q tools %v", gw.tokens[0], req.Route, req.Tools)
	}
	for _, s := range []string{"service_level_pct", "- sales: Sales, 8000", "- 1001: Alice", "last_week", "You never write SQL"} {
		if !strings.Contains(req.System, s) {
			t.Errorf("system prompt lacks %q", s)
		}
	}
	if strings.Contains(req.System, f.Other) {
		t.Error("system prompt mentions another tenant")
	}
	if ans.Explanation == "" || ans.Narrative == "" || ans.NarrativeSource != "template" || ans.ModelCalls != 1 {
		t.Errorf("answer: %+v", ans)
	}
	if ans.DrillDown == nil || ans.DrillDown.Report != "contact_detail" || ans.DrillDown.Filters["queue"][0] != "sales" {
		t.Errorf("drill down: %+v", ans.DrillDown)
	}

	// Recorded for the history list.
	qs, err := f.St.ListQuestions(context.Background(), f.Tenant, "sup-1", false, 10)
	if err != nil || len(qs) != 1 || qs[0].ID != ans.ID || qs[0].Status != "answered" {
		t.Fatalf("history: %v %+v", err, qs)
	}
}

func TestAskSameQuestionOtherTenantSeesOnlyItsData(t *testing.T) {
	f := fixture.Seed(t, 7)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) { return call(slSales), nil }}
	ans, err := asker(f, gw).Ask(context.Background(), f.Other, "sup-2", "", "What was the service level on the sales queue last week?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" {
		t.Fatalf("status %s: %s", ans.Status, ans.Message)
	}
	if v, _ := ans.Result.Totals["offered"].(*float64); v != nil && *v != 0 {
		t.Fatalf("other tenant sees %v offered contacts", *v)
	}
	if strings.Contains(gw.reqs[0].System, "1001: Alice") {
		t.Error("other tenant's prompt lists the first tenant's agents")
	}
}

func TestAskRepairsAnInvalidQuery(t *testing.T) {
	f := fixture.Seed(t, 2)
	gw := &standIn{reply: func(n int, req nlq.ChatRequest) (*nlq.ChatResponse, error) {
		if n == 0 {
			return call(`{"metrics":["sla"],"period":{"preset":"yesterday"}}`), nil
		}
		return call(`{"metrics":["service_level_pct"],"period":{"preset":"yesterday"}}`), nil
	}}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "SLA yesterday?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" || ans.ModelCalls != 2 {
		t.Fatalf("status %s calls %d: %s", ans.Status, ans.ModelCalls, ans.Message)
	}
	msgs := gw.reqs[1].Messages
	if len(msgs) != 3 || msgs[1].Role != "assistant" || len(msgs[1].ToolCalls) != 1 || msgs[1].ToolCalls[0].Policy != nil ||
		msgs[2].Role != "tool" || msgs[2].ToolCallID != "call_1" || !strings.Contains(msgs[2].Content, "sla") {
		t.Fatalf("repair turn: %+v", msgs)
	}
}

func TestAskGivesUpAfterRepairs(t *testing.T) {
	f := fixture.Seed(t, 1)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) {
		return call(`{"metrics":["offered"],"dimensions":["caller_number"],"period":{"preset":"yesterday"}}`), nil
	}}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "Who called most?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "failed" || ans.ModelCalls != 2 || ans.Result != nil || !strings.Contains(ans.Message, "caller_number") {
		t.Fatalf("%+v", ans)
	}
}

// Arguments the catalog does not know are refused before anything runs, even
// if a gateway let them through: no raw SQL, no tenant switch.
func TestAskRefusesSmuggledArguments(t *testing.T) {
	f := fixture.Seed(t, 1)
	for _, args := range []string{
		`{"metrics":["offered"],"period":{"preset":"yesterday"},"tenant_id":"` + f.Other + `"}`,
		`{"metrics":["offered"],"period":{"preset":"yesterday"},"sql":"SELECT * FROM web_users"}`,
		`{"metrics":["offered; DROP TABLE rpt_queue_legs"],"period":{"preset":"yesterday"}}`,
		`{"metrics":["offered"],"sort":[{"field":"1; SELECT 1"}],"period":{"preset":"yesterday"}}`,
	} {
		gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) { return call(args), nil }}
		ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "anything", "")
		if err != nil {
			t.Fatal(err)
		}
		if ans.Status != "failed" || ans.Result != nil {
			t.Errorf("%s: status %s", args, ans.Status)
		}
	}
	// Filter values are data, bound as parameters: an injection attempt just matches nothing.
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) {
		return call(`{"metrics":["offered"],"filters":[{"dimension":"queue","values":["sales' OR '1'='1"]}],"period":{"preset":"yesterday"}}`), nil
	}}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "anything", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" {
		t.Fatalf("status %s: %s", ans.Status, ans.Message)
	}
	if v, _ := ans.Result.Totals["offered"].(*float64); v != nil && *v != 0 {
		t.Fatalf("injection matched %v rows", *v)
	}
}

func TestAskUsesTheGatewaysCanonicalArguments(t *testing.T) {
	f := fixture.Seed(t, 1)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) {
		r := call(`{"metrics":["offered"],"period":{"preset":"yesterday"}}`)
		r.ToolCalls[0].Arguments = json.RawMessage(`{"metrics":["abandoned"],"period":{"preset":"yesterday"}}`)
		return r, nil
	}}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "calls yesterday", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" || ans.Query.Metrics[0] != "offered" {
		t.Fatalf("%s %+v", ans.Status, ans.Query)
	}
}

func TestAskPolicyDenied(t *testing.T) {
	f := fixture.Seed(t, 1)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) {
		r := call(`{"metrics":["offered"],"period":{"preset":"yesterday"}}`)
		r.ToolCalls[0].Policy = &nlq.Decision{Decision: "deny", Reasons: []string{"tool not allowed"}}
		return r, nil
	}}
	ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "calls yesterday", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "failed" || ans.Result != nil || !strings.Contains(ans.Message, "tool not allowed") {
		t.Fatalf("%+v", ans)
	}
}

func TestAskClarifyRejectAndOutage(t *testing.T) {
	f := fixture.Seed(t, 1)
	cases := []struct {
		name   string
		resp   *nlq.ChatResponse
		err    error
		status string
	}{
		{"clarify", text("Which queue do you mean?"), nil, "clarify"},
		{"blocked", &nlq.ChatResponse{StopReason: "blocked", OutputText: "I can't help with that here."}, nil, "rejected"},
		{"refusal", &nlq.ChatResponse{StopReason: "refusal"}, nil, "rejected"},
		{"outage", nil, &nlq.GatewayError{Status: 503, Code: "providers_unavailable"}, "failed"},
		{"forbidden", nil, &nlq.GatewayError{Status: 403, Code: "forbidden"}, "failed"},
		{"switched off", nil, &nlq.GatewayError{Status: 503, Code: "ai_feature_off"}, "failed"},
	}
	for _, c := range cases {
		gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) { return c.resp, c.err }}
		ans, err := asker(f, gw).Ask(context.Background(), f.Tenant, "u", "", "how are we doing", "")
		if (err != nil) != (c.err != nil) || (c.err != nil && !errors.Is(err, c.err)) {
			t.Errorf("%s: err %v", c.name, err)
		}
		if ans.Status != c.status || ans.Message == "" || ans.Result != nil {
			t.Errorf("%s: %+v", c.name, ans)
		}
		if c.name == "switched off" && !strings.Contains(ans.Message, "turned off by your admin") {
			t.Errorf("switched off: message %q", ans.Message)
		}
	}
}

func TestAskValidatesInput(t *testing.T) {
	a := &nlq.Asker{}
	for _, q := range []string{"", "   ", strings.Repeat("x", nlq.MaxQuestion+1)} {
		if _, err := a.Ask(context.Background(), "t", "u", "", q, ""); err == nil {
			t.Errorf("question of %d chars accepted", len(q))
		}
	}
	if _, err := a.Ask(context.Background(), "t", "u", "", "ok", "Mars/Olympus"); err == nil {
		t.Error("bad time zone accepted")
	}
}

func TestModelSummaryKeptOnlyWhenGrounded(t *testing.T) {
	f := fixture.Seed(t, 7)
	spec, _ := semantic.ParseSpec([]byte(slSales))
	want := f.Run(t, f.Tenant, spec)
	sl := strconv.FormatFloat(num(t, want.Totals, "service_level_pct"), 'f', 1, 64)
	offered := strconv.FormatFloat(num(t, want.Totals, "offered"), 'f', 0, 64)
	for _, c := range []struct {
		summary, source string
	}{
		{fmt.Sprintf("Sales answered %s%% of calls within target last week, out of %s offered.", sl, offered), "model"},
		{"Sales answered 97.3% of calls within target last week, out of 12,345 offered.", "template"},
	} {
		gw := &standIn{reply: func(n int, req nlq.ChatRequest) (*nlq.ChatResponse, error) {
			if n == 0 {
				return call(slSales), nil
			}
			if len(req.Tools) != 0 || !strings.Contains(req.Messages[0].Content, "Data (") {
				t.Errorf("narration request: %+v", req)
			}
			return text(c.summary), nil
		}}
		a := asker(f, gw)
		a.Narrate = true
		ans, err := a.Ask(context.Background(), f.Tenant, "u", "", "Service level on sales last week?", "")
		if err != nil {
			t.Fatal(err)
		}
		if ans.NarrativeSource != c.source || ans.ModelCalls != 2 {
			t.Errorf("%q: source %s (%s)", c.summary, ans.NarrativeSource, ans.Narrative)
		}
	}
}

// With the built-in rules on, a question they cover is answered without a model call, with the same numbers
// as the report builder; a question they do not cover goes to the model; with no gateway at all, an
// uncovered question gets a clarifying answer instead of an error.
func TestAskRulesFirst(t *testing.T) {
	f := fixture.Seed(t, 7)
	gw := &standIn{reply: func(int, nlq.ChatRequest) (*nlq.ChatResponse, error) { return call(slSales), nil }}
	a := asker(f, gw)
	a.Rules = true
	ans, err := a.Ask(context.Background(), f.Tenant, "sup-1", "", "What was the service level on the sales queue last week?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Status != "answered" || ans.Planner != "rules" || ans.ModelCalls != 0 || len(gw.reqs) != 0 {
		t.Fatalf("rules answer: status %s planner %s model calls %d gateway requests %d", ans.Status, ans.Planner, ans.ModelCalls, len(gw.reqs))
	}
	spec, _ := semantic.ParseSpec([]byte(`{"metrics":["service_level_pct"],"filters":[{"dimension":"queue","values":["sales"]}],"period":{"preset":"last_week"}}`))
	want := f.Run(t, f.Tenant, spec)
	if got, w := num(t, ans.Result.Totals, "service_level_pct"), num(t, want.Totals, "service_level_pct"); got != w {
		t.Errorf("rules answer %v, report builder %v", got, w)
	}

	ans, err = a.Ask(context.Background(), f.Tenant, "sup-1", "", "How did the sales team feel about the new menu?", "")
	if err != nil {
		t.Fatal(err)
	}
	if ans.Planner != "model" || len(gw.reqs) != 1 {
		t.Fatalf("uncovered question: planner %q, gateway requests %d", ans.Planner, len(gw.reqs))
	}

	a.GW = nil
	ans, err = a.Ask(context.Background(), f.Tenant, "sup-1", "", "Tell me a story", "")
	if err != nil || ans.Status != "clarify" {
		t.Fatalf("no gateway: status %s err %v", ans.Status, err)
	}
}
