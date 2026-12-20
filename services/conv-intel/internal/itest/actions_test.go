package itest

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// authzSeen records the context of every binding check, so the test can check on_behalf_of.
var authzSeen = struct {
	sync.Mutex
	bodies []map[string]any
}{}

// fakeAuthorize answers POST .../ai/tool_authorizations like the AI gateway with a small fixed policy:
// get_record allow, create_ticket confirm, update_case approve (supervisor), anything else deny.
func fakeAuthorize(w http.ResponseWriter, body []byte) {
	var req struct {
		ConversationID string `json:"conversation_id"`
		ToolCall       struct {
			ID        string          `json:"id"`
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"tool_call"`
		Context struct {
			CallerConfirmed bool `json:"caller_confirmed"`
			Approvals       []struct {
				Role string `json:"role"`
				By   string `json:"by"`
			} `json:"approvals"`
			OnBehalfOf map[string]any `json:"on_behalf_of"`
		} `json:"context"`
	}
	_ = json.Unmarshal(body, &req)
	var raw map[string]any
	_ = json.Unmarshal(body, &raw)
	authzSeen.Lock()
	authzSeen.bodies = append(authzSeen.bodies, raw)
	authzSeen.Unlock()
	d := map[string]any{"tool": req.ToolCall.Name, "arguments": req.ToolCall.Arguments, "reasons": []string{}}
	switch req.ToolCall.Name {
	case "get_record":
		d["decision"], d["required_effect"] = "allow", "allow"
	case "create_ticket":
		d["required_effect"] = "confirm"
		d["decision"] = "needs_confirmation"
		d["reasons"] = []string{"this tool needs the caller's confirmation"}
		if req.Context.CallerConfirmed {
			d["decision"] = "allow"
		}
	case "update_case":
		d["required_effect"], d["approver_roles"] = "approve", []string{"supervisor"}
		d["decision"], d["reasons"] = "needs_approval", []string{"case changes need a supervisor"}
		for _, a := range req.Context.Approvals {
			if a.Role == "supervisor" && a.By != "" {
				d["decision"] = "allow"
			}
		}
	default:
		d["decision"], d["required_effect"], d["reasons"] = "deny", "deny", []string{"This company has not allowed the copilot to use " + req.ToolCall.Name}
	}
	out := map[string]any{"id": "authz-1", "conversation_id": req.ConversationID, "policy": d}
	if d["decision"] == "allow" {
		out["grant"], out["grant_id"] = "grant-"+req.ToolCall.Name, "g-"+req.ToolCall.ID
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

// fakeIntegrations is the action catalogue and invoke endpoint of services/integrations.
func fakeIntegrations(t *testing.T, invoked *[]map[string]any, mu *sync.Mutex) *httptest.Server {
	cat := `{"items":[
	 {"name":"get_record","description":"Read one booking, case or order by its id.","kind":"read","risk":"low","default_effect":"allow",
	  "input_schema":{"type":"object","additionalProperties":false,"required":["object","id"],"properties":{"object":{"enum":["booking","case","order"]},"id":{"type":"string","pattern":"^[A-Za-z0-9-]{1,40}$"}}}},
	 {"name":"create_ticket","description":"Open a support ticket.","kind":"write","risk":"medium","default_effect":"confirm",
	  "input_schema":{"type":"object","additionalProperties":false,"required":["subject"],"properties":{"subject":{"type":"string","minLength":3,"maxLength":120},"priority":{"enum":["normal","high"]}}}},
	 {"name":"update_case","description":"Change a case.","kind":"write","risk":"medium","default_effect":"confirm",
	  "input_schema":{"type":"object","additionalProperties":false,"required":["case_id"],"properties":{"case_id":{"type":"string"},"status":{"enum":["open","resolved"]}}}},
	 {"name":"create_booking","description":"Book.","kind":"write","risk":"medium","default_effect":"confirm",
	  "input_schema":{"type":"object","properties":{"service":{"type":"string"}}}}]}`
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer svc" {
			w.WriteHeader(401)
			return
		}
		if r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/integrations/tools") {
			_, _ = io.WriteString(w, cat)
			return
		}
		tool := strings.TrimSuffix(r.URL.Path[strings.Index(r.URL.Path, "/tools/")+7:], "/invoke")
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		mu.Lock()
		*invoked = append(*invoked, in)
		mu.Unlock()
		if in["grant"] != "grant-"+tool {
			w.WriteHeader(403)
			_, _ = io.WriteString(w, `{"status":403,"code":"grant_invalid","title":"The action grant does not allow this call"}`)
			return
		}
		args, _ := in["arguments"].(map[string]any)
		switch tool {
		case "get_record":
			if args["id"] == "ORD-404" {
				_, _ = io.WriteString(w, `{"result":{"found":false,"object":"order","id":"ORD-404"}}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"found": true, "record": map[string]any{
				"object": args["object"], "id": args["id"], "fields": map[string]any{"status": "shipped"}}}})
		case "create_ticket":
			_, _ = io.WriteString(w, `{"result":{"ticket_id":"T-1001","created":true},"run_id":"0193d2a8-0000-7000-8000-000000000001","grant_id":"g"}`)
		case "update_case":
			if args["case_id"] == "CS-OK" {
				_, _ = io.WriteString(w, `{"result":{"case_id":"CS-OK","updated":true},"run_id":"0193d2a8-0000-7000-8000-000000000002","grant_id":"g"}`)
				return
			}
			w.WriteHeader(502)
			_, _ = io.WriteString(w, `{"status":502,"code":"upstream_error","title":"The connected system did not complete the action","detail":"timeout"}`)
		}
	}))
}

