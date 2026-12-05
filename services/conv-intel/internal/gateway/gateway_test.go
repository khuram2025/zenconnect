package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClient(t *testing.T) {
	var auth, corr, route string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, corr = r.Header.Get("Authorization"), r.Header.Get("X-Correlation-Id")
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		route, _ = b["route"].(string)
		if r.URL.Path == "/api/v1/tenants/t2/ai/chat" {
			w.WriteHeader(429)
			_, _ = w.Write([]byte(`{"status":429,"code":"budget_exceeded","detail":"monthly budget"}`))
			return
		}
		_, _ = w.Write([]byte(`{"output_text":"{\"ok\":true}","provider":"mock-local","model":"mock","stop_reason":"end_turn"}`))
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Token: StaticToken("tok")}
	r, err := c.JSON(context.Background(), Request{TenantID: "t1", Route: "qa-score", CorrelationID: "c1", User: "x"})
	if err != nil || r.Text != `{"ok":true}` || !r.Mock() || auth != "Bearer tok" || corr != "c1" || route != "qa-score" {
		t.Fatalf("%+v %v", r, err)
	}
	_, err = c.JSON(context.Background(), Request{TenantID: "t2"})
	var p *Problem
	if !errors.As(err, &p) || p.Code != "budget_exceeded" {
		t.Fatalf("%v", err)
	}
	if _, err := (*Client)(nil).JSON(context.Background(), Request{}); !errors.Is(err, ErrDisabled) {
		t.Fatal(err)
	}
}

func TestSpeechTargets(t *testing.T) {
	var auth, path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, path = r.Header.Get("Authorization"), r.URL.Path
		if strings.HasSuffix(r.URL.Path, "/stt-live") {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"code":"no_speech_settings"}`))
			return
		}
		if strings.Contains(r.URL.Path, "/down/") {
			w.WriteHeader(503)
			return
		}
		_, _ = w.Write([]byte(`{"task":"stt-batch","targets":[{"provider":"deepgram","model":"nova-3","base_url":"https://api.deepgram.com","api_key":"dg","options":{},"locality":"cloud"}]}`))
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Token: StaticToken("tok")}
	got, err := c.SpeechTargets(context.Background(), "t1", "stt-batch")
	if err != nil || len(got) != 1 || got[0].Provider != "deepgram" || got[0].APIKey != "dg" {
		t.Fatalf("%+v %v", got, err)
	}
	if auth != "Bearer tok" || path != "/api/v1/tenants/t1/ai/speech/stt-batch" {
		t.Fatalf("auth %q path %q", auth, path)
	}
	if got, err := c.SpeechTargets(context.Background(), "t1", "stt-live"); err != nil || got != nil {
		t.Fatalf("404: %+v %v", got, err)
	}
	if _, err := c.SpeechTargets(context.Background(), "down", "stt-batch"); err == nil {
		t.Fatal("503 not reported")
	}
}
