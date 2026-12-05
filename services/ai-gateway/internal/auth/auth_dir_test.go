package auth

import (
	"crypto/ed25519"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadJWKSDir(t *testing.T) {
	dir := t.TempDir()
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	if err := os.WriteFile(filepath.Join(dir, "conv-intel.json"), JWKSFor(pub, "conv-intel"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "README.txt"), []byte("ignored"), 0o644)
	webPub, _, _ := ed25519.GenerateKey(rand.Reader)
	k, err := LoadJWKSDir(dir, StaticKeys{"web": webPub})
	if err != nil || len(k) != 2 || k["conv-intel"] == nil {
		t.Fatal(k, err)
	}
	if _, err := LoadJWKSDir(dir, StaticKeys{"conv-intel": webPub}); err == nil {
		t.Fatal("duplicate kid accepted")
	}
	m := Merged{StaticKeys{"web": webPub}, k}
	all, _ := m.Keys(t.Context())
	if len(all) != 2 {
		t.Fatal(all)
	}
}
