package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/secrets"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/testpg"
)

const (
	platformKey = "sk-test-platform-key-0123456789abcd"
	adminA      = "aaaaaaaa-0000-4000-8000-00000000000a"
	siteAdmin   = "bbbbbbbb-0000-4000-8000-00000000000b"
)

// fakeLLM is an OpenAI-compatible server that records what it was sent.
type fakeLLM struct {
	srv   *httptest.Server
	mu    sync.Mutex
	auths []string
	model []string
	fail  bool
}

func newFakeLLM(t *testing.T) *fakeLLM {
	f := &fakeLLM{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.auths = append(f.auths, r.Header.Get("Authorization"))
		fail := f.fail
		f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+platformKey {
			w.WriteHeader(401)
			_, _ = io.WriteString(w, `{"error":{"message":"Incorrect API key provided: `+r.Header.Get("Authorization")+`"}}`)
			return
		}
		switch r.URL.Path {
		case "/v1/models":
			_, _ = io.WriteString(w, `{"data":[{"id":"m-fast"},{"id":"m-smart"}]}`)
		case "/v1/chat/completions":
			if fail {
				w.WriteHeader(500)
				return
			}
			var body struct {
				Model string `json:"model"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			f.mu.Lock()
			f.model = append(f.model, body.Model)
			f.mu.Unlock()
			_, _ = io.WriteString(w, `{"model":"`+body.Model+`","choices":[{"message":{"role":"assistant","content":"hi from `+body.Model+`"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}`)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeLLM) models() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.model...)
}

type settingsHarness struct {
	*harness
	db  testpg.DB
	llm *fakeLLM
}

func newSettingsHarness(t *testing.T) *settingsHarness {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	for i, id := range []string{tenantA, tenantB} {
		if _, err := admin.Exec(ctx, "INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)", id, []string{"acme", "globex"}[i], "T"); err != nil {
			t.Fatal(err)
		}
	}
	store, err := settings.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Pool.Close)
	keys, _ := secrets.Parse("k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=")
	svc := &settings.Service{Store: store, Keys: keys, Catalog: catalog.MustLoad(), EnableMock: true}
	return &settingsHarness{harness: newHarnessWith(t, svc), db: db, llm: newFakeLLM(t)}
}

func (h *settingsHarness) tenantAdmin() string {
	return h.token(map[string]any{"sub": adminA, "roles": []string{"tenant_admin"}})
}

func (h *settingsHarness) site() string {
	return h.token(map[string]any{"sub": siteAdmin, "roles": []string{"platform_admin"}, "tid": nil})
}

// siteInTenant is a site admin acting in a tenant through the console.
func (h *settingsHarness) siteInTenant(tid string) string {
	return h.token(map[string]any{"sub": siteAdmin, "roles": []string{"platform_admin", "tenant_admin"}, "tid": tid})
}

func want(t *testing.T, what string, resp *http.Response, body map[string]any, status int) {
	t.Helper()
	if resp.StatusCode != status {
		t.Fatalf("%s: status %d, want %d: %v", what, resp.StatusCode, status, body)
	}
}

func TestAISettingsEndToEnd(t *testing.T) {
	h := newSettingsHarness(t)
	base := "/api/v1/tenants/" + tenantA + "/ai"

	// Catalog: tasks with a recommended model first; mock offered in this build.
	resp, cat := h.do("GET", "/api/v1/ai/catalog", h.tenantAdmin(), nil)
	want(t, "catalog", resp, cat, 200)
	if tasks, _ := cat["tasks"].([]any); len(tasks) < 10 {
		t.Fatalf("catalog tasks: %v", cat["tasks"])
	}

	// A company admin cannot point a key at a private address (SSRF guard).
	resp, body := h.do("POST", base+"/credentials", h.tenantAdmin(), map[string]any{
		"name": "LAN", "provider": "openai-compatible", "base_url": h.llm.srv.URL + "/v1", "api_key": platformKey})
	want(t, "tenant http base url", resp, body, 400)
	resp, body = h.do("POST", base+"/credentials", h.tenantAdmin(), map[string]any{
		"name": "LAN", "provider": "openai-compatible", "base_url": strings.Replace(h.llm.srv.URL, "http://", "https://", 1) + "/v1", "api_key": platformKey})
	want(t, "tenant https base url", resp, body, 201)
	lanID := body["id"].(string)
	resp, body = h.do("POST", base+"/credentials/"+lanID+"/test", h.tenantAdmin(), nil)
	want(t, "test lan", resp, body, 200)
	if body["ok"] != false || !strings.Contains(body["detail"].(string), "private or local network") {
		t.Fatalf("private address was not blocked: %v", body)
	}
	if resp, body = h.do("DELETE", base+"/credentials/"+lanID, h.tenantAdmin(), nil); resp.StatusCode != 204 {
		t.Fatalf("delete: %d %v", resp.StatusCode, body)
	}

	// Site admin adds a site key; the key never comes back.
	resp, body = h.do("POST", "/api/v1/ai/platform/credentials", h.site(), map[string]any{
		"name": "Site router", "provider": "openai-compatible", "base_url": h.llm.srv.URL + "/v1", "api_key": platformKey})
	want(t, "create site key", resp, body, 201)
	siteID := body["id"].(string)
	b, _ := json.Marshal(body)
	if strings.Contains(string(b), "0123456789") || body["key_hint"] != "abcd" || body["has_key"] != true {
		t.Fatalf("key leaked or hint wrong: %s", b)
	}
	// Company admins cannot reach site endpoints.
	if resp, _ = h.do("GET", "/api/v1/ai/platform/credentials", h.tenantAdmin(), nil); resp.StatusCode != 403 {
		t.Fatalf("tenant admin read site keys: %d", resp.StatusCode)
	}
	if resp, _ = h.do("GET", "/api/v1/ai/platform/credentials", h.token(nil), nil); resp.StatusCode != 403 {
		t.Fatalf("service read site keys: %d", resp.StatusCode)
	}

	resp, body = h.do("POST", "/api/v1/ai/platform/credentials/"+siteID+"/test", h.site(), nil)
	want(t, "test site key", resp, body, 200)
	if body["ok"] != true || body["models_count"].(float64) != 2 {
		t.Fatalf("test: %v", body)
	}
	resp, body = h.do("GET", "/api/v1/ai/platform/credentials/"+siteID+"/models", h.site(), nil)
	want(t, "models", resp, body, 200)

	// Stored encrypted.
	ctx := context.Background()
	adminConn, _ := pgx.Connect(ctx, h.db.AdminURL)
	defer adminConn.Close(ctx)
	var ct []byte
	if err := adminConn.QueryRow(ctx, "SELECT secret_ciphertext FROM ai_credentials WHERE id = $1", siteID).Scan(&ct); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(ct), "platform-key") {
		t.Fatal("key stored in clear")
	}

	// Site default for live calls -> every company's voice-fast calls use it.
	resp, body = h.do("PUT", "/api/v1/ai/platform/settings", h.site(), map[string]any{"tasks": map[string]any{
		"voice-fast": map[string]any{"targets": []map[string]any{{"credential_id": siteID, "model": "m-fast"}}}}})
	want(t, "site defaults", resp, body, 200)
	resp, body = h.do("POST", chatPath(tenantA), h.token(nil), map[string]any{"route": "voice-fast", "messages": []map[string]any{{"role": "user", "content": "hello"}}})
	want(t, "chat voice-fast", resp, body, 200)
	if body["provider"] != "openai-compatible" || body["output_text"] != "hi from m-fast" || body["route"] != "voice-fast" {
		t.Fatalf("chat did not use the site key: %v", body)
	}

	// The company cannot pick the site key until it is shared or granted.
	copilot := map[string]any{"tasks": map[string]any{"copilot": map[string]any{"targets": []map[string]any{{"credential_id": siteID, "model": "m-smart"}}}}, "fallback_to_platform": false}
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), copilot)
	want(t, "pick ungranted key", resp, body, 400)
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), map[string]any{"granted_credentials": []string{siteID}})
	want(t, "tenant admin grants itself", resp, body, 403)
	resp, body = h.do("PUT", base+"/settings", h.siteInTenant(tenantA), map[string]any{"granted_credentials": []string{siteID}})
	want(t, "site admin grants", resp, body, 200)
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), copilot)
	want(t, "pick granted key", resp, body, 200)
	if body["can_edit"] != true {
		t.Fatalf("view: %v", body)
	}

	// Own keys only: no policy-file chain after the company's pick.
	resp, body = h.do("POST", chatPath(tenantA), h.token(nil), map[string]any{"route": "copilot", "messages": []map[string]any{{"role": "user", "content": "hi"}}})
	want(t, "chat copilot", resp, body, 200)
	if body["output_text"] != "hi from m-smart" {
		t.Fatalf("copilot: %v", body)
	}
	h.llm.mu.Lock()
	h.llm.fail = true
	h.llm.mu.Unlock()
	resp, body = h.do("POST", chatPath(tenantA), h.token(nil), map[string]any{"route": "copilot", "messages": []map[string]any{{"role": "user", "content": "hi"}}})
	want(t, "chat copilot failing", resp, body, 503)
	if a, _ := body["attempts"].([]any); len(a) != 1 {
		t.Fatalf("own-keys-only must not fall through to the built-in chain: %v", body["attempts"])
	}
	// With fallback on, the policy file's chain (mock "cloud") answers.
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), map[string]any{"fallback_to_platform": true})
	want(t, "fallback on", resp, body, 200)
	resp, body = h.do("POST", chatPath(tenantA), h.token(nil), map[string]any{"route": "copilot", "messages": []map[string]any{{"role": "user", "content": "hi"}}})
	want(t, "chat copilot fallback", resp, body, 200)
	if body["provider"] != "cloud" {
		t.Fatalf("fallback: %v", body)
	}
	h.llm.mu.Lock()
	h.llm.fail = false
	h.llm.mu.Unlock()

	// A company's own mock key (dev build) for the chat bot.
	resp, body = h.do("POST", base+"/credentials", h.tenantAdmin(), map[string]any{"name": "Test bot", "provider": "mock"})
	want(t, "own mock key", resp, body, 201)
	mockID := body["id"].(string)
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), map[string]any{"tasks": map[string]any{
		"copilot":   map[string]any{"targets": []map[string]any{{"credential_id": siteID, "model": "m-smart"}}},
		"chat-fast": map[string]any{"targets": []map[string]any{{"credential_id": mockID, "model": "mock"}}},
	}})
	want(t, "chat-fast pick", resp, body, 200)
	resp, body = h.do("POST", chatPath(tenantA), h.token(nil), map[string]any{"route": "chat-fast", "messages": []map[string]any{{"role": "user", "content": "hi"}}})
	want(t, "chat chat-fast", resp, body, 200)
	if body["provider"] != "mock" {
		t.Fatalf("chat-fast: %v", body)
	}
	// Bad picks are refused with field errors.
	resp, body = h.do("PUT", base+"/settings", h.tenantAdmin(), map[string]any{"tasks": map[string]any{
		"voice-fast": map[string]any{"targets": []map[string]any{{"credential_id": mockID, "model": "bad model!"}}},
		"no-such":    map[string]any{"targets": []map[string]any{}},
	}})
	want(t, "bad picks", resp, body, 400)

	// Another company sees none of this.
	tokB := h.token(map[string]any{"sub": adminA, "roles": []string{"tenant_admin"}, "tid": tenantB})
	resp, body = h.do("GET", "/api/v1/tenants/"+tenantB+"/ai/credentials", tokB, nil)
	want(t, "tenant B keys", resp, body, 200)
	if items := body["items"].([]any); len(items) != 0 {
		t.Fatalf("tenant B sees: %v", items)
	}
	if resp, _ = h.do("GET", base+"/credentials", tokB, nil); resp.StatusCode != 403 {
		t.Fatalf("cross-tenant read: %d", resp.StatusCode)
	}
	if resp, _ = h.do("PATCH", "/api/v1/tenants/"+tenantB+"/ai/credentials/"+mockID, tokB, map[string]any{"name": "x"}); resp.StatusCode != 404 {
		t.Fatalf("cross-tenant patch: %d", resp.StatusCode)
	}
	// Supervisors cannot read AI settings.
	if resp, _ = h.do("GET", base+"/settings", h.token(map[string]any{"sub": adminA, "roles": []string{"supervisor"}}), nil); resp.StatusCode != 403 {
		t.Fatalf("supervisor: %d", resp.StatusCode)
	}

	// Site admin takes over the company's AI: the company admin can only look.
	resp, body = h.do("PUT", base+"/settings", h.siteInTenant(tenantA), map[string]any{"managed_by": "platform", "allow_own_keys": false})
	want(t, "site manages", resp, body, 200)
	resp, body = h.do("GET", base+"/settings", h.tenantAdmin(), nil)
	want(t, "view managed", resp, body, 200)
	if body["can_edit"] != false || body["can_add_keys"] != false {
		t.Fatalf("view: %v", body)
	}
	if resp, _ = h.do("PUT", base+"/settings", h.tenantAdmin(), map[string]any{"fallback_to_platform": false}); resp.StatusCode != 403 {
		t.Fatalf("managed edit: %d", resp.StatusCode)
	}
	if resp, _ = h.do("POST", base+"/credentials", h.tenantAdmin(), map[string]any{"name": "x", "provider": "mock"}); resp.StatusCode != 403 {
		t.Fatalf("managed add key: %d", resp.StatusCode)
	}

	// A key in use cannot be deleted.
	resp, body = h.do("DELETE", "/api/v1/ai/platform/credentials/"+siteID, h.site(), nil)
	want(t, "delete in use", resp, body, 409)

	// Speech keys: only the transcription and voice services get them.
	resp, body = h.do("POST", "/api/v1/ai/platform/credentials", h.site(), map[string]any{"name": "Deepgram", "provider": "deepgram", "api_key": "dg-secret-0123456789abcdef"})
	want(t, "deepgram key", resp, body, 201)
	dgID := body["id"].(string)
	resp, body = h.do("PUT", "/api/v1/ai/platform/settings", h.site(), map[string]any{"tasks": map[string]any{
		"voice-fast": map[string]any{"targets": []map[string]any{{"credential_id": siteID, "model": "m-fast"}}},
		"stt-live":   map[string]any{"targets": []map[string]any{{"credential_id": dgID, "model": "nova-3", "options": map[string]any{"language": "multi"}}}},
	}})
	want(t, "stt default", resp, body, 200)
	resp, body = h.do("PUT", "/api/v1/ai/platform/settings", h.site(), map[string]any{"tasks": map[string]any{
		"voice-fast": map[string]any{"targets": []map[string]any{{"credential_id": dgID, "model": "nova-3"}}}}})
	want(t, "speech key for a chat task", resp, body, 400)
	speech := "/api/v1/tenants/" + tenantA + "/ai/speech/stt-live"
	resp, body = h.do("GET", speech, h.token(map[string]any{"sub": "service:conv-intel"}), nil)
	want(t, "speech for conv-intel", resp, body, 200)
	targets := body["targets"].([]any)
	if targets[0].(map[string]any)["api_key"] != "dg-secret-0123456789abcdef" || targets[0].(map[string]any)["base_url"] != "https://api.deepgram.com" {
		t.Fatalf("speech: %v", body)
	}
	for _, tok := range []string{h.token(nil), h.tenantAdmin(), h.site()} {
		if resp, _ = h.do("GET", speech, tok, nil); resp.StatusCode != 403 {
			t.Fatalf("speech key exposed: %d", resp.StatusCode)
		}
	}
	if resp, _ = h.do("GET", "/api/v1/tenants/"+tenantA+"/ai/speech/tts", h.token(map[string]any{"sub": "service:voice-agent"}), nil); resp.StatusCode != 404 {
		t.Fatalf("tts unset: %d", resp.StatusCode)
	}

	// Site view lists the company's mode.
	resp, body = h.do("GET", "/api/v1/ai/platform/settings", h.site(), nil)
	want(t, "site view", resp, body, 200)
	if tl := body["tenants"].([]any); len(tl) != 1 || tl[0].(map[string]any)["managed_by"] != "platform" {
		t.Fatalf("tenants: %v", body["tenants"])
	}

	// Row-level security: tenant B's session sees no keys at all, and a session
	// without the platform scope sees no site keys.
	app, _ := pgx.Connect(ctx, h.db.AppURL)
	defer app.Close(ctx)
	tx, _ := app.Begin(ctx)
	_, _ = tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tenantB)
	var n int
	_ = tx.QueryRow(ctx, "SELECT count(*) FROM ai_credentials").Scan(&n)
	_ = tx.Rollback(ctx)
	if n != 0 {
		t.Fatalf("tenant B session sees %d keys", n)
	}
	tx, _ = app.Begin(ctx)
	_, _ = tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tenantA)
	_ = tx.QueryRow(ctx, "SELECT count(*) FROM ai_credentials WHERE tenant_id IS NULL").Scan(&n)
	_ = tx.Rollback(ctx)
	if n != 0 {
		t.Fatalf("tenant session sees %d site keys", n)
	}

	// Audit events never carry the key.
	for _, e := range h.pub.Events() {
		b, _ := json.Marshal(e)
		if strings.Contains(string(b), "0123456789abcd") {
			t.Fatalf("key in event: %s", b)
		}
	}
	if len(h.llm.models()) == 0 {
		t.Fatal("fake provider never called")
	}
}

func TestSettingsWithoutDatabase(t *testing.T) {
	h := newHarness(t)
	resp, body := h.do("GET", "/api/v1/tenants/"+tenantA+"/ai/settings", h.token(map[string]any{"sub": adminA, "roles": []string{"tenant_admin"}}), nil)
	if resp.StatusCode != 503 || body["code"] != "settings_unavailable" {
		t.Fatalf("%d %v", resp.StatusCode, body)
	}
	// The catalog is still served; the mock provider is hidden.
	resp, body = h.do("GET", "/api/v1/ai/catalog", h.token(nil), nil)
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
	for _, p := range body["providers"].([]any) {
		if p.(map[string]any)["id"] == "mock" {
			t.Fatal("mock offered")
		}
	}
}
