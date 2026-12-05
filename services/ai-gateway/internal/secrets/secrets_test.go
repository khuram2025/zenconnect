package secrets

import (
	"strings"
	"testing"
)

const k1 = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
const k2 = "k2:HxwdHh8AAQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRo="

func TestSealOpenAndBinding(t *testing.T) {
	k, err := Parse(k1)
	if err != nil {
		t.Fatal(err)
	}
	id, ct, err := k.Seal("sk-or-v1-secret-value-1234", "cred|a|tenant-1")
	if err != nil || id != "k1" {
		t.Fatal(id, err)
	}
	if strings.Contains(string(ct), "secret-value") {
		t.Fatal("ciphertext contains the plaintext")
	}
	pt, err := k.Open(id, ct, "cred|a|tenant-1")
	if err != nil || pt != "sk-or-v1-secret-value-1234" {
		t.Fatal(pt, err)
	}
	// Moved to another row or tenant: does not open.
	if _, err := k.Open(id, ct, "cred|a|tenant-2"); err == nil {
		t.Fatal("opened with the wrong associated data")
	}
	ct[len(ct)-1] ^= 1
	if _, err := k.Open(id, ct, "cred|a|tenant-1"); err == nil {
		t.Fatal("opened a tampered ciphertext")
	}
}

func TestRotation(t *testing.T) {
	old, _ := Parse(k1)
	id, ct, _ := old.Seal("value-123", "aad")
	both, err := Parse(k2 + "," + k1)
	if err != nil {
		t.Fatal(err)
	}
	if pt, err := both.Open(id, ct, "aad"); err != nil || pt != "value-123" {
		t.Fatal(pt, err)
	}
	if nid, _, _ := both.Seal("x", "aad"); nid != "k2" {
		t.Fatalf("new values must use the first key, got %s", nid)
	}
}

func TestParseErrors(t *testing.T) {
	for _, s := range []string{"", "nokey", "k1:short", "bad id:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", k1 + "," + k1} {
		if _, err := Parse(s); err == nil {
			t.Errorf("Parse(%q) accepted", s)
		}
	}
	var none *Keyring
	if _, _, err := none.Seal("x", "y"); err != ErrNoKey {
		t.Fatal(err)
	}
}

func TestHintAndScrub(t *testing.T) {
	if Hint("short") != "" || Hint("sk-or-v1-0123456789abcd") != "abcd" {
		t.Fatal("hint")
	}
	key := "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX"
	got := Scrub("Incorrect API key provided: sk-proj-****************STUVWX. Also AIzaSyD0123456789abcdefg", key)
	if strings.Contains(got, "STUVWX") || strings.Contains(got, "AIzaSyD0123456789") {
		t.Fatal(got)
	}
}
