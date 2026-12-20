package crm

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

type mark struct {
	status, ref, runID, why string
	next                    *time.Time
}

type fakeStore struct {
	mu    sync.Mutex
	items []store.CRMItem
	marks map[string][]mark
}

func (f *fakeStore) CRMDueTenants(context.Context, time.Time) ([]string, error) {
	return []string{"t1"}, nil
}

func (f *fakeStore) DueCRM(context.Context, string, time.Time, int) ([]store.CRMItem, error) {
	return f.items, nil
}

func (f *fakeStore) MarkCRM(_ context.Context, _, id, status, ref, runID, why string, next *time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.marks == nil {
		f.marks = map[string][]mark{}
	}
	f.marks[id] = append(f.marks[id], mark{status, ref, runID, why, next})
	return nil
}

func (f *fakeStore) last(id string) mark {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.marks[id]
	if len(m) == 0 {
		return mark{}
	}
	return m[len(m)-1]
}

// claims checks the bearer token's signature and returns its claims.
func claims(t *testing.T, r *http.Request, pub ed25519.PublicKey) map[string]any {
	t.Helper()
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	p := strings.Split(tok, ".")
	if len(p) != 3 {
		t.Fatalf("token %q", tok)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	if !ed25519.Verify(pub, []byte(p[0]+"."+p[1]), sig) {
		t.Fatal("bad token signature")
	}
	raw, _ := base64.RawURLEncoding.DecodeString(p[1])
	var c map[string]any
	_ = json.Unmarshal(raw, &c)
	return c
}

type fakes struct {
	gw, in   *httptest.Server
	decision string
	inStatus int
	mu       sync.Mutex
	records  map[string]string // tool_call_id -> record id (the integrations run log)
	writes   int
	lastArgs map[string]any
}

func newFakes(t *testing.T, pub ed25519.PublicKey) *fakes {
	f := &fakes{decision: "allow", inStatus: 200, records: map[string]string{}}
	f.gw = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := claims(t, r, pub)
		if c["aud"] != "ai-gateway" || c["sub"] != "service:dialer" || c["tid"] != "t1" {
			t.Errorf("gateway token claims %v", c)
		}
		if r.URL.Path != "/api/v1/tenants/t1/ai/tool_authorizations" {
			t.Errorf("gateway path %s", r.URL.Path)
		}
		var body struct {
			ConversationID string `json:"conversation_id"`
			ToolCall       struct {
				ID, Name  string
				Arguments map[string]any
			} `json:"tool_call"`
			Context map[string]any `json:"context"`
		}
		b, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(b, &body); err != nil {
			t.Error(err)
		}
		if body.ToolCall.Name != Tool || !strings.HasPrefix(body.ConversationID, "dialer-attempt:") {
			t.Errorf("gateway body %s", b)
		}
		if _, ok := body.Context["facts"]; !ok || len(body.Context) != 1 {
			t.Errorf("context must only carry facts (the gateway refuses unknown fields): %s", b)
		}
		f.mu.Lock()
		f.lastArgs = body.ToolCall.Arguments
		dec := f.decision
		f.mu.Unlock()
		resp := map[string]any{"policy": map[string]any{"decision": dec, "reasons": []string{"test"}, "arguments": body.ToolCall.Arguments}}
		if dec == "allow" {
			resp["grant"] = "g." + body.ToolCall.ID
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	f.in = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := claims(t, r, pub)
		if c["aud"] != "integrations" {
			t.Errorf("integrations token aud %v", c["aud"])
		}
		var body struct {
			Grant      string `json:"grant"`
			ToolCallID string `json:"tool_call_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Grant != "g."+body.ToolCallID {
			t.Errorf("grant %q for %q", body.Grant, body.ToolCallID)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.inStatus != 200 {
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(f.inStatus)
			_, _ = w.Write([]byte(`{"code":"unavailable"}`))
			return
		}
		ref, replayed := f.records[body.ToolCallID]
		if !replayed {
			f.writes++
			ref = "ACT-" + body.ToolCallID
			f.records[body.ToolCallID] = ref
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"record_id": ref}, "run_id": "run-1", "replayed": replayed})
	}))
	t.Cleanup(func() { f.gw.Close(); f.in.Close() })
	return f
}

func item(id string, mut func(*campaign.Attempt)) store.CRMItem {
	end := time.Date(2026, 12, 7, 10, 5, 0, 0, time.UTC)
	talk := 95
	a := campaign.Attempt{ID: id, CampaignID: "c1", Phone: "+99900100" + id[len(id)-1:], AttemptNo: 1, Outcome: "connected",
		EndedAt: &end, TalkSeconds: &talk}
	if mut != nil {
		mut(&a)
	}
	return store.CRMItem{Attempt: a, CampaignName: "Renewals", ExternalRef: "CUST-" + id, CustomerName: "Test Customer"}
}

func writer(t *testing.T, st *fakeStore) (*Writer, *fakes) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	f := newFakes(t, pub)
	return &Writer{Store: st, Signer: &Signer{Key: priv, KID: "dialer"}, GatewayURL: f.gw.URL, IntegrationURL: f.in.URL,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Now: func() time.Time { return time.Date(2026, 12, 7, 10, 6, 0, 0, time.UTC) }}, f
}

// One completed attempt, one record: a second pass (a retry after a crash between the write and the mark)
// replays the first record.
func TestWriterOneRecordPerAttempt(t *testing.T) {
	st := &fakeStore{items: []store.CRMItem{item("a1", nil), item("a2", nil)}}
	w, f := writer(t, st)
	var events []string
	w.Publish = func(_ string, e campaign.Event) { events = append(events, e.Type) }
	if n := w.Pass(context.Background()); n != 2 {
		t.Fatalf("written %d", n)
	}
	if n := w.Pass(context.Background()); n != 2 {
		t.Fatalf("second pass %d", n)
	}
	if f.writes != 2 {
		t.Fatalf("%d records written in the source system, want 2", f.writes)
	}
	if m := st.last("a1"); m.status != "written" || m.ref != "ACT-a1" || m.runID != "run-1" {
		t.Fatalf("mark %+v", m)
	}
	if len(events) != 4 || events[0] != "dialer.attempt.crm_written" {
		t.Fatalf("events %v", events)
	}
}

func TestWriterRetriesAndGivesUp(t *testing.T) {
	st := &fakeStore{items: []store.CRMItem{item("a1", nil)}}
	w, f := writer(t, st)
	f.inStatus = 503
	w.Pass(context.Background())
	m := st.last("a1")
	if m.status != "pending" || m.next == nil || m.next.Sub(w.Now()) != 7*time.Second || !strings.Contains(m.why, "503") {
		t.Fatalf("retry mark %+v", m)
	}
	st.items[0].CRMAttempts = MaxTries - 1
	w.Pass(context.Background())
	if m := st.last("a1"); m.status != "failed" {
		t.Fatalf("after %d tries: %+v", MaxTries, m)
	}
}

func TestWriterDeniedByPolicy(t *testing.T) {
	st := &fakeStore{items: []store.CRMItem{item("a1", nil)}}
	w, f := writer(t, st)
	f.decision = "deny"
	w.Pass(context.Background())
	if m := st.last("a1"); m.status != "failed" || !strings.Contains(m.why, "not allowed") {
		t.Fatalf("mark %+v", m)
	}
	if f.writes != 0 {
		t.Fatal("nothing may be written without a grant")
	}
}

func TestArguments(t *testing.T) {
	started := time.Date(2026, 12, 7, 10, 3, 0, 0, time.UTC)
	ai := item("a1", func(a *campaign.Attempt) {
		a.AIAgentID, a.AIStartedAt, a.AIOutcome, a.AgentExtension = "renewals", &started, "handoff", "1001"
		a.AISummary = "Customer wants to renew but asked for a person to confirm the price."
		a.Disposition = "success"
	})
	got := Arguments(ai)
	if got["handled_by"] != "ai_agent_then_person" || got["ai_agent"] != "renewals" || got["summary"] != ai.Attempt.AISummary ||
		got["customer_ref"] != "CUST-a1" || got["disposition"] != "success" || got["ended_at"] != "2026-12-07T10:05:00Z" {
		t.Fatalf("AI args %v", got)
	}
	plain := Arguments(item("a2", func(a *campaign.Attempt) { a.Outcome, a.TalkSeconds = "no_answer", nil }))
	if plain["handled_by"] != "none" || plain["summary"] != "No answer (campaign attempt 1)." {
		t.Fatalf("plain args %v", plain)
	}
	if _, ok := plain["talk_seconds"]; ok {
		t.Fatal("no talk seconds for an unanswered call")
	}
}
