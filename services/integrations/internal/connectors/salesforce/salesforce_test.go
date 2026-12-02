package salesforce

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// fakeSF mimics the Salesforce REST endpoints the connector uses, with the
// response shapes from the REST API developer guide.
type fakeSF struct {
	t          *testing.T
	mu         sync.Mutex
	url        string
	tokens     int
	expireNext bool
	tasks      map[string]map[string]any // by CallObject
	lastSOSL   string
	jwtKey     *rsa.PublicKey
}

func (f *fakeSF) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Path == "/services/oauth2/token" {
		_ = r.ParseForm()
		switch r.Form.Get("grant_type") {
		case "client_credentials":
			if r.Form.Get("client_id") != "cid" || r.Form.Get("client_secret") != "csecret" {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"error":"invalid_client","error_description":"invalid client credentials"}`)
				return
			}
		case "urn:ietf:params:oauth:grant-type:jwt-bearer":
			if !f.verifyJWT(r.Form.Get("assertion")) {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
				return
			}
		default:
			w.WriteHeader(400)
			return
		}
		f.tokens++
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "tok" + string(rune('0'+f.tokens)), "instance_url": f.url, "token_type": "Bearer"})
		return
	}
	want := "Bearer tok" + string(rune('0'+f.tokens))
	if r.Header.Get("Authorization") != want || f.expireNext {
		f.expireNext = false
		w.WriteHeader(401)
		_, _ = io.WriteString(w, `[{"message":"Session expired or invalid","errorCode":"INVALID_SESSION_ID"}]`)
		return
	}
	switch {
	case r.URL.Path == "/services/data/v62.0/limits":
		_, _ = io.WriteString(w, `{"DailyApiRequests":{"Max":15000,"Remaining":14990}}`)
	case r.URL.Path == "/services/data/v62.0/search/":
		f.lastSOSL = r.URL.Query().Get("q")
		_, _ = io.WriteString(w, `{"searchRecords":[
			{"attributes":{"type":"Account","url":"/x"},"Id":"001000000000001AAA","Name":"Acme Corp","Phone":"+966 50 123 4567","OwnerId":"005000000000001AAA"},
			{"attributes":{"type":"Contact","url":"/x"},"Id":"003000000000001AAA","Name":"Sara Ali","Email":"sara@acme.example",
			 "Phone":"0501234567","OwnerId":"005000000000001AAA","AccountId":"001000000000001AAA","Account":{"attributes":{"type":"Account"},"Name":"Acme Corp"}},
			{"attributes":{"type":"Lead","url":"/x"},"Id":"00Q000000000001AAA","Name":"Omar K","Company":"Globex","MobilePhone":"+966501234567"}]}`)
	case r.URL.Path == "/services/data/v62.0/query/":
		q := r.URL.Query().Get("q")
		id := between(q, "CallObject = '", "'")
		recs := []map[string]string{}
		if t, ok := f.tasks[id]; ok {
			recs = append(recs, map[string]string{"Id": t["Id"].(string)})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"totalSize": len(recs), "done": true, "records": recs})
	case r.URL.Path == "/services/data/v62.0/sobjects/Task/" && r.Method == "POST":
		var task map[string]any
		_ = json.NewDecoder(r.Body).Decode(&task)
		id := "00T00000000000" + string(rune('1'+len(f.tasks))) + "AAA"
		task["Id"] = id
		f.tasks[task["CallObject"].(string)] = task
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "success": true, "errors": []any{}})
	default:
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `[{"errorCode":"NOT_FOUND"}]`)
	}
}

func between(s, a, b string) string {
	i := strings.Index(s, a)
	if i < 0 {
		return ""
	}
	s = s[i+len(a):]
	j := strings.Index(s, b)
	if j < 0 {
		return ""
	}
	return s[:j]
}

func (f *fakeSF) verifyJWT(tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 || f.jwtKey == nil {
		return false
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if rsa.VerifyPKCS1v15(f.jwtKey, crypto.SHA256, sum[:], sig) != nil {
		return false
	}
	pb, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var c map[string]any
	_ = json.Unmarshal(pb, &c)
	return c["iss"] == "cid" && c["sub"] == "int@acme.example" && c["aud"] == f.url && c["exp"].(float64) > float64(time.Now().Unix())
}

func newFake(t *testing.T) (*fakeSF, *httptest.Server) {
	f := &fakeSF{t: t, tasks: map[string]map[string]any{}}
	ts := httptest.NewTLSServer(f)
	f.url = ts.URL
	t.Cleanup(ts.Close)
	return f, ts
}

func build(t *testing.T, ts *httptest.Server, vals map[string]any, sec map[string]string) *Conn {
	t.Helper()
	v := connector.WithDefaults(Manifest, map[string]any{"instance_url": ts.URL, "client_id": "cid"})
	for k, x := range vals {
		v[k] = x
	}
	c, err := New(connector.Config{TenantID: "t1", ConnectionID: "c1", Values: v, Secrets: sec}, connector.Deps{HTTP: ts.Client()})
	if err != nil {
		t.Fatal(err)
	}
	return c.(*Conn)
}

func TestLookupAndLogCall(t *testing.T) {
	f, ts := newFake(t)
	c := build(t, ts, nil, map[string]string{"client_secret": "csecret"})
	ctx := context.Background()
	if d, err := c.Check(ctx); err != nil || !strings.Contains(d, "14990") {
		t.Fatalf("check: %q %v", d, err)
	}
	p, _ := connector.ParsePhone("+966501234567", "")
	got, err := c.LookupContacts(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(f.lastSOSL, `"966501234567"`) || !strings.Contains(f.lastSOSL, `"0501234567"`) ||
		!strings.Contains(f.lastSOSL, "IN PHONE FIELDS") {
		t.Errorf("sosl %q", f.lastSOSL)
	}
	if len(got) != 3 || got[0].Type != "contact" || got[1].Type != "lead" || got[2].Type != "account" {
		t.Fatalf("ranking: %+v", got)
	}
	if got[0].Company != "Acme Corp" || got[0].URL != ts.URL+"/lightning/r/Contact/003000000000001AAA/view" || got[1].Company != "Globex" {
		t.Errorf("contact mapping: %+v", got[:2])
	}

	start := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	rec := connector.CallRecord{CallID: "8d6f0c3e-0d2b-4b4e-9d3f-1a2b3c4d5e6f", Direction: "inbound", FromNumber: "+966501234567",
		ToNumber: "+966112345678", Extension: "1001", StartedAt: start, EndedAt: start.Add(time.Minute), TalkSec: 42,
		Outcome: "answered", Contact: &got[0], OwnerExternalID: "005000000000002AAA"}
	id1, err := c.LogCall(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	task := f.tasks[rec.CallID]
	if task["WhoId"] != "003000000000001AAA" || task["OwnerId"] != "005000000000002AAA" || task["CallType"] != "Inbound" ||
		task["TaskSubtype"] != "Call" || task["CallDurationInSeconds"].(float64) != 42 || task["ActivityDate"] != "2026-12-02" {
		t.Errorf("task: %+v", task)
	}
	// Retried after a timeout: the existing Task is found, not duplicated.
	id2, err := c.LogCall(ctx, rec)
	if err != nil || id2 != id1 || len(f.tasks) != 1 {
		t.Fatalf("idempotency: %s %s %v %d", id1, id2, err, len(f.tasks))
	}
	// A call id that could break out of the SOQL string is refused.
	bad := rec
	bad.CallID = "x' OR Id != '"
	if _, err := c.LogCall(ctx, bad); connector.KindOf(err) != connector.KindInvalid {
		t.Errorf("injection guard: %v", err)
	}
	// Internal calls are skipped unless enabled.
	in := rec
	in.CallID, in.Direction = "internal-1", "internal"
	if id, err := c.LogCall(ctx, in); err != nil || id != "" || len(f.tasks) != 1 {
		t.Errorf("internal call logged: %q %v", id, err)
	}
}

func TestSessionExpiryRefreshes(t *testing.T) {
	f, ts := newFake(t)
	c := build(t, ts, nil, map[string]string{"client_secret": "csecret"})
	if _, err := c.Check(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.expireNext = true
	f.mu.Unlock()
	if _, err := c.Check(context.Background()); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
	if f.tokens != 2 {
		t.Errorf("tokens fetched: %d", f.tokens)
	}
}

func TestBadCredentialsAreAuthErrors(t *testing.T) {
	_, ts := newFake(t)
	c := build(t, ts, nil, map[string]string{"client_secret": "wrong"})
	_, err := c.Check(context.Background())
	if connector.KindOf(err) != connector.KindAuth || connector.Retryable(err) {
		t.Fatalf("want auth error, got %v", err)
	}
}

func TestJWTBearer(t *testing.T) {
	f, ts := newFake(t)
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	f.jwtKey = &key.PublicKey
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	pemKey := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	c := build(t, ts, map[string]any{"auth_mode": "jwt_bearer", "username": "int@acme.example", "login_url": ts.URL},
		map[string]string{"private_key_pem": pemKey})
	if _, err := c.Check(context.Background()); err != nil {
		t.Fatalf("jwt bearer: %v", err)
	}
}

func TestConfigErrors(t *testing.T) {
	_, err := New(connector.Config{Values: map[string]any{"instance_url": "http://acme.my.salesforce.com"}}, connector.Deps{})
	if connector.KindOf(err) != connector.KindConfig {
		t.Errorf("http instance_url accepted: %v", err)
	}
	_, err = New(connector.Config{Values: map[string]any{"instance_url": "https://a.example", "auth_mode": "jwt_bearer"},
		Secrets: map[string]string{"private_key_pem": "nope"}}, connector.Deps{})
	if connector.KindOf(err) != connector.KindConfig {
		t.Errorf("bad key accepted: %v", err)
	}
}
