package secrets

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"testing"
)

func key() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.StdEncoding.EncodeToString(b)
}

func TestSealOpenAndRotation(t *testing.T) {
	k1, k2 := key(), key()
	old, err := Parse("k1:" + k1)
	if err != nil {
		t.Fatal(err)
	}
	kid, ct, err := old.Seal("t1", "c1", map[string]string{"client_secret": "s3cr3t"})
	if err != nil || kid != "k1" || bytes.Contains(ct, []byte("s3cr3t")) {
		t.Fatalf("seal: %s %v", kid, err)
	}
	// After rotation the new key encrypts and the old key still decrypts.
	rotated, _ := Parse("k2:" + k2 + ",k1:" + k1)
	m, err := rotated.Open("t1", "c1", kid, ct)
	if err != nil || m["client_secret"] != "s3cr3t" {
		t.Fatalf("open after rotation: %v %v", m, err)
	}
	if kid2, _, _ := rotated.Seal("t1", "c1", m); kid2 != "k2" {
		t.Errorf("active key %s", kid2)
	}
	// Bound to tenant and connection: copying a ciphertext elsewhere fails.
	if _, err := rotated.Open("t2", "c1", kid, ct); err == nil {
		t.Error("decrypted under another tenant")
	}
	if _, err := rotated.Open("t1", "c2", kid, ct); err == nil {
		t.Error("decrypted under another connection")
	}
	ct[len(ct)-1] ^= 1
	if _, err := rotated.Open("t1", "c1", kid, ct); err == nil {
		t.Error("tampered ciphertext decrypted")
	}
}

func TestParseRejectsBadKeys(t *testing.T) {
	for _, s := range []string{"k1", "k1:short", ":" + key(), "k1:" + key() + ",k1:" + key()} {
		if _, err := Parse(s); err == nil {
			t.Errorf("accepted %q", s)
		}
	}
	b, err := Parse("")
	if err != nil || b.Enabled() {
		t.Fatal("empty spec")
	}
	if _, _, err := b.Seal("t", "c", map[string]string{"a": "b"}); err != ErrNoKey {
		t.Errorf("seal without key: %v", err)
	}
}
