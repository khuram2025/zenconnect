package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/auth"
	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
)

const (
	tid     = "00000000-0000-4000-8000-000000000001"
	ours    = "00000000-0000-4000-8000-0000000000a1" // uses the supervisor's queue
	theirs  = "00000000-0000-4000-8000-0000000000a2" // uses another queue
	noQueue = "00000000-0000-4000-8000-0000000000a3" // AI agent campaign without a queue
	gone    = "00000000-0000-4000-8000-0000000000a4"
	attempt = "00000000-0000-4000-8000-0000000000d1"
	limited = "00000000-0000-4000-8000-0000000000c1"
	none    = "00000000-0000-4000-8000-0000000000c2" // limited, supervises no queue
	whole   = "00000000-0000-4000-8000-0000000000c3"
	broken  = "00000000-0000-4000-8000-0000000000c4"
)

type fakeScopes struct{}

func (fakeScopes) SupervisorQueues(_ context.Context, _, user string) (bool, []string, error) {
	switch user {
	case limited:
		return true, []string{"q1"}, nil
	case none:
		return true, nil, nil
	case broken:
		return false, nil, errors.New("database down")
	}
	return false, nil, nil
}

func (fakeScopes) CampaignQueue(_ context.Context, _, id string) (string, error) {
	q, ok := map[string]string{ours: "q1", theirs: "q2", noQueue: ""}[id]
	if !ok {
		return "", campaign.ErrNotFound
	}
	return q, nil
}

func TestCampaignScope(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s := &Server{Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Scopes: fakeScopes{},
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k": pub}, Issuer: "zenconnect", Audience: "dialer"}}
	var got *scope
	mux := http.NewServeMux()
	ok := s.authed(roles("tenant_admin", "supervisor", "agent"), func(w http.ResponseWriter, r *http.Request) {
		got = scopeFrom(r.Context())
		w.WriteHeader(200)
	})
	for _, p := range []string{"GET /campaigns", "GET /campaigns/overview", "GET /campaigns/{id}", "POST /campaigns/{id}/start",
		"GET /campaigns/{id}/records", "GET /campaigns/{id}/preview/{aid}", "POST /campaigns/{id}/preview/next",
		"POST /campaigns/{id}/attempts/{aid}/disposition", "GET /dnc"} {
		method, path, _ := strings.Cut(p, " ")
		mux.HandleFunc(method+" /api/v1/tenants/{tenant_id}"+path, ok)
	}
	call := func(sub, rs, method, path string, want int) {
		t.Helper()
		got = nil
		now := time.Now()
		tok, err := auth.Mint(priv, "k", map[string]any{"iss": "zenconnect", "aud": "dialer", "sub": sub, "tid": tid,
			"roles": strings.Split(rs, ","), "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(method, "/api/v1/tenants/"+tid+path, nil)
		r.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s as %s (%s): %d, want %d: %s", method, path, sub, rs, w.Code, want, w.Body)
		}
	}

	for _, x := range []struct{ method, path string }{{"GET", ""}, {"POST", "/start"}, {"GET", "/records"}} {
		call(limited, "supervisor", x.method, "/campaigns/"+ours+x.path, 200)
		for _, c := range []string{theirs, noQueue, gone} {
			call(limited, "supervisor", x.method, "/campaigns/"+c+x.path, 404)
		}
		call(none, "supervisor", x.method, "/campaigns/"+ours+x.path, 404)
		for _, who := range [][2]string{{whole, "supervisor"}, {limited, "supervisor,tenant_admin"}, {"service:web-admin", "supervisor"}, {limited, "agent"}} {
			call(who[0], who[1], x.method, "/campaigns/"+theirs+x.path, 200)
			if got != nil {
				t.Fatalf("%v is limited: %+v", who, got)
			}
		}
	}

	// The list and the figures are cut down to the queues; no queue is an empty list, not everything.
	for _, p := range []string{"/campaigns", "/campaigns/overview"} {
		call(limited, "supervisor", "GET", p, 200)
		if got == nil || strings.Join(got.queues, ",") != "q1" {
			t.Fatalf("%s: scope %+v", p, got)
		}
		call(none, "supervisor", "GET", p, 200)
		if got == nil || got.queues == nil || len(got.queues) != 0 {
			t.Fatalf("%s without queues: scope %+v", p, got)
		}
		call(broken, "supervisor", "GET", p, 500) // never everything because of a fault
	}
	call(limited, "supervisor", "GET", "/dnc", 200)

	// A supervisor who is an agent too keeps working another queue's campaign as an agent, but does not run it.
	for _, x := range []struct{ method, path string }{{"GET", ""}, {"GET", "/preview/" + attempt}, {"POST", "/preview/next"}, {"POST", "/attempts/" + attempt + "/disposition"}} {
		call(limited, "supervisor", x.method, "/campaigns/"+theirs+x.path, 404)
		call(limited, "supervisor,agent", x.method, "/campaigns/"+theirs+x.path, 200)
		if got == nil || !got.ownWork {
			t.Fatalf("%s: scope %+v, want their own work only", x.path, got)
		}
		call(limited, "supervisor,agent", x.method, "/campaigns/"+ours+x.path, 200)
		if got == nil || got.ownWork {
			t.Fatalf("%s: scope %+v, want their campaign", x.path, got)
		}
	}
	call(limited, "supervisor,agent", "GET", "/campaigns/"+theirs+"/records", 404)
	call(limited, "supervisor,agent", "POST", "/campaigns/"+theirs+"/start", 404)
}
