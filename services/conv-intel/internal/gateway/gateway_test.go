package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
