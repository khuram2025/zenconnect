package server

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// P2-19: usage in Postgres survives a restart, daily budgets stop the AI and
// send the work to people, the console reads cost by agent / feature / model.
func TestDurableUsageAndBudgets(t *testing.T) {
	h := newSettingsHarness(t)
	ctx := context.Background()
	store := settings.UsageStore{Store: h.s.Settings.Store}
	var hits []meter.Hit
	h.s.Meter.UseStore(store, func(_ string, x meter.Hit) { hits = append(hits, x) }, func(w string, err error) { t.Logf("%s: %v", w, err) })
	h.s.Meter.SetBudgetTTL(0)
	base := "/api/v1/tenants/" + tenantA + "/ai"
	voice := h.token(map[string]any{"sub": "service:voice-agent"})
	sup := h.token(map[string]any{"sub": "user:9", "roles": []string{"supervisor"}})
	chat := func(conv, agent string) (*http.Response, map[string]any) {
		return h.do("POST", base+"/chat", voice, map[string]any{"conversation_id": conv, "route": "voice-fast",
			"context": map[string]any{"agent_id": agent}, "messages": []map[string]any{{"role": "user", "content": "hi"}}})
	}

	// Each turn costs $10 on the cloud mock (10 input tokens at $1 each).
	for i, a := range []string{"noor", "noor", "sami", "BAD ID"} {
		resp, b := chat("conv-"+string(rune('a'+i)), a)
		want(t, "chat", resp, b, 200)
	}
	if err := h.s.Meter.Flush(ctx); err != nil {
		t.Fatal(err)
	}

	// A restarted gateway (new meter, same database) knows the month and today.
	h.s.Meter = meter.New(h.s.Cfg.Pricing)
	h.s.Meter.UseStore(store, func(_ string, x meter.Hit) { hits = append(hits, x) }, nil)
	h.s.Meter.SetBudgetTTL(0)
	resp, u := h.do("GET", base+"/usage", sup, nil)
	want(t, "usage", resp, u, 200)
	today := u["today"].(map[string]any)
	if u["cost_usd"].(float64) != 40 || u["requests"].(float64) != 4 || today["cost_usd"].(float64) != 40 || u["durable"] != true {
		t.Fatalf("usage after restart: %v", u)
	}
	byAgent := today["by_agent"].(map[string]any)
	if byAgent["noor"].(float64) != 20 || byAgent["sami"].(float64) != 10 || byAgent[""].(float64) != 10 {
		t.Fatalf("by agent: %v", byAgent)
	}
	if today["by_feature"].(map[string]any)["voice_agent"].(float64) != 40 {
		t.Fatalf("by feature: %v", today["by_feature"])
	}

	// Budgets: company admins only, validated.
	admin := h.tenantAdmin()
	resp, b := h.do("PUT", base+"/budgets", sup, map[string]any{"budgets": []any{}})
	want(t, "supervisor cannot set budgets", resp, b, 403)
	resp, b = h.do("PUT", base+"/budgets", admin, map[string]any{"budgets": []any{
		map[string]any{"scope": "agent", "scope_id": "Not An Id", "daily_usd": 5},
		map[string]any{"scope": "feature", "scope_id": "nope", "daily_usd": 0},
	}})
	want(t, "invalid budgets", resp, b, 422)
	if errs := b["errors"].([]any); len(errs) != 3 {
		t.Fatalf("errors: %v", errs)
	}
	resp, b = h.do("PUT", base+"/budgets", admin, map[string]any{"budgets": []any{
		map[string]any{"scope": "company", "daily_usd": 100, "action": "stop", "warn_pct": 80},
		map[string]any{"scope": "agent", "scope_id": "noor", "daily_usd": 30, "action": "stop", "warn_pct": 50},
		map[string]any{"scope": "feature", "scope_id": "copilot", "daily_usd": 1, "action": "warn"},
	}})
	want(t, "save budgets", resp, b, 200)
	if bs := b["budgets"].([]any); len(bs) != 3 || bs[1].(map[string]any)["state"] != "warning" {
		t.Fatalf("budgets: %v", b)
	}

	// Noor reaches its $30: the next turn is refused with a human-queue fallback, Sami keeps going.
	resp, b = chat("conv-e", "noor")
	want(t, "noor's last turn", resp, b, 200)
	resp, b = chat("conv-f", "noor")
	want(t, "noor stopped", resp, b, 429)
	if b["code"] != "daily_budget_exceeded" || b["fallback"].(map[string]any)["action"] != "human_queue" || b["budget"].(map[string]any)["scope_id"] != "noor" {
		t.Fatalf("stop: %v", b)
	}
	resp, b = chat("conv-g", "sami")
	want(t, "sami still runs", resp, b, 200)

	// The features answer stays on until the company budget is used up.
	resp, f := h.do("GET", base+"/features", voice, nil)
	want(t, "features", resp, f, 200)
	if f["budget_stopped"] != nil {
		t.Fatalf("company not stopped yet: %v", f)
	}
	for i := 0; i < 4; i++ { // 60 -> 100
		chat("conv-h"+string(rune('a'+i)), "sami")
	}
	resp, b = chat("conv-i", "sami")
	want(t, "company stopped", resp, b, 429)
	resp, f = h.do("GET", base+"/features", voice, nil)
	want(t, "features", resp, f, 200)
	if f["budget_stopped"] == nil {
		t.Fatalf("budget_stopped missing: %v", f)
	}
	for _, x := range f["features"].([]any) {
		if s := x.(map[string]any); s["enabled"] != false || s["off_by"] != "budget" {
			t.Fatalf("feature should be off by budget: %v", s)
		}
	}
	kinds := map[string]int{}
	for _, x := range hits {
		kinds[x.Budget.Scope+"/"+x.Kind]++
	}
	if kinds["agent/stopped"] != 1 || kinds["company/warning"] != 1 || kinds["company/stopped"] != 1 {
		t.Fatalf("hits: %v", kinds)
	}
	_ = h.s.Meter.Flush(ctx)

	// Reports: by agent and as CSV for invoice checks.
	resp, rep := h.do("GET", base+"/usage/report?group=agent", sup, nil)
	want(t, "report", resp, rep, 200)
	if rep["total"].(map[string]any)["cost_usd"].(float64) != 100 || len(rep["items"].([]any)) != 3 {
		t.Fatalf("report: %v", rep)
	}
	resp, _ = h.do("GET", base+"/usage/report?group=nope", sup, nil)
	if resp.StatusCode != 400 {
		t.Fatalf("bad group: %d", resp.StatusCode)
	}
	req, _ := http.NewRequest("GET", h.srv.URL+base+"/usage/report?group=model&format=csv", nil)
	req.Header.Set("Authorization", "Bearer "+sup)
	cr, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	csvBody, _ := io.ReadAll(cr.Body)
	cr.Body.Close()
	if !strings.Contains(cr.Header.Get("Content-Type"), "text/csv") || !strings.Contains(string(csvBody), ",cloud,m,10,0,100,") {
		t.Fatalf("csv: %s", csvBody)
	}

	// Per-conversation usage (evaluation runs ask for a test call's cost).
	resp, cu := h.do("GET", base+"/usage/conversations?prefix=conv-h", sup, nil)
	want(t, "conversations", resp, cu, 200)
	if cu["conversations"].(float64) != 4 || cu["cost_usd"].(float64) != 40 {
		t.Fatalf("conversation usage: %v", cu)
	}

	// Row-level security: tenant B's transaction sees none of A's rows, and zen_app cannot delete usage.
	var n int
	if err := h.s.Settings.Store.Tx(ctx, settings.Scope{TenantID: tenantB}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT count(*) FROM ai_usage_daily").Scan(&n)
	}); err != nil || n != 0 {
		t.Fatalf("tenant B sees %d rows (%v)", n, err)
	}
	err = h.s.Settings.Store.Tx(ctx, settings.Scope{TenantID: tenantA}, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "DELETE FROM ai_usage_daily")
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("zen_app delete: %v", err)
	}
	if err := h.s.Settings.Store.Tx(ctx, settings.Scope{TenantID: tenantA}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT count(*) FROM ai_budget_hits").Scan(&n)
	}); err != nil || n != 3 {
		t.Fatalf("budget hits rows %d (%v)", n, err)
	}
}
