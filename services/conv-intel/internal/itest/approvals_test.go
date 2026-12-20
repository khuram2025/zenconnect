package itest

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// Copilot approvals (P2-11 with P3-04): an agent's action that needs a supervisor is filed, a supervisor
// approves (it runs for the agent with the supervisor's approval) or refuses, unanswered requests expire;
// one decision only, arguments kept only while waiting, every step audited.
func TestCopilotApprovals(t *testing.T) {
	startApprovalWait = 3 * time.Second
	defer func() { startApprovalWait = 0 }()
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
	e.acts.BaseURL = integ.URL

	feeder := e.token(a.id, "service:pbx", "tenant_admin")
	agent := e.token(a.id, a.users["1001"], "agent")
	supID := "0b0c0d0e-0000-4000-8000-0000000000aa"
	sup := e.token(a.id, supID, "supervisor")
	adminTok := e.token(a.id, "0b0c0d0e-0000-4000-8000-0000000000bb", "tenant_admin")
	base := "/api/v1/tenants/" + a.id
	callID := "p211-appr-1"
	if code, out := e.do("POST", base+"/conversations/"+callID+"/segments", feeder, map[string]any{"speaker": "customer", "text": "Please close case CS-OK",
		"lang": "en", "start_ms": 0, "end_ms": 2000, "conversation": map[string]any{"channel": "voice", "agent_extension": "1001", "queue_id": "support"}}); code != 201 {
		t.Fatalf("segment: %d %v", code, out)
	}
	runCase := func(status string) map[string]any {
		t.Helper()
		code, out := e.do("POST", base+"/conversations/"+callID+"/actions", agent, map[string]any{"tool": "update_case",
			"arguments": map[string]any{"case_id": "CS-OK", "status": status}})
		if code != 200 || out["status"] != "needs_approval" || !strings.Contains(out["reason"].(string), "Sent to a supervisor") ||
			out["summary"] != "Update case: waiting for approval" || out["approval"] == nil {
			t.Fatalf("agent update_case: %d %v", code, out)
		}
		return out["approval"].(map[string]any)
	}
	pending := func(tok, tid string) []any {
		t.Helper()
		code, out := e.do("GET", "/api/v1/tenants/"+tid+"/copilot/approvals", tok, nil)
		if code != 200 {
			t.Fatalf("list approvals: %d %v", code, out)
		}
		return out["items"].([]any)
	}
	decide := func(tok, id string, body map[string]any) (int, map[string]any) {
		t.Helper()
		return e.do("POST", base+"/copilot/approvals/"+id+"/decision", tok, body)
	}
	invokedN := func() int { mu.Lock(); defer mu.Unlock(); return len(invoked) }

	// 1. Filed: the supervisor sees what will run; agents and other companies do not.
	ap := runCase("resolved")
	items := pending(sup, a.id)
	if len(items) != 1 {
		t.Fatalf("pending: %v", items)
	}
	it := items[0].(map[string]any)
	if it["id"] != ap["id"] || it["requested_by"] != a.users["1001"] || it["call_id"] != callID || it["agent_extension"] != "1001" ||
		it["arguments"].(map[string]any)["case_id"] != "CS-OK" || toStrings(it["approver_roles"])[0] != "supervisor" {
		t.Fatalf("pending item: %v", it)
	}
	if code, _ := e.do("GET", base+"/copilot/approvals", agent, nil); code != 403 {
		t.Fatalf("agent listed approvals: %d", code)
	}
	if len(pending(e.token(b.id, "admin-b", "tenant_admin"), b.id)) != 0 {
		t.Fatal("another company sees the request")
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+b.id+"/copilot/approvals/"+ap["id"].(string)+"/decision", e.token(b.id, "sup-b", "supervisor"),
		map[string]any{"approved": true}); code != 404 {
		t.Fatalf("another company decided: %d", code)
	}
	// Only the roles the policy names decide (a company admin is not a supervisor here).
	if code, out := decide(adminTok, ap["id"].(string), map[string]any{"approved": true}); code != 403 || !strings.Contains(out["title"].(string), "Only a supervisor") {
		t.Fatalf("admin decided: %d %v", code, out)
	}
	if code, _ := decide(sup, ap["id"].(string), map[string]any{}); code != 422 {
		t.Fatalf("decision without approved: %d", code)
	}

	// 2. Approved: runs for the agent with the supervisor's approval, once.
	n0 := invokedN()
	code, out := decide(sup, ap["id"].(string), map[string]any{"approved": true})
	if code != 200 {
		t.Fatalf("approve: %d %v", code, out)
	}
	run := out["run"].(map[string]any)
	if out["approval"].(map[string]any)["status"] != "approved" || run["status"] != "succeeded" || run["summary"] != "Case CS-OK updated" ||
		run["by"] != a.users["1001"] || run["approved_by"] != supID || run["approval_id"] != ap["id"] || invokedN() != n0+1 {
		t.Fatalf("approved run: %v", out)
	}
	authzSeen.Lock()
	last := authzSeen.bodies[len(authzSeen.bodies)-1]
	authzSeen.Unlock()
	cx := last["context"].(map[string]any)
	if cx["on_behalf_of"].(map[string]any)["user_id"] != a.users["1001"] || cx["approvals"].([]any)[0].(map[string]any)["by"] != supID {
		t.Fatalf("binding check on approval: %v", last)
	}
	if code, _ := decide(sup, ap["id"].(string), map[string]any{"approved": false}); code != 409 {
		t.Fatalf("second decision: %d", code)
	}
	var argsNull bool
	if err := admin.QueryRow(ctx, `SELECT arguments IS NULL FROM insight_copilot_approvals WHERE id = $1`, ap["id"]).Scan(&argsNull); err != nil || !argsNull {
		t.Fatalf("arguments kept after the decision: %v", err)
	}
	if _, err := admin.Exec(ctx, `UPDATE insight_copilot_approvals SET note = 'x' WHERE id = $1`, ap["id"]); err == nil {
		t.Fatal("a decided request changed")
	}

	// 3. Refused with a note: nothing runs, the agent sees why.
	ap2 := runCase("open")
	n0 = invokedN()
	code, out = decide(sup, ap2["id"].(string), map[string]any{"approved": false, "note": "Customer is not verified"})
	run = out["run"].(map[string]any)
	if code != 200 || run["status"] != "refused" || !strings.Contains(run["reason"].(string), "A supervisor refused this") ||
		!strings.Contains(run["reason"].(string), "Customer is not verified") || invokedN() != n0 {
		t.Fatalf("refuse: %d %v", code, out)
	}

	// 4. Expired: nobody answered in time, nothing runs.
	ap3 := runCase("resolved")
	time.Sleep(3200 * time.Millisecond)
	if items := pending(sup, a.id); len(items) != 0 {
		t.Fatalf("expired request still pending: %v", items)
	}
	if code, _ := decide(sup, ap3["id"].(string), map[string]any{"approved": true}); code != 409 {
		t.Fatalf("decided an expired request: %d", code)
	}
	_, list := e.do("GET", base+"/conversations/"+callID+"/actions", agent, nil)
	var statuses, apStatuses []string
	for _, r := range list["runs"].([]any) {
		statuses = append(statuses, r.(map[string]any)["status"].(string))
	}
	for _, r := range list["approvals"].([]any) {
		rm := r.(map[string]any)
		apStatuses = append(apStatuses, rm["status"].(string))
		if rm["arguments"] != nil || rm["copilot_action_id"] == nil {
			t.Fatalf("approval in the agent's list: %v", rm)
		}
	}
	if strings.Join(statuses, ",") != "needs_approval,succeeded,needs_approval,refused,needs_approval,refused" ||
		strings.Join(apStatuses, ",") != "approved,refused,expired" {
		t.Fatalf("runs %v approvals %v", statuses, apStatuses)
	}
	last6 := list["runs"].([]any)[5].(map[string]any)
	if !strings.Contains(last6["reason"].(string), "Nobody approved this in time") {
		t.Fatalf("expired run: %v", last6)
	}

	// 5. Audit: every step, the decider as actor, no arguments.
	rows, err := admin.Query(ctx, `SELECT action, coalesce(actor_user_id::text, ''), detail::text FROM audit_log
		WHERE tenant_id = $1 AND action LIKE 'copilot.approval.%' ORDER BY id`, a.id)
	if err != nil {
		t.Fatal(err)
	}
	var acts []string
	for rows.Next() {
		var act, actor, detail string
		if err := rows.Scan(&act, &actor, &detail); err != nil {
			t.Fatal(err)
		}
		acts = append(acts, act)
		if strings.Contains(detail, "CS-OK") || (act == "copilot.approval.approved" && actor != supID) {
			t.Fatalf("audit row %s %s %s", act, actor, detail)
		}
	}
	if strings.Join(acts, ",") != "copilot.approval.requested,copilot.approval.approved,copilot.approval.requested,copilot.approval.refused,copilot.approval.requested,copilot.approval.expired" {
		t.Fatalf("audit: %v", acts)
	}

	// 6. Live events for the supervisor card and the agent.
	want := map[string]bool{"approval_requested": false, "approval_decided": false, "approval_expired": false}
	deadline := time.After(3 * time.Second)
	for !want["approval_requested"] || !want["approval_decided"] || !want["approval_expired"] {
		select {
		case m := <-e.events:
			for k := range want {
				if strings.HasSuffix(m.Subject, ".insight."+k) {
					want[k] = true
					if strings.Contains(string(m.Data), "CS-OK\"") && k == "approval_requested" {
						t.Fatalf("arguments in the event: %s", m.Data)
					}
				}
			}
		case <-deadline:
			t.Fatalf("events: %v", want)
		}
	}
}
