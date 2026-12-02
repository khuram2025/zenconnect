package secrets

import (
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func key() string {
	b := make([]byte, 32)
	rand.Read(b)
	return base64.StdEncoding.EncodeToString(b)
}

func TestSealOpenBindsRow(t *testing.T) {
	k1 := key()
	s, err := NewSealer("k1", k1, "")
	if err != nil {
		t.Fatal(err)
	}
	aad := SIPSecretAAD("6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f", 7)
	v, err := s.Seal([]byte("pw-123"), aad)
	if err != nil || v.KeyID != "k1" || len(v.Nonce) != 12 {
		t.Fatalf("seal: %v %+v", err, v)
	}
	pt, err := s.Open(v, aad)
	if err != nil || string(pt) != "pw-123" {
		t.Fatalf("open: %v %q", err, pt)
	}
	// The same ciphertext copied to another subscriber or tenant must not open.
	if _, err := s.Open(v, SIPSecretAAD("6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f", 8)); err == nil {
		t.Fatal("opened with another subscriber id")
	}
	if _, err := s.Open(v, SIPSecretAAD("00000000-2d3a-4b5c-8d9e-0a1b2c3d4e5f", 7)); err == nil {
		t.Fatal("opened with another tenant")
	}
	// After rotation the old key still opens old rows.
	s2, err := NewSealer("k2", key(), "k1:"+k1)
	if err != nil {
		t.Fatal(err)
	}
	if pt, err := s2.Open(v, aad); err != nil || string(pt) != "pw-123" {
		t.Fatalf("old key: %v", err)
	}
	if v2, _ := s2.Seal([]byte("x"), aad); v2.KeyID != "k2" {
		t.Fatal("new rows must use the current key")
	}
	// Unknown key id.
	s3, _ := NewSealer("k9", key(), "")
	if _, err := s3.Open(v, aad); err != ErrUnknownKey {
		t.Fatalf("want ErrUnknownKey, got %v", err)
	}
}

func TestBadKeys(t *testing.T) {
	for _, k := range []string{"", "not base64!", base64.StdEncoding.EncodeToString([]byte("short"))} {
		if _, err := NewSealer("k1", k, ""); err == nil {
			t.Errorf("accepted key %q", k)
		}
	}
	if _, err := NewSealer("k1", key(), "nocolon"); err == nil {
		t.Error("accepted bad old-key list")
	}
}

func TestHA1MatchesKamailio(t *testing.T) {
	ha1, ha1b := HA1("1001", "acme.local", "secret")
	if ha1 != "d44898acf9713b3d80f0f44195b767a8" || ha1b != "bdd74de62908b1b4042083990e57c8b3" {
		t.Fatalf("got %s %s", ha1, ha1b)
	}
}

func TestPasswordAlphabet(t *testing.T) {
	for i := 0; i < 200; i++ {
		p, err := Password(24)
		if err != nil || len(p) != 24 || strings.ContainsAny(p, "\"'&<>#:;= \\") {
			t.Fatalf("bad password %q %v", p, err)
		}
	}
	a, _ := Token()
	b, _ := Token()
	if a == b || len(a) != 43 {
		t.Fatal("tokens must be random 256-bit values")
	}
	if string(HashToken(a)) == string(HashToken(b)) || len(HashToken(a)) != 32 {
		t.Fatal("hash")
	}
}
