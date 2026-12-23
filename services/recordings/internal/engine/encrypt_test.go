package engine

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
)

// A standby takes a file again when its size or its time differs. Under a new key the size is the same, so the time must
// differ. It stays before that of a whole recording, which a returning server sends only in place of an older part.
func TestStandbySeesANewKey(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.wav")
	audio := bytes.Repeat([]byte("RIFF audio "), 9000)
	at := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.WriteFile(path, audio, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	key := func(c string) string { return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte(c), 32)) }
	e := &Engine{RecordingsDir: dir}
	var last os.FileInfo
	for i, spec := range []string{"k1:" + key("a"), "k2:" + key("b") + ",k1:" + key("a"), "k3:" + key("c") + ",k2:" + key("b")} {
		var err error
		if e.Keys, err = recfile.ParseKeys(spec); err != nil {
			t.Fatal(err)
		}
		if _, _, err := e.rewrite("a.wav", nil, e.Keys.Current()); err != nil {
			t.Fatal(err)
		}
		st, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if last != nil && (st.Size() != last.Size() || !st.ModTime().After(last.ModTime())) {
			t.Fatalf("change %d: %d bytes at %v after %d at %v", i, st.Size(), st.ModTime(), last.Size(), last.ModTime())
		}
		if late := st.ModTime().Sub(at); late <= 0 || late > time.Duration(i+1)*time.Millisecond {
			t.Fatalf("change %d moved the time by %v", i, late)
		}
		last = st
	}
	if _, _, err := e.rewrite("a.wav", nil, ""); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); !bytes.Equal(b, audio) {
		t.Fatal("not the same audio")
	}
}
