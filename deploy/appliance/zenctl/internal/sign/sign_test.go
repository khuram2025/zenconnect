package sign

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSignVerify(t *testing.T) {
	dir := t.TempDir()
	base := filepath.Join(dir, "release")
	pub, err := Generate(base, "test key")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Generate(base, "again"); err == nil {
		t.Fatal("Generate must not overwrite an existing private key")
	}
	priv, err := LoadPrivate(base)
	if err != nil {
		t.Fatal(err)
	}
	kr := Keyring{}
	if err := kr.LoadDir(dir); err != nil {
		t.Fatal(err)
	}
	if _, ok := kr[pub.ID()]; !ok {
		t.Fatal("public key not loaded")
	}
	msg := []byte(`{"version":"1.0.0"}`)
	sig, err := Sign(priv, msg)
	if err != nil {
		t.Fatal(err)
	}
	if id, err := kr.Verify(msg, sig); err != nil || id != pub.ID() {
		t.Fatalf("verify: %v %v", id, err)
	}
	if _, err := kr.Verify([]byte(`{"version":"9.0.0"}`), sig); err == nil {
		t.Fatal("altered message must fail")
	}
	if _, err := (Keyring{}).Verify(msg, sig); err == nil || !strings.Contains(err.Error(), "not trusted") {
		t.Fatalf("untrusted key must fail: %v", err)
	}
}

func TestLoadPrivateRejectsOpenPermissions(t *testing.T) {
	base := filepath.Join(t.TempDir(), "k")
	if _, err := Generate(base, ""); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(base, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadPrivate(base); err == nil {
		t.Fatal("0644 private key must be refused")
	}
}
