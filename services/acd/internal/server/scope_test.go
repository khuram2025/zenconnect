package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/auth"
	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

const (
	tid     = "0193a1f2-0000-7000-8000-000000000001"
	sales   = "0193a1f2-0000-7000-8000-0000000000a1"
	support = "0193a1f2-0000-7000-8000-0000000000a2"
	anna    = "0193a1f2-0000-7000-8000-0000000000b1" // sales and support
	ben     = "0193a1f2-0000-7000-8000-0000000000b2" // support
	limited = "0193a1f2-0000-7000-8000-0000000000c1"
	whole   = "0193a1f2-0000-7000-8000-0000000000c2"
	broken  = "0193a1f2-0000-7000-8000-0000000000c3"
)

type noSink struct{}

func (noSink) Event(string, engine.Event)                       {}
func (noSink) Command(string, engine.Command)                   {}
func (noSink) SaveContact(string, engine.ContactRecord)         {}
func (noSink) SaveAgentStatus(string, engine.AgentStatusRecord) {}

type oneEngine struct{ e *engine.Engine }

func (o oneEngine) Engine(context.Context, string) (*engine.Engine, error) { return o.e, nil }
func (o oneEngine) Reload(context.Context, string) error                   { return nil }

type client struct {
	t    *testing.T
	h    http.Handler
	priv ed25519.PrivateKey
}

func (c client) call(method, path, sub string, roles []string, body string, want int) map[string]any {
	c.t.Helper()
	now := time.Now()
	tok, err := auth.Mint(c.priv, "k", map[string]any{"iss": "zenconnect", "aud": "acd", "sub": sub, "tid": tid, "roles": roles,
		"iat": now.Unix(), "exp": now.Add(time.Minute).Unix(), "jti": "j"})
	if err != nil {
		c.t.Fatal(err)
	}
	r := httptest.NewRequest(method, "/api/v1/tenants/"+tid+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+tok)
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	if w.Code != want {
		c.t.Fatalf("%s %s as %s: %d, want %d: %s", method, path, sub, w.Code, want, w.Body)
	}
	out := map[string]any{}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return out
}

func newClient(t *testing.T) client {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	queue := func(id, name, number string, members ...string) engine.QueueConfig {
		q := engine.QueueConfig{ID: id, Name: name, Number: number, Enabled: true, Members: map[string]bool{}}
		for _, m := range members {
			q.Members[m] = true
		}
		return q
	}
	e := engine.New(tid, nil, noSink{}, engine.Config{
		Queues: []engine.QueueConfig{queue(sales, "sales", "8000", anna), queue(support, "support", "8001", anna, ben)},
		Agents: []engine.AgentConfig{{ID: anna, Extension: "1001", Enabled: true}, {ID: ben, Extension: "1002", Enabled: true}},
	})
	for i, q := range []string{"sales", "support"} {
		if r := e.Enqueue(engine.EnqueueRequest{CallID: "call-" + q, QueueName: q, CallerNumber: "+1555010" + string(rune('0'+i))}); !r.OK {
			t.Fatalf("enqueue %s: %+v", q, r)
		}
	}
	s := &Server{Engines: oneEngine{e}, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k": pub}, Issuer: "zenconnect", Audience: "acd"},
		Scope: func(_ context.Context, _, user string) (*store.Scope, error) {
			switch user {
			case limited:
				return &store.Scope{Queues: map[string]bool{sales: true}, Agents: map[string]bool{anna: true}}, nil
			case broken:
				return nil, errors.New("database down")
			}
			return nil, nil
		}}
	return client{t, s.Handler(), priv}
}

func ids(v any, key string) string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(map[string]any)[key].(string))
	}
	return strings.Join(out, ",")
}

func TestLimitedSupervisorWallboard(t *testing.T) {
	c, sup := newClient(t), []string{"supervisor"}
	w := c.call("GET", "/wallboard", limited, sup, "", 200)
	if ids(w["queues"], "queue_id") != sales || ids(w["agents"], "agent_id") != anna || ids(w["contacts"], "queue_id") != sales {
		t.Fatalf("limited wallboard = %v", w)
	}
	if q := w["agents"].([]any)[0].(map[string]any)["queue_ids"].([]any); len(q) != 1 || q[0] != sales {
		t.Fatalf("queue_ids = %v", q)
	}
	for _, who := range []struct {
		sub   string
		roles []string
	}{{whole, sup}, {limited, []string{"supervisor", "tenant_admin"}}, {"service:web-admin", sup}} {
		w := c.call("GET", "/wallboard", who.sub, who.roles, "", 200)
		if len(w["queues"].([]any)) != 2 || len(w["agents"].([]any)) != 2 || len(w["contacts"].([]any)) != 2 {
			t.Fatalf("wallboard of %v = %v", who, w)
		}
	}
	c.call("GET", "/wallboard", broken, sup, "", 500) // never the whole company because of a fault
}

func TestLimitedSupervisorAgentState(t *testing.T) {
	c, sup := newClient(t), []string{"supervisor"}
	const available = `{"state":"available"}`
	c.call("PUT", "/agents/"+ben+"/state", limited, sup, available, 404)
	w := c.call("GET", "/wallboard", whole, sup, "", 200)
	for _, a := range w["agents"].([]any) {
		if m := a.(map[string]any); m["agent_id"] == ben && m["state"] != "logged_out" {
			t.Fatalf("ben = %v", m)
		}
	}
	c.call("PUT", "/agents/"+anna+"/state", limited, sup, available, 200)
	c.call("PUT", "/agents/"+ben+"/state", whole, sup, available, 200)
	c.call("GET", "/queues/"+support, limited, sup, "", 404)
	c.call("GET", "/agents/"+ben, limited, sup, "", 404)
}

func TestScopedLists(t *testing.T) {
	sc := &store.Scope{Queues: map[string]bool{sales: true}, Agents: map[string]bool{anna: true}}
	qs, as := []store.Queue{{ID: sales}, {ID: support}}, []store.Agent{{ID: anna}, {ID: ben}}
	if got := scopedQueues(sc, qs); len(got) != 1 || got[0].ID != sales || len(qs) != 2 || qs[1].ID != support {
		t.Fatalf("queues = %v of %v", got, qs)
	}
	if got := scopedAgents(sc, as); len(got) != 1 || got[0].ID != anna {
		t.Fatalf("agents = %v", got)
	}
	if len(scopedQueues(nil, qs)) != 2 || len(scopedAgents(nil, as)) != 2 {
		t.Fatal("the whole company was cut down")
	}
	if got := scopedAgents(&store.Scope{}, as); got == nil || len(got) != 0 {
		t.Fatalf("no queues: %v, want an empty list", got)
	}
}
