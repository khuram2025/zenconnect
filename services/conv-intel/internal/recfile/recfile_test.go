package recfile

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const rel = "acme.test/20261222/call-1.wav"

func key(b byte) string { return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{b}, 32)) }

func ring(t *testing.T, spec string) *Keys {
	t.Helper()
	k, err := ParseKeys(spec)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func data(n int) []byte {
	b := make([]byte, n)
	r := rand.New(rand.NewPCG(1, uint64(n)))
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

func seal(t *testing.T, k *Keys, plain []byte) string {
	t.Helper()
	var buf bytes.Buffer
	if err := k.Encrypt(&buf, bytes.NewReader(plain), int64(len(plain)), rel); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "x.wav")
	if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRoundTripAndJumps(t *testing.T) {
	k := ring(t, "k1:"+key(1))
	for _, n := range []int{0, 1, 44, partSize - 1, partSize, partSize + 1, 3*partSize + 777} {
		plain := data(n)
		p := seal(t, k, plain)
		raw, _ := os.ReadFile(p)
		if n > 40 && bytes.Contains(raw, plain[:40]) {
			t.Fatalf("%d: plain audio is still in the file", n)
		}
		f, err := k.Open(p, rel)
		if err != nil {
			t.Fatal(n, err)
		}
		got, err := io.ReadAll(f)
		if err != nil || !bytes.Equal(got, plain) || f.Size() != int64(n) || f.KeyID() != "k1" {
			t.Fatalf("%d: read back %d bytes, err %v", n, len(got), err)
		}
		for range 20 {
			if n == 0 {
				break
			}
			at := rand.IntN(n)
			ln := min(n-at, 1+rand.IntN(partSize+10))
			if _, err := f.Seek(int64(at), io.SeekStart); err != nil {
				t.Fatal(err)
			}
			b := make([]byte, ln)
			if _, err := io.ReadFull(f, b); err != nil || !bytes.Equal(b, plain[at:at+ln]) {
				t.Fatalf("%d: range %d+%d differs (%v)", n, at, ln, err)
			}
		}
		f.Close()
	}
}

func TestPlainFilesStillOpen(t *testing.T) {
	for _, n := range []int{0, 3, 200_000} {
		p := filepath.Join(t.TempDir(), "x.wav")
		_ = os.WriteFile(p, data(n), 0o600)
		f, err := (*Keys)(nil).Open(p, rel)
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(f)
		if err != nil || !bytes.Equal(got, data(n)) || f.KeyID() != "" {
			t.Fatalf("plain file of %d bytes: %v", n, err)
		}
		f.Close()
	}
}

func TestWrongKeyPathAndDamage(t *testing.T) {
	k := ring(t, "k1:"+key(1))
	plain := data(partSize*2 + 100)
	p := seal(t, k, plain)
	if _, err := ring(t, "").Open(p, rel); !errors.Is(err, ErrNoKey) {
		t.Fatal("without the key:", err)
	}
	if _, err := ring(t, "k1:"+key(2)).Open(p, rel); !errors.Is(err, ErrDamaged) {
		t.Fatal("other key with the same id:", err)
	}
	if _, err := k.Open(p, "globex.test/20261222/call-1.wav"); !errors.Is(err, ErrDamaged) {
		t.Fatal("moved to another company:", err)
	}
	raw, _ := os.ReadFile(p)
	for name, change := range map[string]func([]byte) []byte{
		"cut at a part":  func(b []byte) []byte { return b[:headerSize+partSize+tagSize] },
		"cut and header": func(b []byte) []byte { b[111], b[110], b[109] = 0, 0, 1; return b[:headerSize+partSize+tagSize] },
		"short header":   func(b []byte) []byte { return b[:50] },
		"longer":         func(b []byte) []byte { return append(b, 0) },
	} {
		_ = os.WriteFile(p, change(bytes.Clone(raw)), 0o600)
		if _, err := k.Open(p, rel); !errors.Is(err, ErrDamaged) {
			t.Fatal(name, err)
		}
	}
	// one changed byte, and two parts swapped
	flip := bytes.Clone(raw)
	flip[headerSize+partSize+tagSize+5] ^= 1
	swap := bytes.Clone(raw)
	copy(swap[headerSize:], raw[headerSize+partSize+tagSize:headerSize+2*(partSize+tagSize)])
	for _, b := range [][]byte{flip, swap} {
		_ = os.WriteFile(p, b, 0o600)
		f, err := k.Open(p, rel)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.ReadAll(f); !errors.Is(err, ErrDamaged) {
			t.Fatal("changed audio was read:", err)
		}
		f.Close()
	}
}

func TestKeyRing(t *testing.T) {
	old := ring(t, "k1:"+key(1))
	p := seal(t, old, data(10))
	both := ring(t, "k2:"+key(2)+", k1:"+key(1))
	if both.Current() != "k2" {
		t.Fatal(both.Current())
	}
	f, err := both.Open(p, rel)
	if err != nil || f.KeyID() != "k1" {
		t.Fatal(err)
	}
	f.Close()
	for _, bad := range []string{"k1", "k1:abc", "k1:" + key(1)[:20], "a b:" + key(1), "k1:" + key(1) + ",k1:" + key(2)} {
		if _, err := ParseKeys(bad); err == nil {
			t.Fatal("accepted", bad)
		} else if strings.Contains(err.Error(), key(1)) {
			t.Fatal("the error shows the key")
		}
	}
	if err := ring(t, "").Encrypt(io.Discard, strings.NewReader(""), 0, rel); !errors.Is(err, ErrNoKey) {
		t.Fatal(err)
	}
}

// The file web-admin and conv-intel must also be able to read. Regenerate with UPDATE_VECTOR=1.
func TestSharedVector(t *testing.T) {
	type vector struct {
		Keys, Rel, Plain, File string
	}
	path := "testdata/vector.json"
	k := ring(t, "k1:"+key(7))
	plain := bytes.Repeat([]byte("ZenConnect recording. "), 4000) // 88,000 bytes: two parts
	if os.Getenv("UPDATE_VECTOR") != "" {
		var buf bytes.Buffer
		h := make([]byte, headerSize)
		copy(h[40:52], bytes.Repeat([]byte{9}, 12))
		if err := k.encrypt(&buf, bytes.NewReader(plain), int64(len(plain)), rel, h, bytes.Repeat([]byte{5}, 32)); err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(vector{"k1:" + key(7), rel, base64.StdEncoding.EncodeToString(plain[:22]), base64.StdEncoding.EncodeToString(buf.Bytes())})
		_ = os.MkdirAll("testdata", 0o755)
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var v vector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	file, _ := base64.StdEncoding.DecodeString(v.File)
	p := filepath.Join(t.TempDir(), "v")
	_ = os.WriteFile(p, file, 0o600)
	f, err := ring(t, v.Keys).Open(p, v.Rel)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := io.ReadAll(f)
	if err != nil || !bytes.Equal(got, plain) {
		t.Fatal("vector does not read back", err)
	}
}
