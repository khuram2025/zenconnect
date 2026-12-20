package auth

import (
	"crypto/ed25519"
	"encoding/hex"
	"testing"
)

func TestServiceSigner(t *testing.T) {
	seed := make([]byte, ed25519.SeedSize)
	seed[0] = 7
	sign, err := ServiceSigner(hex.EncodeToString(seed), "svc-1", "svc", "ai-gateway")
	if err != nil {
		t.Fatal(err)
	}
	tok, err := sign(t.Context(), "11111111-1111-1111-1111-111111111111")
	if err != nil {
		t.Fatal(err)
	}
	pub := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	v := &Verifier{Keys: StaticKeys{"svc-1": pub}, Issuer: "zenconnect", Audience: "ai-gateway"}
	c, err := v.Verify(t.Context(), tok)
	if err != nil || c.Subject != "service:svc" || c.TenantID != "11111111-1111-1111-1111-111111111111" || c.Expiry-c.IssuedAt != 60 {
		t.Fatal(c, err)
	}
	if other, _ := sign(t.Context(), "x"); other == tok {
		t.Fatal("tokens repeat")
	}
	for _, bad := range []string{"", "zz", hex.EncodeToString(seed[:16])} {
		if _, err := ServiceSigner(bad, "k", "s", "a"); err == nil {
			t.Errorf("seed %q accepted", bad)
		}
	}
}
