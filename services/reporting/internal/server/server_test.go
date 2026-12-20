package server_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/auth"
	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/schedule"
	"github.com/khuram2025/zenconnect/services/reporting/internal/server"
)

type mailed struct {
	to   []string
	subj string
	att  *schedule.File
}

type fakeMailer struct {
	mu   sync.Mutex
	sent []mailed
}

func (m *fakeMailer) Send(_ context.Context, to []string, subject, _ string, att *schedule.File) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sent = append(m.sent, mailed{to, subject, att})
	return nil
}

type fakeGW struct{ token, req string }

func (g *fakeGW) Chat(_ context.Context, _, token string, req nlq.ChatRequest) (*nlq.ChatResponse, error) {
	g.token = token
	b, _ := json.Marshal(req)
	g.req = string(b)
	args := json.RawMessage(`{"metrics":["offered","service_level_pct"],"dimensions":["queue"],"period":{"preset":"last_7_days"}}`)
	return &nlq.ChatResponse{StopReason: "tool_use", Provider: "mock-local", Model: "mock",
		ToolCalls: []nlq.ToolCall{{ID: "c1", Name: nlq.ToolName, Arguments: args, Policy: &nlq.Decision{Decision: "allow", Arguments: args}}}}, nil
}

type env struct {
	t    *testing.T
	f    *fixture.F
	srv  *httptest.Server
	priv ed25519.PrivateKey
	mail *fakeMailer
	gw   *fakeGW
}

func setup(t *testing.T) *env {
	f := fixture.Seed(t, 7)
	pub, priv, _ := ed25519.GenerateKey(nil)
	e := &env{t: t, f: f, priv: priv, mail: &fakeMailer{}, gw: &fakeGW{}}
	runner := &schedule.Runner{Engine: f.Eng, Store: f.St, Mailer: e.mail, Log: f.Log, Now: f.Eng.Now}
	s := &server.Server{Store: f.St, Engine: f.Eng, Runner: runner, Log: f.Log, Now: f.Eng.Now,
		Asker:    &nlq.Asker{Engine: f.Eng, Store: f.St, GW: e.gw, Log: f.Log},
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k1": pub}, Issuer: "zenconnect", Audience: "reporting"}}
	e.srv = httptest.NewServer(s.Handler())
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) token(sub, tid string, roles ...string) string {
	now := time.Now()
	tok, err := auth.Mint(e.priv, "k1", map[string]any{"iss": "zenconnect", "aud": "reporting", "sub": sub, "tid": tid,
		"roles": roles, "iat": now.Unix(), "exp": now.Add(4 * time.Minute).Unix()})
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

type resp struct {
	status int
	header http.Header
	body   []byte
}

func (r resp) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(r.body, &m); err != nil {
		t.Fatalf("not JSON (%d): %s", r.status, r.body)
	}
	return m
}

func (e *env) do(method, path, tok string, body any, hdr ...string) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		if s, ok := body.(string); ok {
			rd = strings.NewReader(s)
		} else {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, res.Header, b}
}

func (e *env) want(r resp, status int) resp {
	e.t.Helper()
	if r.status != status {
		e.t.Fatalf("status %d, want %d: %s", r.status, status, r.body)
	}
	return r
}

func TestAccessControl(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	sup := e.token("sup-1", e.f.Tenant, "supervisor")
	e.want(e.do("GET", base+"/catalog", "", nil), 401)
	e.want(e.do("GET", base+"/catalog", "garbage", nil), 401)
	e.want(e.do("GET", base+"/catalog", e.token("agent-1", e.f.Tenant, "agent"), nil), 403)
	e.want(e.do("GET", "/api/v1/tenants/"+e.f.Other+"/reporting/catalog", sup, nil), 403)
	e.want(e.do("GET", base+"/saved/not-a-uuid", sup, nil), 404)
	e.want(e.do("PUT", base+"/settings", sup, map[string]any{"time_zone": "UTC", "week_start": 1, "retention_days": 400}), 403)
	e.want(e.do("GET", "/api/v1/reporting/ingest", sup, nil), 403)
	e.want(e.do("GET", "/api/v1/reporting/ingest", e.token("root", "", "platform_admin"), nil), 200)
	// A platform admin may read any tenant.
	e.want(e.do("GET", base+"/catalog", e.token("root", "", "platform_admin"), nil), 200)
}

