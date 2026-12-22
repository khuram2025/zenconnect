package ha

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// treeSource serves a tree from this machine, through the same list the network carries.
type treeSource struct {
	t   Tree
	cut bool
}

func (s treeSource) List(_ context.Context, _ string, since time.Time) ([]fileInfo, error) {
	var b bytes.Buffer
	if err := s.t.writeList(&b, since); err != nil {
		return nil, err
	}
	if s.cut {
		b.Truncate(b.Len() / 2)
	}
	return readList(&b)
}

func (s treeSource) Open(_ context.Context, _, p string) (io.ReadCloser, error) {
	f, err := os.Open(filepath.Join(s.t.Path, p))
	if os.IsNotExist(err) {
		return nil, errGone
	}
	return f, err
}

func put(t *testing.T, dir, name, body string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func body(dir, name string) string {
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return "-"
	}
	return string(b)
}

func TestPull(t *testing.T) {
	a, b, ctx := t.TempDir(), t.TempDir(), context.Background()
	put(t, a, "x/one.wav", "one", 0o640)
	put(t, a, ".env", "SECRET=1", 0o600)
	put(t, a, "db/live.db", "a", 0o600)
	if err := os.Symlink("x/one.wav", filepath.Join(a, "link")); err != nil {
		t.Fatal(err)
	}
	put(t, b, "old.wav", "gone at the source", 0o600)
	put(t, b, "x/dir-there-file-here/f", "", 0o600)
	put(t, b, "db/live.db", "b", 0o600)
	src := treeSource{t: Tree{Name: "t", Path: a, Skip: []string{"db"}}}
	dst := Tree{Name: "t", Path: b, Skip: []string{"db"}}

	// A list that ends too early must not remove anything.
	if _, err := dst.pull(ctx, treeSource{t: src.t, cut: true}, time.Time{}, true); err == nil {
		t.Fatal("took half a list")
	}
	if body(b, "old.wav") == "-" {
		t.Fatal("removed a file on half a list")
	}

	if _, err := dst.pull(ctx, src, time.Time{}, true); err != nil {
		t.Fatal(err)
	}
	if body(b, "x/one.wav") != "one" || body(b, "link") != "one" || body(b, "old.wav") != "-" || body(b, "db/live.db") != "b" {
		t.Error("the copy is not the same")
	}
	if fi, _ := os.Stat(filepath.Join(b, ".env")); fi.Mode().Perm() != 0o600 {
		t.Errorf(".env has mode %v", fi.Mode())
	}
	if n, err := dst.pull(ctx, src, time.Time{}, true); err != nil || n != 0 {
		t.Errorf("a second copy copied %d (%v)", n, err)
	}

	// Only what changed, and nothing is removed.
	since := time.Now()
	put(t, a, "y/two.wav", "two", 0o640)
	put(t, b, "mine.wav", "mine", 0o600)
	if _, err := dst.pull(ctx, src, since.Add(-time.Millisecond), false); err != nil {
		t.Fatal(err)
	}
	if body(b, "y/two.wav") != "two" || body(b, "mine.wav") != "mine" {
		t.Error("the change did not arrive, or more than that happened")
	}
}

func TestListCannotLeaveTheTree(t *testing.T) {
	for _, p := range []string{"../x", "/etc/passwd", "a/../../x", ""} {
		list := `{"p":"` + p + `","m":420}` + "\n" + `{"p":"."}` + "\n"
		if _, err := readList(strings.NewReader(list)); err == nil {
			t.Errorf("path %q accepted", p)
		}
	}
	// A link in the tree that points out of it is not followed when writing.
	a, b, out := t.TempDir(), t.TempDir(), t.TempDir()
	put(t, a, "l/f", "x", 0o600)
	if err := os.Symlink(out, filepath.Join(b, "l")); err != nil {
		t.Fatal(err)
	}
	if _, err := (Tree{Path: b}).pull(context.Background(), treeSource{t: Tree{Path: a}}, time.Time{}, true); err != nil {
		t.Fatal(err)
	}
	if body(out, "f") != "-" || body(b, "l/f") != "x" {
		t.Error("wrote through a link out of the tree")
	}
}

func TestRescue(t *testing.T) {
	a, b := t.TempDir(), t.TempDir() // a is at work now, b was
	put(t, a, "both.wav", "x", 0o600)
	put(t, b, "both.wav", "x", 0o600)
	put(t, b, "deleted-long-ago.wav", "x", 0o600)
	old := time.Now().Add(-time.Hour)
	os.Chtimes(filepath.Join(b, "deleted-long-ago.wav"), old, old)
	put(t, b, "last.wav", "x", 0o600)
	var sent []string
	n, err := Tree{Path: b}.rescue(context.Background(), treeSource{t: Tree{Path: a}}, time.Now().Add(-5*time.Minute),
		func(_ context.Context, _ string, e fileInfo, _ io.Reader) error {
			sent = append(sent, e.Path)
			return nil
		})
	if err != nil || n != 1 || sent[0] != "last.wav" {
		t.Errorf("sent %v, %v", sent, err)
	}
}
