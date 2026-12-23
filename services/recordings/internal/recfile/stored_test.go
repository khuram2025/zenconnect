package recfile

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestStoredKey(t *testing.T) {
	dir := t.TempDir()
	k, err := ParseKeys("k1:" + "YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=")
	if err != nil {
		t.Fatal(err)
	}
	var enc bytes.Buffer
	if err := k.Encrypt(&enc, bytes.NewReader([]byte("RIFF audio")), 10, "a/b.wav"); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		body []byte
		key  string
		bad  bool
	}{"encrypted": {enc.Bytes(), "k1", false}, "plain": {[]byte("RIFF audio"), "", false}, "empty": {nil, "", false}, "cut": {enc.Bytes()[:9], "", true}} {
		p := filepath.Join(dir, name)
		_ = os.WriteFile(p, c.body, 0o600)
		if key, err := StoredKey(p); key != c.key || errors.Is(err, ErrDamaged) != c.bad {
			t.Errorf("%s: %q, %v", name, key, err)
		}
	}
	if _, err := StoredKey(filepath.Join(dir, "none")); !errors.Is(err, os.ErrNotExist) {
		t.Error(err)
	}
}
