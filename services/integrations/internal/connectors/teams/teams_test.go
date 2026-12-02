package teams

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

const user = "6e2a1f0b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"

type fakeGraph struct {
	mu       sync.Mutex
	scope    string
	set      []map[string]any
	cleared  []map[string]any
	cards    []map[string]any
	presence map[string][2]string
}

func (f *fakeGraph) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/oauth2/v2.0/token") {
		_ = r.ParseForm()
		if !strings.HasPrefix(r.URL.Path, "/11111111-2222-3333-4444-555555555555/") || r.Form.Get("client_secret") != "sec" {
			w.WriteHeader(401)
			_, _ = io.WriteString(w, `{"error":"invalid_client"}`)
			return
		}
		f.scope = r.Form.Get("scope")
		_, _ = io.WriteString(w, `{"token_type":"Bearer","expires_in":3599,"access_token":"gtok"}`)
		return
	}
	if r.URL.Path == "/workflow" {
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		f.cards = append(f.cards, b)
		w.WriteHeader(202)
		return
	}
	if r.Header.Get("Authorization") != "Bearer gtok" {
		w.WriteHeader(401)
		return
	}
	var b map[string]any
	_ = json.NewDecoder(r.Body).Decode(&b)
	switch {
	case r.URL.Path == "/v1.0/users/"+user+"/presence/setPresence":
		f.set = append(f.set, b)
	case r.URL.Path == "/v1.0/users/"+user+"/presence/clearPresence":
		f.cleared = append(f.cleared, b)
	case r.URL.Path == "/v1.0/communications/getPresencesByUserId":
		var vals []map[string]string
		for _, id := range b["ids"].([]any) {
			if p, ok := f.presence[id.(string)]; ok {
				vals = append(vals, map[string]string{"id": id.(string), "availability": p[0], "activity": p[1]})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"value": vals})
		return
	default:
		w.WriteHeader(404)
		return
	}
	w.WriteHeader(200)
}

func setup(t *testing.T, vals map[string]any, sec map[string]string) (*fakeGraph, *Conn, string) {
	f := &fakeGraph{presence: map[string][2]string{user: {"Busy", "InAConferenceCall"}}}
	ts := httptest.NewTLSServer(f)
	t.Cleanup(ts.Close)
	v := connector.WithDefaults(Manifest, map[string]any{
		"directory_id": "11111111-2222-3333-4444-555555555555", "client_id": "app-id",
		"login_base": ts.URL, "graph_base": ts.URL + "/v1.0"})
	for k, x := range vals {
		v[k] = x
	}
	s := map[string]string{"client_secret": "sec"}
	for k, x := range sec {
		s[k] = x
	}
	c, err := New(connector.Config{Values: v, Secrets: s}, connector.Deps{HTTP: ts.Client()})
	if err != nil {
		t.Fatal(err)
	}
	return f, c.(*Conn), ts.URL
}

func TestPresenceBothWays(t *testing.T) {
	f, c, base := setup(t, nil, nil)
	ctx := context.Background()
	if _, err := c.Check(ctx); err != nil {
		t.Fatal(err)
	}
	if f.scope != base+"/.default" {
		t.Errorf("scope %q", f.scope)
	}
	if err := c.PublishPresence(ctx, user, connector.Presence{Availability: "busy", Activity: "in_a_call"}); err != nil {
		t.Fatal(err)
	}
	if err := c.PublishPresence(ctx, user, connector.Presence{Availability: "available"}); err != nil {
		t.Fatal(err)
	}
	if len(f.set) != 1 || f.set[0]["availability"] != "Busy" || f.set[0]["activity"] != "InACall" || f.set[0]["sessionId"] != "app-id" {
		t.Errorf("setPresence %+v", f.set)
	}
	if len(f.cleared) != 1 || f.cleared[0]["sessionId"] != "app-id" {
		t.Errorf("clearPresence %+v", f.cleared)
	}
	got, err := c.ReadPresence(ctx, []string{strings.ToUpper(user), "not-a-guid"})
	if err != nil {
		t.Fatal(err)
	}
	if p := got[user]; p.Availability != "busy" || p.Activity != "in_a_conference_call" {
		t.Errorf("read %+v", got)
	}
	if err := c.PublishPresence(ctx, "../../me", connector.Presence{Availability: "busy"}); connector.KindOf(err) != connector.KindInvalid {
		t.Errorf("path injection accepted: %v", err)
	}
}

func TestSyncModeAndMissedCall(t *testing.T) {
	f, c, base := setup(t, map[string]any{"presence_sync": "from_teams"}, nil)
	_ = c.PublishPresence(context.Background(), user, connector.Presence{Availability: "busy"})
	if len(f.set) != 0 {
		t.Errorf("published despite from_teams")
	}
	c.cfg.Secrets["missed_call_webhook_url"] = base + "/workflow"
	rec := connector.CallRecord{CallID: "x", Direction: "inbound", FromNumber: "+966501234567", ToNumber: "+966112345678",
		StartedAt: time.Date(2026, 12, 2, 9, 30, 0, 0, time.UTC), Outcome: "missed",
		Contact: &connector.Contact{DisplayName: "Sara Ali", URL: "https://crm.example/r/1"}}
	if err := c.NotifyMissedCall(context.Background(), rec); err != nil {
		t.Fatal(err)
	}
	if len(f.cards) != 1 {
		t.Fatalf("cards %d", len(f.cards))
	}
	b, _ := json.Marshal(f.cards[0])
	for _, want := range []string{"application/vnd.microsoft.card.adaptive", "Sara Ali (+966501234567)", "Action.OpenUrl", "2026-12-02 09:30 UTC"} {
		if !strings.Contains(string(b), want) {
			t.Errorf("card missing %q: %s", want, b)
		}
	}
}

func TestBadSecret(t *testing.T) {
	_, c, _ := setup(t, nil, map[string]string{"client_secret": "wrong"})
	if _, err := c.Check(context.Background()); connector.KindOf(err) != connector.KindAuth {
		t.Fatalf("want auth error: %v", err)
	}
}
