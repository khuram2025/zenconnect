package hubspot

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

type fakeHS struct {
	mu        sync.Mutex
	calls     map[string]map[string]any // by hs_call_external_id
	lastQuery map[string]any
	refreshes int
}

func (f *fakeHS) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Path == "/oauth/v1/token" {
		_ = r.ParseForm()
		if r.Form.Get("refresh_token") != "rt" {
			w.WriteHeader(400)
			_, _ = io.WriteString(w, `{"status":"BAD_REFRESH_TOKEN"}`)
			return
		}
		f.refreshes++
		_, _ = io.WriteString(w, `{"access_token":"pat","expires_in":1800,"refresh_token":"rt"}`)
		return
	}
	if r.Header.Get("Authorization") != "Bearer pat" {
		w.WriteHeader(401)
		_, _ = io.WriteString(w, `{"status":"error","category":"INVALID_AUTHENTICATION"}`)
		return
	}
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch r.URL.Path {
	case "/account-info/v3/details":
		_, _ = io.WriteString(w, `{"portalId":12345,"timeZone":"Asia/Riyadh"}`)
	case "/crm/v3/objects/contacts/search":
		f.lastQuery = body
		_, _ = io.WriteString(w, `{"total":1,"results":[{"id":"501","properties":{"firstname":"Sara","lastname":"Ali",
			"email":"sara@acme.example","phone":"+966501234567","company":"Acme","hubspot_owner_id":"77"}}]}`)
	case "/crm/v3/objects/calls/search":
		fg := body["filterGroups"].([]any)[0].(map[string]any)["filters"].([]any)[0].(map[string]any)
		res := []any{}
		if c, ok := f.calls[fg["value"].(string)]; ok {
			res = append(res, map[string]any{"id": c["id"]})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"total": len(res), "results": res})
	case "/crm/v3/objects/calls":
		props := body["properties"].(map[string]any)
		id := "900" + string(rune('0'+len(f.calls)))
		body["id"] = id
		f.calls[props["hs_call_external_id"].(string)] = body
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "properties": props})
	default:
		w.WriteHeader(404)
	}
}

func setup(t *testing.T, vals map[string]any, sec map[string]string) (*fakeHS, *Conn) {
	f := &fakeHS{calls: map[string]map[string]any{}}
	ts := httptest.NewTLSServer(f)
	t.Cleanup(ts.Close)
	v := connector.WithDefaults(Manifest, map[string]any{"api_base": ts.URL, "app_base": "https://app.hubspot.com"})
	for k, x := range vals {
		v[k] = x
	}
	c, err := New(connector.Config{ConnectionID: "c1", Values: v, Secrets: sec}, connector.Deps{HTTP: ts.Client()})
	if err != nil {
		t.Fatal(err)
	}
	return f, c.(*Conn)
}

func TestLookupAndLog(t *testing.T) {
	f, c := setup(t, nil, map[string]string{"access_token": "pat"})
	ctx := context.Background()
	if d, err := c.Check(ctx); err != nil || d != "connected to portal 12345" {
		t.Fatalf("check %q %v", d, err)
	}
	p, _ := connector.ParsePhone("+966501234567", "")
	got, err := c.LookupContacts(ctx, p)
	if err != nil || len(got) != 1 {
		t.Fatalf("lookup %v %v", got, err)
	}
	if got[0].DisplayName != "Sara Ali" || got[0].URL != "https://app.hubspot.com/contacts/12345/record/0-1/501" || got[0].OwnerID != "77" {
		t.Errorf("mapping %+v", got[0])
	}
	q, _ := json.Marshal(f.lastQuery)
	if !strings.Contains(string(q), `"operator":"EQ","propertyName":"hs_searchable_calculated_phone_number","value":"501234567"`) ||
		!strings.Contains(string(q), `"value":"+966501234567"`) {
		t.Errorf("search body %s", q)
	}
	start := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	rec := connector.CallRecord{CallID: "call-1", Direction: "inbound", FromNumber: "+966501234567", ToNumber: "+966112345678",
		StartedAt: start, TalkSec: 30, Outcome: "missed", Contact: &got[0], OwnerExternalID: "77"}
	id, err := c.LogCall(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	sent := f.calls["call-1"]
	props := sent["properties"].(map[string]any)
	if props["hs_call_status"] != "NO_ANSWER" || props["hs_call_direction"] != "INBOUND" || props["hs_call_duration"] != "30000" ||
		props["hubspot_owner_id"] != "77" || props["hs_timestamp"] != "2026-12-02T10:00:00Z" {
		t.Errorf("props %+v", props)
	}
	assoc, _ := json.Marshal(sent["associations"])
	if !strings.Contains(string(assoc), `"id":"501"`) || !strings.Contains(string(assoc), `"associationTypeId":194`) {
		t.Errorf("associations %s", assoc)
	}
	if id2, err := c.LogCall(ctx, rec); err != nil || id2 != id || len(f.calls) != 1 {
		t.Errorf("not idempotent: %s %s %v", id, id2, err)
	}
}

func TestOAuthRefresh(t *testing.T) {
	f, c := setup(t, map[string]any{"auth_mode": "oauth", "client_id": "app", "portal_id": "12345"},
		map[string]string{"client_secret": "s", "refresh_token": "rt"})
	if _, err := c.Check(context.Background()); err != nil || f.refreshes != 1 {
		t.Fatalf("oauth: %v refreshes=%d", err, f.refreshes)
	}
	_, c2 := setup(t, map[string]any{"auth_mode": "oauth", "client_id": "app"}, map[string]string{"client_secret": "s", "refresh_token": "bad"})
	if _, err := c2.Check(context.Background()); connector.KindOf(err) != connector.KindAuth {
		t.Errorf("bad refresh token: %v", err)
	}
}

func TestBadToken(t *testing.T) {
	_, c := setup(t, nil, map[string]string{"access_token": "nope"})
	if _, err := c.Check(context.Background()); connector.KindOf(err) != connector.KindAuth {
		t.Fatalf("want auth error, got %v", err)
	}
}