func TestStandardReportsAndExports(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	sup := e.token("sup-1", e.f.Tenant, "supervisor")

	cat := e.want(e.do("GET", base+"/catalog", sup, nil), 200).json(t)
	if len(cat["metrics"].([]any)) < 40 || cat["analytics_enabled"] != true {
		t.Fatalf("catalog: %v", cat["analytics_enabled"])
	}
	list := e.want(e.do("GET", base+"/standard", sup, nil), 200).json(t)
	if len(list["items"].([]any)) < 10 {
		t.Fatal("standard reports missing")
	}

	r := e.want(e.do("GET", base+"/standard/queue_performance?preset=last_week&filter.queue=sales", sup, nil), 200).json(t)
	rows := r["result"].(map[string]any)["rows"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["queue"] != "Sales" {
		t.Fatalf("filtered rows: %v", rows)
	}
	// Bad input is a 422 problem with field errors.
	p := e.want(e.do("GET", base+"/standard/queue_performance?preset=someday", sup, nil), 422).json(t)
	if p["code"] != "invalid" || len(p["errors"].([]any)) == 0 {
		t.Fatalf("problem: %v", p)
	}
	e.want(e.do("GET", base+"/standard/nope", sup, nil), 404)

	csv := e.want(e.do("GET", base+"/standard/queue_performance?preset=last_week&format=csv", sup, nil), 200)
	if !bytes.HasPrefix(csv.body, []byte("\xEF\xBB\xBF")) || !strings.Contains(csv.header.Get("Content-Disposition"), ".csv") ||
		!strings.Contains(string(csv.body), "Sales") || !strings.Contains(string(csv.body), "Total") {
		t.Fatalf("csv: %s %q", csv.header, csv.body)
	}
	xlsx := e.want(e.do("GET", base+"/standard/agent_performance?preset=last_week&format=xlsx", sup, nil), 200)
	if !bytes.HasPrefix(xlsx.body, []byte("PK")) {
		t.Fatal("xlsx is not a zip")
	}

	// Call detail pages with a cursor and never repeats a record.
	seen := map[string]bool{}
	path := base + "/standard/contact_detail?preset=last_week&limit=25"
	pages := 0
	for path != "" && pages < 100 {
		pg := e.want(e.do("GET", path, sup, nil), 200).json(t)
		for _, it := range pg["items"].([]any) {
			id := it.(map[string]any)["contact_id"].(string) + it.(map[string]any)["queue"].(string)
			if seen[id] {
				t.Fatalf("record %s on two pages", id)
			}
			seen[id] = true
		}
		path = ""
		if nc, ok := pg["next_cursor"].(string); ok {
			path = base + "/standard/contact_detail?preset=last_week&limit=25&cursor=" + nc
		}
		pages++
	}
	if pages < 2 || len(seen) != len(e.f.Res.Truth.Legs) {
		t.Fatalf("paged %d pages, %d records; want %d", pages, len(seen), len(e.f.Res.Truth.Legs))
	}

	// Builder query.
	q := e.want(e.do("POST", base+"/query", sup, `{"metrics":["offered","abandon_rate_pct"],"dimensions":["day"],"period":{"preset":"last_week"}}`), 200).json(t)
	if len(q["rows"].([]any)) != 7 || q["chart"] == nil {
		t.Fatalf("builder: %v", q["rows"])
	}
	e.want(e.do("POST", base+"/query", sup, `{"metrics":["offered"],"period":{"preset":"last_week"},"sql":"SELECT 1"}`), 422)
	e.want(e.do("POST", base+"/query?format=csv", sup, `{"metrics":["offered"],"dimensions":["queue"],"period":{"preset":"last_week"}}`), 200)
}

func TestSavedReportsAndDashboards(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	alice := e.token("sup-alice", e.f.Tenant, "supervisor")
	bob := e.token("sup-bob", e.f.Tenant, "supervisor")
	admin := e.token("admin-1", e.f.Tenant, "tenant_admin")

	spec := map[string]any{"metrics": []string{"offered", "service_level_pct"}, "dimensions": []string{"queue"}, "period": map[string]string{"preset": "last_week"}}
	e.want(e.do("POST", base+"/saved", alice, map[string]any{"name": "Bad", "query": map[string]any{"metrics": []string{"nope"}}}), 422)
	sv := e.want(e.do("POST", base+"/saved", alice, map[string]any{"name": "My SL", "query": spec}), 201).json(t)
	id := sv["id"].(string)
	if sv["visibility"] != "private" {
		t.Fatalf("default visibility %v", sv["visibility"])
	}
	e.want(e.do("GET", base+"/saved/"+id, bob, nil), 404)
	e.want(e.do("POST", base+"/saved", alice, map[string]any{"name": "My SL", "query": spec}), 409)
	run := e.want(e.do("GET", base+"/saved/"+id+"/run?preset=last_7_days", alice, nil), 200).json(t)
	if run["result"].(map[string]any)["period"].(map[string]any)["label"] == "" {
		t.Fatal("no period")
	}
	e.want(e.do("PUT", base+"/saved/"+id, alice, map[string]any{"name": "Team SL", "query": spec, "visibility": "tenant"}), 200)
	e.want(e.do("GET", base+"/saved/"+id, bob, nil), 200)
	e.want(e.do("PUT", base+"/saved/"+id, bob, map[string]any{"name": "Mine now", "query": spec, "visibility": "tenant"}), 404)
	e.want(e.do("DELETE", base+"/saved/"+id, bob, nil), 404)
	e.want(e.do("DELETE", base+"/saved/"+id, admin, nil), 204)

	d := e.want(e.do("GET", base+"/dashboards/contact_center?preset=last_week", alice, nil), 200).json(t)
	for _, w := range d["widgets"].([]any) {
		if msg, _ := w.(map[string]any)["error"].(string); msg != "" {
			t.Errorf("widget %v: %s", w.(map[string]any)["key"], msg)
		}
	}
	widgets := []map[string]any{{"key": "sl", "title": "SL", "viz": "kpi", "width": 3, "query": map[string]any{"metrics": []string{"service_level_pct"}}}}
	cd := e.want(e.do("POST", base+"/dashboards", alice, map[string]any{"name": "Mine", "widgets": widgets}), 201).json(t)
	got := e.want(e.do("GET", base+"/dashboards/"+cd["id"].(string)+"?preset=last_week", alice, nil), 200).json(t)
	ws := got["widgets"].([]any)
	if len(ws) != 1 || ws[0].(map[string]any)["result"] == nil {
		t.Fatalf("custom dashboard: %s", got)
	}
	e.want(e.do("POST", base+"/dashboards", alice, map[string]any{"name": "Bad", "widgets": []map[string]any{{"key": "x", "viz": "pie"}}}), 422)
}

func TestSchedulesExportsAndSettings(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	sup := e.token("sup-1", e.f.Tenant, "supervisor")
	admin := e.token("admin-1", e.f.Tenant, "tenant_admin")

	sched := map[string]any{"name": "Daily queues", "report": map[string]any{"standard": "queue_performance"}, "period": "yesterday",
		"format": "xlsx", "frequency": "daily", "at_time": "07:00", "time_zone": "Asia/Dubai", "recipients": []string{"boss@acme.example"}}
	p := e.want(e.do("POST", base+"/schedules", sup, sched), 422).json(t)
	if !strings.Contains(string(mustJSON(p["errors"])), "boss@acme.example") {
		t.Fatalf("recipient error: %v", p)
	}
	e.want(e.do("PUT", base+"/settings", admin, map[string]any{"time_zone": "Asia/Dubai", "week_start": 0, "retention_days": 400,
		"allowed_recipient_domains": []string{"ACME.example"}}), 200)
	sc := e.want(e.do("POST", base+"/schedules", sup, sched), 201).json(t)
	next, _ := time.Parse(time.RFC3339, sc["next_run_at"].(string))
	if next.In(time.FixedZone("GST", 4*3600)).Format("15:04") != "07:00" || !next.After(e.f.Eng.Now()) {
		t.Fatalf("next run %v", next)
	}
	id := sc["id"].(string)
	e.want(e.do("PUT", base+"/schedules/"+id, e.token("sup-2", e.f.Tenant, "supervisor"), sched), 403)

	run := e.want(e.do("POST", base+"/schedules/"+id+"/run", sup, nil), 201).json(t)
	if run["status"] != "succeeded" || run["schedule_id"] != id {
		t.Fatalf("run: %v", run)
	}
	if len(e.mail.sent) != 1 || e.mail.sent[0].to[0] != "boss@acme.example" || e.mail.sent[0].att == nil {
		t.Fatalf("mail: %+v", e.mail.sent)
	}
	dl := e.want(e.do("GET", base+"/runs/"+run["id"].(string)+"/download", sup, nil), 200)
	if !bytes.HasPrefix(dl.body, []byte("PK")) {
		t.Fatal("download is not xlsx")
	}
	runs := e.want(e.do("GET", base+"/runs?schedule_id="+id, sup, nil), 200).json(t)
	if len(runs["items"].([]any)) != 1 {
		t.Fatalf("runs: %v", runs)
	}

	ex := e.want(e.do("POST", base+"/exports", sup, map[string]any{"report": map[string]any{"standard": "call_detail"},
		"period": map[string]string{"from": "2026-11-02", "to": "2026-11-08"}, "format": "csv"}), 201).json(t)
	if ex["status"] != "succeeded" || int(ex["row_count"].(float64)) != e.f.CDRs || e.f.CDRs == 0 {
		t.Fatalf("export: %v", ex)
	}
	// Another tenant cannot fetch it.
	e.want(e.do("GET", "/api/v1/tenants/"+e.f.Other+"/reporting/runs/"+ex["id"].(string), e.token("x", e.f.Other, "tenant_admin"), nil), 404)

	e.want(e.do("DELETE", base+"/schedules/"+id, admin, nil), 204)
	st := e.want(e.do("GET", base+"/settings", sup, nil), 200).json(t)
	if st["time_zone"] != "Asia/Dubai" || st["allowed_recipient_domains"].([]any)[0] != "acme.example" {
		t.Fatalf("settings: %v", st)
	}
	e.want(e.do("PUT", base+"/settings", admin, map[string]any{"time_zone": "Nowhere/Land", "week_start": 9, "retention_days": 5}), 422)
}

func TestAnalyticsAsk(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	sup := e.token("sup-1", e.f.Tenant, "supervisor")
	a := e.want(e.do("POST", base+"/analytics/ask", sup, map[string]any{"question": "How did each queue do this week?"},
		"X-AI-Gateway-Token", "svc-token"), 200).json(t)
	if a["status"] != "answered" || a["result"] == nil || a["narrative"] == "" || e.gw.token != "svc-token" {
		t.Fatalf("answer: %v (token %q)", a, e.gw.token)
	}
	e.want(e.do("POST", base+"/analytics/ask", sup, map[string]any{"question": ""}), 422)
	h := e.want(e.do("GET", base+"/analytics/questions", sup, nil), 200).json(t)
	if len(h["items"].([]any)) != 1 {
		t.Fatalf("history: %v", h)
	}
	other := e.want(e.do("GET", base+"/analytics/questions", e.token("sup-2", e.f.Tenant, "supervisor"), nil), 200).json(t)
	if len(other["items"].([]any)) != 0 {
		t.Fatal("another supervisor sees my questions")
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

func TestQueryBatch(t *testing.T) {
	e := setup(t)
	base := "/api/v1/tenants/" + e.f.Tenant + "/reporting"
	sup := e.token("sup-1", e.f.Tenant, "supervisor")
	e.want(e.do("POST", base+"/query/batch", e.token("agent-1", e.f.Tenant, "agent"), map[string]any{}), 403)

	body := map[string]any{
		"period":    map[string]any{"preset": "last_7_days"},
		"time_zone": "Asia/Dubai",
		"queries": []any{
			map[string]any{"key": "kpis", "query": map[string]any{"metrics": []string{"offered", "service_level_pct", "calls"}, "compare": "previous_period"}},
			map[string]any{"key": "trend", "query": map[string]any{"metrics": []string{"offered"}, "dimensions": []string{"day"}}},
			// Keeps its own period.
			map[string]any{"key": "yesterday", "query": map[string]any{"metrics": []string{"offered"}, "period": map[string]any{"preset": "yesterday"}}},
			// Fails on its own without failing the batch.
			map[string]any{"key": "bad", "query": map[string]any{"metrics": []string{"offered"}, "dimensions": []string{"hangup_cause"}}},
		},
	}
	res := e.want(e.do("POST", base+"/query/batch", sup, body), 200).json(t)["results"].([]any)
	if len(res) != 4 {
		t.Fatalf("results: %v", res)
	}
	get := func(i int) map[string]any { return res[i].(map[string]any) }
	if get(0)["key"] != "kpis" || get(0)["result"] == nil {
		t.Fatalf("kpis: %v", get(0))
	}
	kp := get(0)["result"].(map[string]any)
	if kp["previous_period"] == nil || kp["period"].(map[string]any)["time_zone"] != "Asia/Dubai" {
		t.Errorf("kpis period: %v / %v", kp["period"], kp["previous_period"])
	}
	if rows := get(1)["result"].(map[string]any)["rows"].([]any); len(rows) != 7 {
		t.Errorf("trend has %d days, want 7", len(rows))
	}
	if l := get(2)["result"].(map[string]any)["period"].(map[string]any)["label"]; l != "yesterday" {
		t.Errorf("pinned period label %v", l)
	}
	if er, _ := get(3)["error"].(map[string]any); er == nil || er["status"].(float64) != 422 || get(3)["result"] != nil {
		t.Errorf("bad query: %v", get(3))
	}

	// Duplicate keys, too many queries and unknown fields are refused as a whole.
	dup := map[string]any{"queries": []any{
		map[string]any{"key": "a", "query": map[string]any{"metrics": []string{"offered"}, "period": map[string]any{"preset": "today"}}},
		map[string]any{"key": "a", "query": map[string]any{"metrics": []string{"offered"}, "period": map[string]any{"preset": "today"}}},
	}}
	e.want(e.do("POST", base+"/query/batch", sup, dup), 422)
	many := []any{}
	for i := 0; i < server.MaxBatch+1; i++ {
		many = append(many, map[string]any{"key": "k" + strings.Repeat("x", i%5) + string(rune('a'+i%26)) + string(rune('a'+i/26)), "query": map[string]any{"metrics": []string{"offered"}}})
	}
	e.want(e.do("POST", base+"/query/batch", sup, map[string]any{"queries": many}), 422)
	e.want(e.do("POST", base+"/query/batch", sup, map[string]any{"queries": []any{}, "sql": "SELECT 1"}), 422)
	e.want(e.do("POST", base+"/query/batch", sup, map[string]any{"time_zone": "Mars/Base", "queries": dup["queries"]}), 422)
}

// Customer history (P1-02): a customer's voice conversations with segments, for agents too; nothing across tenants.
func TestCustomerConversations(t *testing.T) {
	e := setup(t)
	ctx := t.Context()
	var cid string
	var n int
	if err := e.f.DB.Admin.QueryRow(ctx, `SELECT customer_id::text, count(*) FROM rpt_conversations
	    WHERE tenant_id = $1 AND customer_id IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1`, e.f.Tenant).Scan(&cid, &n); err != nil {
		t.Fatalf("no conversation is linked to a customer: %v", err)
	}
	path := "/api/v1/tenants/" + e.f.Tenant + "/reporting/customers/" + cid + "/conversations?limit=100"
	r := e.want(e.do("GET", path, e.token("u-agent", e.f.Tenant, "agent"), nil), 200).json(t)
	items, _ := r["items"].([]any)
	if len(items) != min(n, 100) {
		t.Fatalf("customer %s: %d conversations, want %d", cid, len(items), n)
	}
	first, _ := items[0].(map[string]any)
	if segs, _ := first["segments"].([]any); first["channel"] != "voice" || first["started_at"] == nil || segs == nil {
		t.Fatalf("conversation shape: %v", first)
	}
	// Another company's people see none of them, even with the same customer id.
	other := "/api/v1/tenants/" + e.f.Other + "/reporting/customers/" + cid + "/conversations"
	if r := e.want(e.do("GET", other, e.token("u-other", e.f.Other, "tenant_admin"), nil), 200).json(t); len(r["items"].([]any)) != 0 {
		t.Fatalf("other tenant sees %v", r["items"])
	}
	e.want(e.do("GET", path, e.token("u-none", e.f.Tenant), nil), 403)
	e.want(e.do("GET", "/api/v1/tenants/"+e.f.Tenant+"/reporting/customers/nope/conversations", e.token("u-agent", e.f.Tenant, "agent"), nil), 400)
}
