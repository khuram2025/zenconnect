package grant

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestCanonicalIgnoresSpacingOrderAndEscapes(t *testing.T) {
	a, _ := ArgsHash([]byte(`{"subject":"Printer <3F> broken","amount":50.10,"tags":["a","b"]}`))
	b, _ := ArgsHash([]byte("{ \"tags\" : [\"a\",\"b\"], \"amount\": 50.1, \"subject\": \"Printer \\u003c3F\\u003e broken\" }"))
	if a != b {
		t.Fatalf("hashes differ: %s vs %s", a, b)
	}
	c, _ := ArgsHash([]byte(`{"subject":"Printer <3F> broken","amount":51,"tags":["a","b"]}`))
	if a == c {
		t.Fatal("different arguments gave the same hash")
	}
	got, _ := Canonical([]byte(`{"b":1,"a":"<x>"}`))
	if string(got) != `{"a":"<x>","b":1}` {
		t.Fatalf("canonical = %s", got)
	}
	empty, _ := Canonical(nil)
	if string(empty) != `{}` {
		t.Fatalf("empty canonical = %s", empty)
	}
}

func TestIssueSignsAVerifiableGrant(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(nil)
	now := time.Unix(1_800_000_000, 0)
	s := &Signer{Key: priv, Kid: "ai-gateway", Now: func() time.Time { return now }}
	tok, c, err := s.Issue(Claims{TenantID: "t", ID: "g1", Tool: "create_ticket", Effect: "confirm", CallerConfirmed: true},
		[]byte(`{"subject":"x"}`))
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("not a compact JWS: %q", tok)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	if !ed25519.Verify(priv.Public().(ed25519.PublicKey), []byte(parts[0]+"."+parts[1]), sig) {
		t.Fatal("signature does not verify")
	}
	var hdr map[string]string
	hb, _ := base64.RawURLEncoding.DecodeString(parts[0])
	_ = json.Unmarshal(hb, &hdr)
	if hdr["typ"] != Type || hdr["kid"] != "ai-gateway" || hdr["alg"] != "EdDSA" {
		t.Fatalf("header = %v", hdr)
	}
	want, _ := ArgsHash([]byte(`{"subject":"x"}`))
	if c.ArgsSHA256 != want || c.Issuer != Issuer || c.Audience != Audience || c.Expiry-c.IssuedAt != 60 {
		t.Fatalf("claims = %+v", c)
	}
	if c.Approvals == nil {
		t.Fatal("approvals must encode as [] not null")
	}
}

func TestNoKeyNoGrant(t *testing.T) {
	var s *Signer
	if _, _, err := s.Issue(Claims{}, nil); err == nil {
		t.Fatal("nil signer issued a grant")
	}
}

// Same vector as services/integrations/internal/grant: both services must hash
// arguments to the same bytes, or every grant fails.
func TestCanonicalVectorSharedWithIntegrations(t *testing.T) {
	h, err := ArgsHash([]byte(`{"subject":"Printer <3F> broken","amount":50.10,"tags":["a","b"]}`))
	if err != nil || h != "b934c8516624a1203edba71b36afc0f9f083570c4a4f5da29cc2e99c467baa85" {
		t.Fatalf("hash %s (%v): integrations expects the same value", h, err)
	}
}
