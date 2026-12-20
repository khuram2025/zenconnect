package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/webhooks"
)

// P3-13: signed outbound webhooks with retries and delivery statistics.

type receiver struct {
	mu     sync.Mutex
	secret string
	fail   int // answer 500 this many times first
	got    []map[string]any
	bad    int
}

func (rc *receiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if rc.fail > 0 {
		rc.fail--
		w.WriteHeader(500)
		return
	}
	if !webhooks.Verify(rc.secret, r.Header.Get("webhook-id"), r.Header.Get("webhook-timestamp"), r.Header.Get("webhook-signature"), b, time.Now()) {
		rc.bad++
		w.WriteHeader(401)
		return
	}
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	rc.got = append(rc.got, m)
	w.WriteHeader(204)
}

func TestWebhookSignedDeliveredRetriedAndCounted(t *testing.T) {
	c := caSetup(t)
	c.allowLoopback()
	d := &webhooks.Dispatcher{Store: c.st, Secrets: c.s.Engine.Secrets(), Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Client: func(ctx context.Context, tid string) (*http.Client, error) { return c.s.EgressClient(ctx, tid) }}
	c.s.Hooks = d
	rc := &receiver{}
	rsrv := httptest.NewServer(rc)
	t.Cleanup(rsrv.Close)

	s, m, raw := c.do("POST", base(tA)+"/webhooks", c.admin, map[string]any{"name": "CRM sync", "url": rsrv.URL + "/hook",
		"events": []string{"callback.requested", "integration.write.queued"}})
	if s != 201 || !strings.HasPrefix(m["secret"].(string), "whsec_") {
		t.Fatalf("create: %d %s", s, raw)
	}
	rc.secret = m["secret"].(string)
	id := m["id"].(string)
	if s, m, _ := c.do("GET", base(tA)+"/webhooks", c.admin, nil); s != 200 || strings.Contains(mustJSON(m), rc.secret) {
		t.Fatalf("list leaks the secret: %v", m)
	}
	if s, _, _ := c.do("POST", base(tA)+"/webhooks", c.admin, map[string]any{"name": "x", "url": rsrv.URL, "events": []string{"nope.x"}}); s != 422 {
		t.Errorf("unknown event: %d", s)
	}

	// Test button: signed ping, answered 2xx, recorded.
	if s, m, raw := c.do("POST", base(tA)+"/webhooks/"+id+"/test", c.admin, map[string]any{}); s != 200 || m["ok"] != true {
		t.Fatalf("test: %d %s", s, raw)
	}

	// A callback event from JetStream (other service) and an event this service publishes (TeeBus).
	ctx := context.Background()
	env, _ := events.New(tA, "callback.requested", "", "callback/1", map[string]any{"callback_id": "cb-1", "phone": "+999555010"})
	rc.fail = 1
	if err := d.HandleEvent(ctx, "zc."+tA+".callback.requested", env); err != nil {
		t.Fatal(err)
	}
	// Same event again (redelivered by JetStream): one delivery.
	_ = d.HandleEvent(ctx, "zc."+tA+".callback.requested", env)
	// Not subscribed: nothing.
	other, _ := events.New(tA, "call.ended", "", "", map[string]any{})
	_ = d.HandleEvent(ctx, "zc."+tA+".call.ended", other)
	d.Drain(ctx)
	ds, _ := c.st.ListDeliveries(ctx, tA, id, 10)
	var cb *int64
	for _, x := range ds {
		if x.EventType == "callback.requested" {
			if x.Status != "pending" || x.Attempts != 1 || *x.ResponseStatus != 500 {
				t.Errorf("first try failed, will retry: %+v", x)
			}
			cb = &x.ID
		}
	}
	if cb == nil || len(ds) != 2 {
		t.Fatalf("deliveries: %+v", ds)
	}
	// Retry is due (tests skip the 10 s wait).
	_ = c.st.FinishDelivery(ctx, tA, *cb, "pending", nil, nil, "", time.Now().Add(-time.Second))
	d.Drain(ctx)
	rc.mu.Lock()
	got := len(rc.got)
	rc.mu.Unlock()
	if got != 2 || rc.bad != 0 {
		t.Fatalf("received %d (bad signatures %d)", got, rc.bad)
	}
	if rc.got[1]["type"] != "zc.callback.requested" || rc.got[1]["id"] != env.ID {
		t.Errorf("payload: %v", rc.got[1])
	}

	// Publishing through the TeeBus reaches the subscription too.
	tee := webhooks.TeeBus{Bus: c.bus, D: d}
	tee.Publish(ctx, tA, "integration.write.queued", "", "write/1", map[string]any{"write_id": "w-1"})
	time.Sleep(200 * time.Millisecond)
	d.Drain(ctx)
	rc.mu.Lock()
	got = len(rc.got)
	rc.mu.Unlock()
	if got != 3 {
		t.Errorf("tee delivery: %d", got)
	}

	// Statistics for the console.
	_, m, _ = c.do("GET", base(tA)+"/webhooks", c.admin, nil)
	st := m["items"].([]any)[0].(map[string]any)["stats_24h"].(map[string]any)
	if st["delivered"].(float64) != 3 || st["failed"].(float64) != 0 || st["last_response_status"].(float64) != 204 {
		t.Errorf("stats: %v", st)
	}
	// Redeliver, rotate, delete.
	if s, _, raw := c.do("POST", base(tA)+"/webhook_deliveries/"+itoa(*cb)+"/redeliver", c.admin, map[string]any{}); s != 200 {
		t.Errorf("redeliver: %d %s", s, raw)
	}
	s, m, _ = c.do("POST", base(tA)+"/webhooks/"+id+"/rotate_secret", c.admin, map[string]any{})
	if s != 200 || m["secret"] == rc.secret {
		t.Errorf("rotate: %d", s)
	}
	if s, _, _ := c.do("DELETE", base(tA)+"/webhooks/"+id, c.admin, nil); s != 204 {
		t.Errorf("delete: %d", s)
	}
}

func TestWebhookToUnlistedInternalAddressFails(t *testing.T) {
	c := caSetup(t)
	d := &webhooks.Dispatcher{Store: c.st, Secrets: c.s.Engine.Secrets(), Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Client: func(ctx context.Context, tid string) (*http.Client, error) { return c.s.EgressClient(ctx, tid) }}
	c.s.Hooks = d
	rc := &receiver{}
	rsrv := httptest.NewServer(rc)
	t.Cleanup(rsrv.Close)
	s, m, _ := c.do("POST", base(tA)+"/webhooks", c.admin, map[string]any{"name": "internal", "url": rsrv.URL, "events": []string{"webhook.test"}})
	if s != 201 {
		t.Fatal(s)
	}
	_, m, raw := c.do("POST", base(tA)+"/webhooks/"+m["id"].(string)+"/test", c.admin, map[string]any{})
	if m["ok"] != false || !strings.Contains(raw, "allowed list") {
		t.Errorf("unlisted internal receiver: %s", raw)
	}
}

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }
