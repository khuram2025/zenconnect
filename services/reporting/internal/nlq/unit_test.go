package nlq_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/testdb"
)

func fp(v float64) *float64 { return &v }

func result() *semantic.Result {
	return &semantic.Result{
		Spec:        semantic.Spec{Metrics: []string{"service_level_pct", "asa_seconds", "offered"}, Dimensions: []string{"queue"}},
		Explanation: "Service level, ASA and offered by queue, last week",
		Period:      semantic.Range{From: time.Date(2026, 11, 23, 0, 0, 0, 0, time.UTC), Label: "last week (23-29 Nov 2026)"},
		Rows: []map[string]any{
			{"queue": "Sales", "queue_id": "q1", "service_level_pct": fp(82.456), "asa_seconds": fp(200), "offered": fp(1240)},
			{"queue": "Support", "queue_id": "q2", "service_level_pct": fp(64.1), "asa_seconds": fp(41.2), "offered": fp(310)},
		},
		Totals: map[string]any{"service_level_pct": fp(78.9), "asa_seconds": fp(167.5), "offered": fp(1550)},
	}
}

func TestNumbersGrounded(t *testing.T) {
	res := result()
	for _, c := range []struct {
		text string
		ok   bool
	}{
		{"Sales reached 82.5% against 64.1% on Support.", true},
		{"Overall service level was 78.9% across 1,550 offered contacts.", true},
		{"Sales callers waited 3 minutes 20 seconds on average.", true}, // 200 s
		{"Sales callers waited 3.3 minutes on average.", true},
		{"Both of the 2 queues were busy in the week of 23 Nov.", true},
		{"Sales reached 85% against 64.1% on Support.", false},
		{"Overall service level was 78.9% across 1,600 offered contacts.", false},
		{"About 12 agents were short.", false},
		{"Sales reached 82% service level.", true}, // rounding of 82.456
	} {
		if got := nlq.NumbersGrounded(c.text, "how did the queues do last week?", res); got != c.ok {
			t.Errorf("%q: grounded=%v, want %v", c.text, got, c.ok)
		}
	}
}

func TestTemplate(t *testing.T) {
	got := nlq.Template(result())
	for _, s := range []string{"highest Sales (82.5%)", "lowest Support (64.1%)", "overall 78.9%", "highest Sales (3 min 20 s)", "41.2 s", "offered"} {
		if !strings.Contains(strings.ToLower(got), strings.ToLower(s)) {
			t.Errorf("template lacks %q:\n%s", s, got)
		}
	}
	none := &semantic.Result{Spec: semantic.Spec{Metrics: []string{"offered"}}, Period: semantic.Range{Label: "yesterday"}, Totals: map[string]any{"offered": (*float64)(nil)}}
	if got := nlq.Template(none); !strings.Contains(got, "no data") {
		t.Errorf("empty template: %s", got)
	}
	if !nlq.NumbersGrounded(got, "", result()) {
		t.Errorf("template is not grounded in its own data: %s", got)
	}
}

func TestHTTPGateway(t *testing.T) {
	var gotPath, gotAuth, gotCorr string
	var gotBody nlq.ChatRequest
	status := 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotCorr = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("X-Correlation-Id")
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		if status != 200 {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"code":"forbidden","title":"Forbidden","detail":"role supervisor may not chat"}`)
			return
		}
		_, _ = io.WriteString(w, `{"id":"r1","output_text":"","stop_reason":"tool_use","provider":"mock-local","model":"mock",
		  "tool_calls":[{"id":"c1","name":"report_query","arguments":{"metrics":["offered"]},"policy":{"decision":"allow","arguments":{"metrics":["offered"]}}}],
		  "guardrails":{"tools_removed":[]}}`)
	}))
	defer srv.Close()

	g := &nlq.HTTPGateway{BaseURL: srv.URL + "/"}
	if _, err := g.Chat(context.Background(), "t1", "", nlq.ChatRequest{}); err == nil {
		t.Fatal("no token accepted")
	}
	var signedFor string
	g.Sign = func(_ context.Context, tid string) (string, error) { signedFor = tid; return "own-token", nil }
	resp, err := g.Chat(context.Background(), "t 1", "", nlq.ChatRequest{ConversationID: "analytics-1", Route: "analytics",
		Messages: []nlq.Message{{Role: "user", Content: "hi"}}})
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/api/v1/tenants/t 1/ai/chat" || gotAuth != "Bearer own-token" || signedFor != "t 1" || gotCorr != "analytics-1" || gotBody.Route != "analytics" {
		t.Fatalf("request: %s %s %s %+v", gotPath, gotAuth, gotCorr, gotBody)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].Policy.Decision != "allow" || string(resp.ToolCalls[0].Policy.Arguments) != `{"metrics":["offered"]}` {
		t.Fatalf("response: %+v", resp)
	}
	// The token web-admin forwards for the asking user wins over reporting's own.
	if _, err := g.Chat(context.Background(), "t1", "svc-token", nlq.ChatRequest{}); err != nil || gotAuth != "Bearer svc-token" {
		t.Fatalf("forwarded token: %v %s", err, gotAuth)
	}
	status = 403
	_, err = g.Chat(context.Background(), "t1", "x", nlq.ChatRequest{})
	var ge *nlq.GatewayError
	if !errors.As(err, &ge) || ge.Status != 403 || ge.Code != "forbidden" || !strings.Contains(ge.Detail, "supervisor") {
		t.Fatalf("error: %v", err)
	}
}

// The AI gateway checks report_query arguments against the schema in its
// tenant policy. The dev policy must carry exactly the schema this service
// offers, or valid questions would be refused (or invalid ones checked loosely).
func TestGatewayDevPolicyHasTheToolSchema(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(testdb.RepoRoot(), "services/ai-gateway/config/policy.dev.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pol struct {
		Tenants map[string]struct {
			Routes     map[string]json.RawMessage `json:"routes"`
			ToolPolicy struct {
				Tools map[string]struct {
					Effect string         `json:"effect"`
					Schema map[string]any `json:"schema"`
				} `json:"tools"`
			} `json:"tool_policy"`
		} `json:"tenants"`
	}
	if err := json.Unmarshal(raw, &pol); err != nil {
		t.Fatal(err)
	}
	def := pol.Tenants["default"]
	tool, ok := def.ToolPolicy.Tools[nlq.ToolName]
	if !ok || tool.Effect != "allow" {
		t.Fatalf("default tenant policy has no allowed %s tool", nlq.ToolName)
	}
	if _, ok := def.Routes["analytics"]; !ok {
		t.Error("default tenant policy has no analytics route")
	}
	delete(tool.Schema, "$comment")
	b, _ := json.Marshal(semantic.Default.ToolSchema())
	var want map[string]any
	_ = json.Unmarshal(b, &want)
	if !reflect.DeepEqual(tool.Schema, want) {
		t.Fatalf("services/ai-gateway/config/policy.dev.json report_query schema is out of date; replace it with:\n%s", b)
	}
}
