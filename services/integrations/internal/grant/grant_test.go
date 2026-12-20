package grant

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

// Same vector as services/ai-gateway/internal/grant: both services must hash
// arguments to the same bytes, or every grant fails.
func TestCanonicalMatchesTheGateway(t *testing.T) {
	h, err := ArgsHash([]byte(`{"subject":"Printer <3F> broken","amount":50.10,"tags":["a","b"]}`))
	if err != nil || h != gatewayVector {
		t.Fatalf("hash %s, want %s (%v)", h, gatewayVector, err)
	}
}

func sign(priv ed25519.PrivateKey, kid, typ string, c map[string]any) string {
	h, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": typ, "kid": kid})
	p, _ := json.Marshal(c)
	in := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
	return in + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(in)))
}

func TestConsume(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	now := time.Unix(1_800_000_000, 0)
	v := &Verifier{Keys: map[string]ed25519.PublicKey{"ai-gateway": pub}, Now: func() time.Time { return now }}
	args := []byte(`{"subject":"abc"}`)
	h, _ := ArgsHash(args)
	claims := func(mut func(map[string]any)) map[string]any {
		c := map[string]any{"iss": Issuer, "aud": Audience, "sub": "service:ai-gateway", "tid": "t1", "jti": "g1",
			"iat": now.Unix(), "exp": now.Add(time.Minute).Unix(), "tool": "create_ticket", "args_sha256": h, "effect": "confirm"}
		if mut != nil {
			mut(c)
		}
		return c
	}
	bad := map[string]string{
		"wrong typ":    sign(priv, "ai-gateway", "JWT", claims(nil)),
		"unknown kid":  sign(priv, "voice-agent", Type, claims(nil)),
		"wrong issuer": sign(priv, "ai-gateway", Type, claims(func(c map[string]any) { c["iss"] = "zenconnect" })),
		"too long":     sign(priv, "ai-gateway", Type, claims(func(c map[string]any) { c["exp"] = now.Add(10 * time.Minute).Unix() })),
		"expired": sign(priv, "ai-gateway", Type, claims(func(c map[string]any) {
			c["iat"], c["exp"] = now.Add(-2*time.Minute).Unix(), now.Add(-time.Minute).Unix()
		})),
		"no jti":       sign(priv, "ai-gateway", Type, claims(func(c map[string]any) { delete(c, "jti") })),
		"other args":   sign(priv, "ai-gateway", Type, claims(func(c map[string]any) { c["args_sha256"] = "00" })),
		"other tenant": sign(priv, "ai-gateway", Type, claims(func(c map[string]any) { c["tid"] = "t2" })),
		"garbage":      "a.b.c",
		"not three":    "abc",
	}
	for name, tok := range bad {
		if _, err := v.Consume(tok, "t1", "create_ticket", args); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err %v", name, err)
		}
	}
	good := sign(priv, "ai-gateway", Type, claims(nil))
	c, err := v.Consume(good, "t1", "create_ticket", []byte(` { "subject" : "abc" } `))
	if err != nil || c.ID != "g1" {
		t.Fatalf("good grant: %v %+v", err, c)
	}
	if _, err := v.Consume(good, "t1", "create_ticket", args); !errors.Is(err, ErrUsed) {
		t.Fatalf("replay: %v", err)
	}
	// Used ids are forgotten after expiry (memory stays bounded).
	now = now.Add(5 * time.Minute)
	other := sign(priv, "ai-gateway", Type, claims(func(c map[string]any) {
		c["jti"], c["iat"], c["exp"] = "g2", now.Unix(), now.Add(time.Minute).Unix()
	}))
	if _, err := v.Consume(other, "t1", "create_ticket", args); err != nil {
		t.Fatal(err)
	}
	if len(v.used) != 1 {
		t.Errorf("used ids kept: %d", len(v.used))
	}
	var nilV *Verifier
	if _, err := nilV.Consume(good, "t1", "create_ticket", args); !errors.Is(err, ErrInvalid) {
		t.Errorf("nil verifier: %v", err)
	}
}

// gatewayVector is the AI gateway's hash of the shared test arguments.
const gatewayVector = "b934c8516624a1203edba71b36afc0f9f083570c4a4f5da29cc2e99c467baa85"
