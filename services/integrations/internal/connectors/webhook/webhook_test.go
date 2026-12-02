package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// receiver verifies signatures the way a Standard Webhooks library does.
type receiver struct {
	key  []byte
	mu   sync.Mutex
	got  []map[string]any
	bad  int
	down bool
}

func (rv *receiver) verify(r *http.Request, body []byte) bool {
	id, ts, sig := r.Header.Get("webhook-id"), r.Header.Get("webhook-timestamp"), r.Header.Get("webhook-signature")
	n, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || time.Since(time.Unix(n, 0)) > 5*time.Minute {
		return false
	}
	m := hmac.New(sha256.New, rv.key)
	m.Write([]byte(id + "." + ts + "."))
	m.Write(body)
	want := "v1," + base64.StdEncoding.EncodeToString(m.Sum(nil))
	return hmac.Equal([]byte(sig), []byte(want))
}

func (rv *receiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rv.mu.Lock()
	defer rv.mu.Unlock()
	if rv.down {
		w.WriteHeader(503)
		return
	}
	body, _ := io.ReadAll(r.Body)
	if !rv.verify(r, body) {
		rv.bad++
		w.WriteHeader(401)
		return
	}
	if r.URL.Path == "/lookup" {
		if r.URL.Query().Get("phone") != "+966501234567" {
			_, _ = io.WriteString(w, `{"matches":[]}`)
			return
		}
		_, _ = io.WriteString(w, `{"matches":[{"id":"C-9","display_name":"Sara Ali","company":"Acme","url":"javascript:alert(1)"},
			{"id":"C-10","type":"ticket","display_name":"Open ticket","url":"https://desk.example/t/10"}]}`)
		return
	}
	var ev map[string]any
	_ = json.Unmarshal(body, &ev)
	rv.got = append(rv.got, ev)
	w.WriteHeader(204)
}

var secret = "whsec_" + base64.StdEncoding.EncodeToString([]byte("test-only-signing-key-0123456789"))

func setup(t *testing.T) (*receiver, *Conn) {
	key, _ := SecretKey(secret)
	rv := &receiver{key: key}
	ts := httptest.NewServer(rv)
	t.Cleanup(ts.Close)
	v := connector.WithDefaults(Manifest, map[string]any{"url": ts.URL + "/events", "lookup_url": ts.URL + "/lookup"})
	c, err := New(connector.Config{TenantID: "t1", ConnectionID: "c1", Values: v, Secrets: map[string]string{"signing_secret": secret}},
		connector.Deps{HTTP: ts.Client()})
	if err != nil {
		t.Fatal(err)
	}
	return rv, c.(*Conn)
}

func TestSignedDeliveryAndLookup(t *testing.T) {
	rv, c := setup(t)
	ctx := context.Background()
	if _, err := c.Check(ctx); err != nil {
		t.Fatal(err)
	}
	rec := connector.CallRecord{CallID: "abc", Direction: "inbound", FromNumber: "+966501234567", EndedAt: time.Now(), Outcome: "answered"}
	id, err := c.LogCall(ctx, rec)
	if err != nil || id != "call-ended-abc" {
		t.Fatalf("log: %s %v", id, err)
	}
	if err := c.DeliverCallEvent(ctx, connector.LiveCallEvent{ID: "e1", Type: "zc.call.started", TenantID: "t1", Data: map[string]any{"call_id": "abc"}}); err != nil {
		t.Fatal(err)
	}
	if rv.bad != 0 || len(rv.got) != 3 {
		t.Fatalf("bad=%d got=%d", rv.bad, len(rv.got))
	}
	if rv.got[1]["type"] != "zc.call.ended" || rv.got[1]["data"].(map[string]any)["call_id"] != "abc" || rv.got[2]["type"] != "zc.call.started" {
		t.Errorf("events %+v", rv.got)
	}
	p, _ := connector.ParsePhone("+966501234567", "")
	m, err := c.LookupContacts(ctx, p)
	if err != nil || len(m) != 2 {
		t.Fatalf("lookup %v %v", m, err)
	}
	if m[0].URL != "" || m[0].Type != "contact" || m[1].URL != "https://desk.example/t/10" || m[1].Type != "ticket" {
		t.Errorf("unsafe link kept or mapping wrong: %+v", m)
	}
}

func TestReceiverDownIsRetryable(t *testing.T) {
	rv, c := setup(t)
	rv.down = true
	_, err := c.LogCall(context.Background(), connector.CallRecord{CallID: "x", Direction: "inbound"})
	if !connector.Retryable(err) {
		t.Fatalf("want retryable, got %v", err)
	}
}

func TestSecretRules(t *testing.T) {
	for _, s := range []string{"short", "whsec_???", "whsec_" + base64.StdEncoding.EncodeToString([]byte("tiny"))} {
		if _, err := SecretKey(s); err == nil {
			t.Errorf("accepted %q", s)
		}
	}
	if _, err := SecretKey(strings.Repeat("k", 24)); err != nil {
		t.Error(err)
	}
}
