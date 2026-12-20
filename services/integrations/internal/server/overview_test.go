package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// P3-11: the health check turns a broken connection red (and back) and
// says so on the bus; the overview counts what happened per connection,
// per hour and per actor.
func TestHealthCheckAndOverview(t *testing.T) {
	e := setup(t)
	var broken atomic.Bool
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if broken.Load() {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	}))
	defer hook.Close()
	admin := e.token("u-admin", tA, "tenant_admin")
	s, m, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{
		"connector": "webhook", "name": "Ticketing",
		"config":  map[string]any{"url": hook.URL + "/hook", "live_events": false},
		"secrets": map[string]any{"signing_secret": secret},
	})
	if s != 201 {
		t.Fatalf("create: %d %s", s, raw)
	}
	id := m["id"].(string)
	if s, _, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{
		"connector": "webhook", "name": "Old system", "enabled": false,
		"config": map[string]any{"url": hook.URL + "/old"}, "secrets": map[string]any{"signing_secret": secret},
	}); s != 201 {
		t.Fatalf("create disabled: %d %s", s, raw)
	}

	ctx := context.Background()
	changes := func() []map[string]any {
		var out []map[string]any
		for _, ev := range e.bus.Sent() {
			if ev.Type == "zc.integration.connection.status_changed" {
				var d map[string]any
				_ = json.Unmarshal(ev.Data, &d)
				out = append(out, d)
			}
		}
		return out
	}
	e.s.Engine.HealthOnce(ctx)
	if c, _ := e.st.GetConnection(ctx, tA, id); c.Status != store.StatusOK || c.LastCheckedAt == nil {
		t.Fatalf("after first check: %+v", c)
	}
	if ch := changes(); len(ch) != 1 || ch[0]["status"] != "ok" || ch[0]["previous"] != "unchecked" {
		t.Fatalf("first change: %+v", ch)
	}
	e.s.Engine.HealthOnce(ctx) // unchanged: no new event
	if ch := changes(); len(ch) != 1 {
		t.Fatalf("event without a change: %+v", ch)
	}
	broken.Store(true)
	e.s.Engine.HealthOnce(ctx)
	if c, _ := e.st.GetConnection(ctx, tA, id); c.Status == store.StatusOK {
		t.Fatalf("broken connection still ok: %+v", c)
	}
	if ch := changes(); len(ch) != 2 || ch[1]["previous"] != "ok" || ch[1]["source"] != "health_check" || ch[1]["connection_id"] != id {
		t.Fatalf("broken change: %+v", ch)
	}
	broken.Store(false)
	e.s.Engine.HealthOnce(ctx)
	if c, _ := e.st.GetConnection(ctx, tA, id); c.Status != store.StatusOK {
		t.Fatalf("recovered connection: %+v", c)
	}

	// Activity: this hour, two hours ago and yesterday (outside "today" and the 24 hours).
	now := time.Now().UTC()
	e.s.Engine.Count(tA, id, store.ActRead, store.ActorAI)
	e.s.Engine.Count(tA, id, store.ActRead, store.ActorAI)
	e.s.Engine.Count(tA, id, store.ActWrite, store.ActorAI)
	e.s.Engine.Count(tA, id, store.ActApproved, store.ActorAI)
	e.s.Engine.Count(tA, id, store.ActWrite, store.ActorPerson)
	e.s.Engine.Count(tA, "", store.ActScreenPop, store.ActorSystem)
	e.s.Engine.Count(tA, id, store.ActFailed, store.ActorSystem)
	e.s.Engine.Count(tB, id, store.ActRead, store.ActorAI) // another company
	e.s.Engine.FlushActivity(ctx)
	_ = e.st.AddActivity(ctx, map[store.ActivityKey]int{
		{TenantID: tA, ConnectionID: id, Hour: now.Add(-2 * time.Hour), Kind: store.ActScreenPop, Actor: store.ActorSystem}: 5,
		{TenantID: tA, ConnectionID: id, Hour: now.Add(-30 * time.Hour), Kind: store.ActRead, Actor: store.ActorAI}:         9,
	})

	sup := e.token("u-sup", tA, "supervisor")
	if s, _, _ := e.do("GET", base(tA)+"/overview", e.token(agentA, tA, "agent"), nil); s != 403 {
		t.Errorf("agent saw the overview: %d", s)
	}
	if s, _, _ := e.do("GET", base(tA)+"/overview?tz=Mars/Base", sup, nil); s != 400 {
		t.Errorf("bad zone: %d", s)
	}
	s, m, raw = e.do("GET", base(tA)+"/overview?tz=UTC", sup, nil)
	if s != 200 {
		t.Fatalf("overview: %d %s", s, raw)
	}
	if m["health_interval_seconds"].(float64) != 30 {
		t.Errorf("interval: %v", m["health_interval_seconds"])
	}
	conns := m["connections"].([]any)
	if len(conns) != 2 {
		t.Fatalf("connections: %s", raw)
	}
	c0, c1 := conns[0].(map[string]any), conns[1].(map[string]any)
	if c0["id"] != id || c0["status"] != "ok" || c1["status"] != "disabled" {
		t.Fatalf("order or status: %s", raw)
	}
	today := c0["today"].(map[string]any)
	if today["reads"].(float64) != 2 || today["writes"].(float64) != 2 || today["failed"].(float64) != 1 || today["approved"].(float64) != 1 {
		t.Errorf("connection today: %v", today)
	}
	hourly := c0["hourly"].([]any)
	if len(hourly) != 12 || hourly[11].(float64) != 5 { // 2 reads + 2 writes + 1 failed; approvals are not extra events
		t.Errorf("hourly: %v", hourly)
	}
	if now.Hour() >= 2 && hourly[9].(float64) != 5 {
		t.Errorf("two hours ago: %v", hourly)
	}
	tot := m["today"].(map[string]any)
	if tot["ai_actions"].(float64) != 3 || tot["ai_writes"].(float64) != 1 || tot["person_actions"].(float64) != 1 || tot["approved"].(float64) != 1 {
		t.Errorf("today totals: %v", tot)
	}
	hours := m["hours"].([]any)
	last := hours[23].(map[string]any)
	if len(hours) != 24 || last["ai"].(float64) != 3 || last["people"].(float64) != 1 || last["system"].(float64) != 1 {
		t.Errorf("hours: %v", last)
	}
}