// Copilot actions (P2-11): proposals only from the catalogue, Run under the agent's permission with the
// gateway's grant, a recorded and audited outcome for every decision, failures with a reason and no run.
func TestCopilotActions(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	e := start(t, a.id, db.AppURL, t.TempDir())
	var mu sync.Mutex
	var invoked []map[string]any
	integ := fakeIntegrations(t, &invoked, &mu)
	defer integ.Close()

	feeder := e.token(a.id, "service:pbx", "tenant_admin")
	agent := e.token(a.id, a.users["1001"], "agent")
	other := e.token(a.id, a.users["1002"], "agent")
	sup := e.token(a.id, "0b0c0d0e-0000-4000-8000-0000000000aa", "supervisor")
	base := "/api/v1/tenants/" + a.id + "/conversations/"
	callID := "p211-call-1"
	say := func(i int, speaker, text string) {
		t.Helper()
		body := map[string]any{"speaker": speaker, "text": text, "lang": "en", "start_ms": i * 3000, "end_ms": i*3000 + 2500}
		if i == 0 {
			body["conversation"] = map[string]any{"channel": "voice", "agent_extension": "1001", "queue_id": "support", "direction": "inbound"}
		}
		if code, out := e.do("POST", base+callID+"/segments", feeder, body); code != 201 {
			t.Fatalf("segment %d: %d %v", i, code, out)
		}
	}

	// Without an integrations service: no catalogue, Run is unavailable, and nothing is proposed.
	say(0, "customer", "Hi, where is my order number ORD-10042?")
	code, list := e.do("GET", base+callID+"/actions", agent, nil)
	if code != 200 || list["available"] != false || len(list["proposals"].([]any)) != 0 {
		t.Fatalf("no integrations: %d %v", code, list)
	}
	if code, _ := e.do("POST", base+callID+"/actions", agent, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "1"}}); code != 503 {
		t.Fatalf("run without integrations: %d", code)
	}

	e.acts.BaseURL = integ.URL
	say(1, "agent", "Let me check that for you.")
	say(2, "customer", "It's order ORD-10042, and I want to make a complaint, the router is still broken")
	deadline := time.Now().Add(5 * time.Second)
	var proposals []any
	for time.Now().Before(deadline) {
		_, list = e.do("GET", base+callID+"/actions", agent, nil)
		if proposals = list["proposals"].([]any); len(proposals) >= 2 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if list["available"] != true || len(list["catalogue"].([]any)) != 4 || len(proposals) != 2 {
		t.Fatalf("catalogue and proposals: %v", list)
	}
	var orderProp, ticketProp map[string]any
	for _, p := range proposals {
		pm := p.(map[string]any)
		act := pm["action"].(map[string]any)
		switch act["tool"] {
		case "get_record":
			orderProp = pm
			if args := act["arguments"].(map[string]any); args["id"] != "ORD-10042" || args["object"] != "order" || pm["title"] != "Look up order ORD-10042" {
				t.Fatalf("order proposal: %v", pm)
			}
		case "create_ticket":
			ticketProp = pm
		}
	}
	if orderProp == nil || ticketProp == nil {
		t.Fatalf("proposals: %v", proposals)
	}

	run := func(tok string, body map[string]any) (int, map[string]any) {
		t.Helper()
		return e.do("POST", base+callID+"/actions", tok, body)
	}
	// Read action from the proposal: allowed, runs, chip text, run under the agent.
	code, out := run(agent, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "ORD-10042"}, "suggestion_id": orderProp["id"]})
	if code != 200 || out["status"] != "succeeded" || out["summary"] != "Order ORD-10042: shipped" || out["reason"] != nil || out["suggestion_id"] != orderProp["id"] {
		t.Fatalf("get_record: %d %v", code, out)
	}
	authzSeen.Lock()
	last := authzSeen.bodies[len(authzSeen.bodies)-1]
	authzSeen.Unlock()
	obo := last["context"].(map[string]any)["on_behalf_of"].(map[string]any)
	if obo["user_id"] != a.users["1001"] || !slices.Equal(toStrings(obo["roles"]), []string{"agent"}) || last["conversation_id"] != callID {
		t.Fatalf("binding check context: %v", last)
	}
	// Not found is a successful read with its own chip.
	if _, out = run(agent, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "ORD-404"}}); out["summary"] != "No order ORD-404 found" {
		t.Fatalf("not found: %v", out)
	}

	// Write action needing the customer's agreement: refused until ticked, nothing invoked.
	mu.Lock()
	before := len(invoked)
	mu.Unlock()
	tick := map[string]any{"tool": "create_ticket", "arguments": map[string]any{"subject": "Router still broken", "priority": "normal"}, "suggestion_id": ticketProp["id"]}
	if code, out = run(agent, tick); code != 200 || out["status"] != "needs_confirmation" || !strings.Contains(out["reason"].(string), "Customer agreed") {
		t.Fatalf("unconfirmed ticket: %d %v", code, out)
	}
	mu.Lock()
	if len(invoked) != before {
		t.Fatal("an unconfirmed write was invoked")
	}
	mu.Unlock()
	tick["customer_confirmed"] = true
	if code, out = run(agent, tick); code != 200 || out["status"] != "succeeded" || out["summary"] != "Ticket T-1001 opened" || out["run_id"] == nil {
		t.Fatalf("confirmed ticket: %d %v", code, out)
	}
	mu.Lock()
	inv := invoked[len(invoked)-1]
	mu.Unlock()
	if inv["grant"] != "grant-create_ticket" || inv["conversation_id"] != callID || !strings.HasPrefix(inv["tool_call_id"].(string), "copilot-") {
		t.Fatalf("invoke body: %v", inv)
	}

	// Approval: an agent cannot, a supervisor's own Run counts; the system then fails: reason, no change.
	caseRun := map[string]any{"tool": "update_case", "arguments": map[string]any{"case_id": "CS-1", "status": "resolved"}}
	if _, out = run(agent, caseRun); out["status"] != "needs_approval" || !strings.Contains(out["reason"].(string), "Only a supervisor") {
		t.Fatalf("agent update_case: %v", out)
	}
	if code, out = run(sup, caseRun); code != 200 || out["status"] != "failed" || !strings.Contains(out["reason"].(string), "did not complete") || out["run_id"] != nil {
		t.Fatalf("supervisor update_case: %d %v", code, out)
	}
	// Denied by policy.
	if _, out = run(agent, map[string]any{"tool": "create_booking", "arguments": map[string]any{"service": "Visit"}}); out["status"] != "refused" || !strings.Contains(out["reason"].(string), "not allowed") {
		t.Fatalf("booking: %v", out)
	}

	// Form errors: not in the catalogue, bad fields, a proposal of another action; nothing recorded.
	if code, _ = run(agent, map[string]any{"tool": "issue_refund", "arguments": map[string]any{"amount": 5}}); code != 422 {
		t.Fatalf("not in catalogue: %d", code)
	}
	if code, out = run(agent, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "car", "id": "x y", "extra": 1}}); code != 422 ||
		!strings.Contains(out["detail"].(string), "object: not one of the allowed values") || !strings.Contains(out["detail"].(string), "extra: not a field") ||
		!strings.Contains(out["detail"].(string), "id: not in the expected format") {
		t.Fatalf("bad fields: %d %v", code, out)
	}
	if code, _ = run(agent, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "1"}, "suggestion_id": ticketProp["id"]}); code != 422 {
		t.Fatalf("proposal of another action: %d", code)
	}

	// Who may run: services never; another agent does not see the call; another company neither.
	if code, _ = run(feeder, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "1"}}); code != 403 {
		t.Fatalf("service ran an action: %d", code)
	}
	if code, _ = run(other, map[string]any{"tool": "get_record", "arguments": map[string]any{"object": "order", "id": "1"}}); code != 404 {
		t.Fatalf("other agent: %d", code)
	}
	if code, _ = e.do("GET", "/api/v1/tenants/"+b.id+"/conversations/"+callID+"/actions", e.token(b.id, "admin-b", "tenant_admin"), nil); code != 404 {
		t.Fatalf("other company: %d", code)
	}

	// Recorded once each, oldest first; audited with the person as actor.
	_, list = e.do("GET", base+callID+"/actions", agent, nil)
	var statuses []string
	for _, r := range list["runs"].([]any) {
		statuses = append(statuses, r.(map[string]any)["status"].(string))
	}
	if strings.Join(statuses, ",") != "succeeded,succeeded,needs_confirmation,succeeded,needs_approval,failed,refused" {
		t.Fatalf("runs: %v", statuses)
	}
	var n int
	var actor, detail string
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE tenant_id = $1 AND action LIKE 'copilot.action.%'`, a.id).Scan(&n); err != nil || n != 7 {
		t.Fatalf("audit rows %d %v", n, err)
	}
	if err := admin.QueryRow(ctx, `SELECT actor_user_id::text, detail::text FROM audit_log WHERE tenant_id = $1 AND action = 'copilot.action.succeeded'
		AND detail->>'tool' = 'create_ticket'`, a.id).Scan(&actor, &detail); err != nil || actor != a.users["1001"] ||
		!strings.Contains(detail, `"run_id": "0193d2a8-0000-7000-8000-000000000001"`) || strings.Contains(detail, "Router still broken") {
		t.Fatalf("audit: %s %s %v", actor, detail, err)
	}
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM insight_copilot_actions WHERE tenant_id = $1`, b.id).Scan(&n); err != nil || n != 0 {
		t.Fatalf("other company rows %d", n)
	}
	// Live event for the transcript chip.
	got := false
	for !got {
		select {
		case m := <-e.events:
			if strings.HasSuffix(m.Subject, ".insight.action_run") && strings.Contains(string(m.Data), `"Ticket T-1001 opened"`) {
				got = true
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no action_run event for the ticket")
		}
	}
}

func toStrings(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}
