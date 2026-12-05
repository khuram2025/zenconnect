package providers

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
)

func TestProbeOpenRouterAndRedirects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-or-good" {
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/api/v1/key":
			_, _ = io.WriteString(w, `{"data":{"label":"x","limit":20,"usage":1.5}}`)
		case "/api/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"openai/gpt-6.2-sol"},{"id":"anthropic/claude-haiku-5.5"}]}`)
		case "/api/v1/redirect/models":
			http.Redirect(w, r, "https://elsewhere.example/steal", http.StatusFound)
		}
	}))
	defer srv.Close()
	cat := catalog.MustLoad()
	or, _ := cat.Provider("openrouter")
	open := NewGuardedClient(true, 0)

	res := Probe(context.Background(), Spec{Provider: or, BaseURL: srv.URL + "/api/v1", APIKey: "sk-or-good"}, open)
	if !res.OK || len(res.Models) != 2 || !strings.Contains(res.Detail, "$1.50 of a $20.00 limit") {
		t.Fatalf("%+v", res)
	}
	res = Probe(context.Background(), Spec{Provider: or, BaseURL: srv.URL + "/api/v1", APIKey: "sk-or-bad"}, open)
	if res.OK || !strings.Contains(res.Detail, "rejected the key") {
		t.Fatalf("%+v", res)
	}
	// Redirects are not followed (the key would go to another host).
	oc, _ := cat.Provider("openai-compatible")
	res = Probe(context.Background(), Spec{Provider: oc, BaseURL: srv.URL + "/api/v1/redirect", APIKey: "sk-or-good"}, open)
	if res.OK || !strings.Contains(res.Detail, "redirect") {
		t.Fatalf("%+v", res)
	}
	// The guarded client refuses loopback.
	res = Probe(context.Background(), Spec{Provider: or, BaseURL: srv.URL + "/api/v1", APIKey: "sk-or-good"}, NewGuardedClient(false, 0))
	if res.OK || !strings.Contains(res.Detail, "private or local") {
		t.Fatalf("%+v", res)
	}
}

func TestFromSpec(t *testing.T) {
	cat := catalog.MustLoad()
	for _, id := range []string{"openrouter", "openai", "anthropic", "gemini", "mistral", "groq", "deepseek", "xai", "mock"} {
		p, _ := cat.Provider(id)
		prov, err := FromSpec(Spec{Provider: p, APIKey: "k"}, nil)
		if err != nil || prov.Name() != id {
			t.Errorf("%s: %v", id, err)
		}
	}
	az, _ := cat.Provider("azure-openai")
	if _, err := FromSpec(Spec{Provider: az, APIKey: "k"}, nil); err == nil {
		t.Error("azure without base URL accepted")
	}
	dg, _ := cat.Provider("deepgram")
	if _, err := FromSpec(Spec{Provider: dg, APIKey: "k"}, nil); err == nil {
		t.Error("speech provider used for chat")
	}
}
