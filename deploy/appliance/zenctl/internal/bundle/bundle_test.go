package bundle

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/sign"
)

func setup(t *testing.T) (stage string, kr sign.Keyring, keyBase string) {
	t.Helper()
	dir := t.TempDir()
	stage = filepath.Join(dir, "stage")
	for name, body := range map[string]string{
		"stack/docker-compose.yml": "services: {}\n",
		"stack/migrate.sh":         "#!/bin/sh\necho ok\n",
		"images/images.tar":        strings.Repeat("layer", 1000),
	} {
		p := filepath.Join(stage, name)
		os.MkdirAll(filepath.Dir(p), 0o755)
		mode := os.FileMode(0o644)
		if strings.HasSuffix(name, ".sh") {
			mode = 0o755
		}
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	keyBase = filepath.Join(dir, "key")
	pub, err := sign.Generate(keyBase, "test")
	if err != nil {
		t.Fatal(err)
	}
	kr = sign.Keyring{}
	kr.Add(pub)
	return stage, kr, keyBase
}

func build(t *testing.T, stage, keyBase, ver string) string {
	t.Helper()
	priv, err := sign.LoadPrivate(keyBase)
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "b.zcb")
	if _, err := Create(stage, Meta{Product: "zenconnect", Version: ver}, priv, out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestRoundTrip(t *testing.T) {
	stage, kr, key := setup(t)
	b := build(t, stage, key, "1.2.3")
	dest := filepath.Join(t.TempDir(), "x")
	m, _, err := Extract(b, kr, dest)
	if err != nil {
		t.Fatal(err)
	}
	if m.Version != "1.2.3" || len(m.Files) != 3 {
		t.Fatalf("manifest %+v", m)
	}
	st, err := os.Stat(filepath.Join(dest, "stack/migrate.sh"))
	if err != nil || st.Mode().Perm() != 0o755 {
		t.Fatalf("exec bit lost: %v %v", st.Mode(), err)
	}
}

// rewrite copies a bundle, letting edit change each entry's header and body.
func rewrite(t *testing.T, src string, edit func(h *tar.Header, body []byte) (*tar.Header, []byte)) string {
	t.Helper()
	f, _ := os.Open(src)
	defer f.Close()
	gz, _ := gzip.NewReader(f)
	tr := tar.NewReader(gz)
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		body, _ := io.ReadAll(tr)
		h, body = edit(h, body)
		if h == nil {
			continue
		}
		h.Size = int64(len(body))
		tw.WriteHeader(h)
		tw.Write(body)
	}
	tw.Close()
	gw.Close()
	out := filepath.Join(t.TempDir(), "bad.zcb")
	os.WriteFile(out, buf.Bytes(), 0o644)
	return out
}

func TestRejectsTampering(t *testing.T) {
	stage, kr, key := setup(t)
	good := build(t, stage, key, "1.0.0")
	cases := map[string]func(h *tar.Header, b []byte) (*tar.Header, []byte){
		"corrupted image": func(h *tar.Header, b []byte) (*tar.Header, []byte) {
			if h.Name == "images/images.tar" {
				b[10] ^= 0xff
			}
			return h, b
		},
		"altered manifest": func(h *tar.Header, b []byte) (*tar.Header, []byte) {
			if h.Name == ManifestName {
				b = bytes.Replace(b, []byte(`"1.0.0"`), []byte(`"9.0.0"`), 1)
			}
			return h, b
		},
		"missing file": func(h *tar.Header, b []byte) (*tar.Header, []byte) {
			if h.Name == "stack/migrate.sh" {
				return nil, nil
			}
			return h, b
		},
		"extra file": func(h *tar.Header, b []byte) (*tar.Header, []byte) {
			if h.Name == "stack/migrate.sh" {
				h.Name = "stack/evil.sh"
			}
			return h, b
		},
		"symlink": func(h *tar.Header, b []byte) (*tar.Header, []byte) {
			if h.Name == "stack/migrate.sh" {
				h.Typeflag = tar.TypeSymlink
				h.Linkname = "/etc/shadow"
				return h, nil
			}
			return h, b
		},
	}
	for name, edit := range cases {
		t.Run(name, func(t *testing.T) {
			bad := rewrite(t, good, edit)
			dest := filepath.Join(t.TempDir(), "x")
			if _, _, err := Extract(bad, kr, dest); err == nil {
				t.Fatal("tampered bundle accepted")
			} else {
				t.Log(err)
			}
			if _, err := os.Stat(dest); !os.IsNotExist(err) {
				t.Fatal("failed extract left files behind")
			}
		})
	}
	// Truncated file (e.g. an interrupted copy to a USB stick).
	data, _ := os.ReadFile(good)
	trunc := filepath.Join(t.TempDir(), "t.zcb")
	os.WriteFile(trunc, data[:len(data)/2], 0o644)
	if _, _, err := Extract(trunc, kr, filepath.Join(t.TempDir(), "y")); err == nil {
		t.Fatal("truncated bundle accepted")
	}
}

func TestRejectsUntrustedKey(t *testing.T) {
	stage, _, key := setup(t)
	b := build(t, stage, key, "1.0.0")
	_, other, _ := setup(t)
	if _, _, err := Extract(b, other, filepath.Join(t.TempDir(), "x")); err == nil || !strings.Contains(err.Error(), "not trusted") {
		t.Fatalf("want untrusted-key error, got %v", err)
	}
}

func TestSafePath(t *testing.T) {
	for _, p := range []string{"../x", "/etc/passwd", "a/../../b", "a//b", "./a", "a/./b", "manifest.json", ""} {
		if safePath(p) {
			t.Errorf("%q should be unsafe", p)
		}
	}
	if !safePath("stack/telephony/kamailio/kamailio.cfg.tpl") {
		t.Error("normal path rejected")
	}
}
