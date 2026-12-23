package ha

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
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

// shortSource simulates a normal EOF before the length from the inventory,
// for example when a file is truncated between listing and reading.
type shortSource struct{ treeSource }

func (s shortSource) Open(context.Context, string, string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("cut")), nil
}

func TestShortPullPreservesStandby(t *testing.T) {
	ctx := context.Background()
	a, b := t.TempDir(), t.TempDir()
	put(t, a, "clip.wav", "complete", 0o600)
	put(t, b, "clip.wav", "previous-copy", 0o600)
	put(t, b, "older.wav", "keep", 0o600)
	src := treeSource{t: Tree{Name: "audio", Path: a}}
	dst := Tree{Name: "audio", Path: b}
	n, err := dst.pull(ctx, shortSource{src}, time.Time{}, true)
	if err == nil || n != 0 || body(b, "clip.wav") != "previous-copy" || body(b, "older.wav") != "keep" {
		t.Fatal("short pull was accepted or changed the previous copy")
	}
	if body(b, ".zc-copy-clip.wav") != "-" {
		t.Fatal("temporary file left behind")
	}
	n, err = dst.pull(ctx, src, time.Time{}, true)
	if err != nil || n != 1 || body(b, "clip.wav") != "complete" || body(b, "older.wav") != "-" {
		t.Fatal("complete retry failed")
	}
}

func TestShortRescueCanRetry(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	e := fileInfo{Path: "voice.wav", Size: 8, Mode: 0o600, MTime: time.Now().UnixNano(), UID: os.Getuid(), GID: os.Getgid()}
	if err := store(root, e, strings.NewReader("cut")); err == nil || body(dir, e.Path) != "-" {
		t.Fatal("a short rescue must not occupy the destination")
	}
	if err := store(root, e, strings.NewReader("complete")); err != nil || body(dir, e.Path) != "complete" {
		t.Fatal("complete rescue failed")
	}
}

// broken has the paths of files that cannot be read, or only their first bytes (true).
var broken sync.Map

type cutOff struct{ io.ReadCloser }

func (c cutOff) Read(p []byte) (int, error) { return 0, errors.New("input/output error") }

func init() {
	real := openFile
	openFile = func(root *os.Root, name string) (io.ReadCloser, error) {
		f, err := real(root, name)
		if some, bad := broken.Load(filepath.Join(root.Name(), name)); bad && err == nil {
			if some.(bool) {
				return struct {
					io.Reader
					io.Closer
				}{io.MultiReader(io.LimitReader(f, 40<<10), cutOff{f}), f}, nil
			}
			return cutOff{f}, nil
		}
		return f, err
	}
}

// One file that cannot be read does not hold up the others, and nothing is removed until it is settled.
func TestPullGoesOnWithoutABadFile(t *testing.T) {
	ctx := context.Background()
	a, b := t.TempDir(), t.TempDir()
	put(t, a, "a.wav", "cannot be read", 0o600)
	put(t, a, "b.wav", "good", 0o600)
	put(t, b, "a.wav", "older copy", 0o600)
	put(t, b, "gone.wav", "removed there", 0o600)
	put(t, b, "only/here.wav", "the only one", 0o600)
	src := shortSource{treeSource{t: Tree{Name: "audio", Path: a}}}
	dst := Tree{Name: "audio", Path: b, keep: map[string]bool{"only/here.wav": true}}
	one := func(ctx context.Context, tree, p string) (io.ReadCloser, error) {
		if p == "a.wav" {
			return src.Open(ctx, tree, p)
		}
		return src.treeSource.Open(ctx, tree, p)
	}
	n, err := dst.pull(ctx, sourceFunc{src.treeSource, one}, time.Time{}, true)
	var bad *badFiles
	if !errors.As(err, &bad) || len(bad.files) != 1 || bad.files[0].Path != "a.wav" || n != 1 {
		t.Fatalf("%d copied, %v", n, err)
	}
	if body(b, "b.wav") != "good" || body(b, "gone.wav") == "-" {
		t.Fatal("the good file is missing, or something was removed too early")
	}
	dst.settled = func(p string) bool { return p == "a.wav" }
	if _, err = dst.pull(ctx, sourceFunc{src.treeSource, one}, time.Time{}, true); !errors.As(err, &bad) {
		t.Fatal(err)
	}
	if body(b, "gone.wav") != "-" || body(b, "a.wav") != "older copy" || body(b, "only/here.wav") != "the only one" {
		t.Fatal("not removed, or removed what must stay")
	}
	// A connection that breaks is not a bad file.
	lost := func(context.Context, string, string) (io.ReadCloser, error) {
		return nil, errors.New("connection refused")
	}
	put(t, a, "c.wav", "new", 0o600)
	if _, err = dst.pull(ctx, sourceFunc{src.treeSource, lost}, time.Time{}, true); err == nil || errors.As(err, &bad) {
		t.Fatalf("a lost connection: %v", err)
	}
}

type sourceFunc struct {
	treeSource
	open func(context.Context, string, string) (io.ReadCloser, error)
}

func (s sourceFunc) Open(ctx context.Context, tree, p string) (io.ReadCloser, error) {
	return s.open(ctx, tree, p)
}

// The server that returns cannot read what only it has. The good file goes over. The bad ones stay, also where the
// other server uses a file of the same name.
func TestRescueKeepsBadFiles(t *testing.T) {
	ctx := context.Background()
	for _, same := range []bool{false, true} {
		a, b := t.TempDir(), t.TempDir()
		put(t, b, "bad.sql", "bad here", 0o600)
		put(t, b, "good.sql", "good", 0o600)
		broken.Store(filepath.Join(b, "bad.sql"), false)
		if same {
			put(t, a, "bad.sql", "another", 0o600)
		}
		got := map[string]string{}
		send := func(_ context.Context, _ string, e fileInfo, r io.Reader) error {
			data, err := io.ReadAll(r)
			if err == nil {
				got[e.Path] = string(data)
			}
			return err
		}
		n, err := Tree{Path: b, SameNames: same}.rescue(ctx, treeSource{t: Tree{Path: a}}, "b", time.Time{}, send)
		var bad *badFiles
		if !errors.As(err, &bad) || len(bad.files) != 1 || n != 1 || len(got) != 1 {
			t.Fatalf("same names %t: %d sent, %v", same, n, err)
		}
		if name := bad.files[0].Path; same != strings.HasPrefix(name, "bad.sql.b-") || body(b, name) != "bad here" {
			t.Fatalf("same names %t: the original is not at %s", same, name)
		}
	}
}

type oneTree struct {
	System
	t Tree
}

func (s oneTree) Trees(context.Context) ([]Tree, error) { return []Tree{s.t}, nil }

// A disk error in the middle of a file must not look like its end, also when the file has grown.
func TestReadErrorIsNotSentAsEndOfFile(t *testing.T) {
	h := &handler{n: &Node{log: io.Discard, sys: oneTree{t: Tree{Name: "audio", Path: "/proc/self"}}}}
	srv := httptest.NewServer(http.HandlerFunc(h.file))
	defer srv.Close()
	get := func(name string) error {
		res, err := srv.Client().Get(srv.URL + "?tree=audio&path=" + name)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return errors.New(res.Status)
		}
		_, err = io.ReadAll(res.Body)
		return err
	}
	if err := get("status"); err != nil {
		t.Fatal(err)
	}
	if get("mem") == nil { // its first bytes cannot be read
		t.Fatal("the other server takes it for a whole file")
	}
}

func TestStoreEmptyAndGrowing(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, tc := range []struct {
		name, data string
		size       int64
	}{{"empty", "", 0}, {"live", "recording", 3}} {
		e := fileInfo{Path: tc.name, Size: tc.size, Mode: 0o600, MTime: time.Now().UnixNano(), UID: os.Getuid(), GID: os.Getgid()}
		if err := store(root, e, strings.NewReader(tc.data)); err != nil || body(dir, e.Path) != tc.data {
			t.Fatalf("failed to store %s file", tc.name)
		}
	}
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

	// Only what changed, and nothing is removed. The time to compare with is the file's own: the clock
	// of a file system is some milliseconds behind time.Now.
	put(t, a, "y/two.wav", "two", 0o640)
	changed, err := os.Stat(filepath.Join(a, "y/two.wav"))
	if err != nil {
		t.Fatal(err)
	}
	put(t, b, "mine.wav", "mine", 0o600)
	if _, err := dst.pull(ctx, src, changed.ModTime(), false); err != nil {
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
	// Copied while it was written here; shortened by the power cut; changed on a since.
	put(t, a, "part.wav", "x", 0o600)
	put(t, b, "part.wav", "xyz", 0o600)
	put(t, a, "cut.wav", "xyz", 0o600)
	put(t, b, "cut.wav", "", 0o600)
	put(t, a, "greeting.wav", "x", 0o600)
	put(t, b, "greeting.wav", "xyz", 0o600)
	// The same size: encrypted on both servers, and finished here a second later.
	put(t, a, "key.wav", "new key", 0o600)
	put(t, b, "key.wav", "old key", 0o600)
	put(t, a, "end.wav", "open", 0o600)
	put(t, b, "end.wav", "done", 0o600)
	minute := time.Now().Add(-time.Minute)
	os.Chtimes(filepath.Join(b, "key.wav"), minute, minute.Add(time.Millisecond))
	os.Chtimes(filepath.Join(b, "end.wav"), minute, minute.Add(time.Second))
	for _, p := range []string{filepath.Join(a, "part.wav"), filepath.Join(a, "cut.wav"), filepath.Join(b, "greeting.wav"),
		filepath.Join(a, "both.wav"), filepath.Join(b, "both.wav"), filepath.Join(a, "key.wav"), filepath.Join(a, "end.wav")} {
		os.Chtimes(p, minute, minute)
	}
	var sent []string
	n, err := Tree{Path: b}.rescue(context.Background(), treeSource{t: Tree{Path: a}}, "b", time.Now().Add(-5*time.Minute),
		func(_ context.Context, _ string, e fileInfo, _ io.Reader) error {
			sent = append(sent, e.Path)
			return nil
		})
	if err != nil || n != 3 || strings.Join(sent, " ") != "end.wav last.wav part.wav" {
		t.Errorf("sent %v, %v", sent, err)
	}
}

// Both servers write to a file of the same name: what only this one has goes under another.
func TestRescueSameNames(t *testing.T) {
	a, b := t.TempDir(), t.TempDir() // a is at work now, b was
	at := time.Now().Add(-time.Minute)
	put(t, a, "spool", "a's rows", 0o600)
	put(t, b, "spool", "b's last rows", 0o600)
	put(t, b, "spool.1", "a has this", 0o600)
	put(t, a, "spool.1", "a has this", 0o600)
	put(t, b, "empty", "", 0o600)
	put(t, b, "rejected/spool", "stays", 0o600)
	for _, d := range []string{a, b} {
		os.Chtimes(filepath.Join(d, "spool.1"), at, at)
	}
	os.Chtimes(filepath.Join(b, "spool"), at, at)
	want := fmt.Sprintf("spool.b-%d", at.UnixNano())
	src := treeSource{t: Tree{Path: a, SameNames: true}}
	send := func(_ context.Context, _ string, e fileInfo, r io.Reader) error {
		b, _ := io.ReadAll(r)
		if e.Path != want || string(b) != "b's last rows" {
			t.Errorf("sent %s with %q", e.Path, b)
		}
		put(t, a, e.Path, string(b), 0o600)
		return nil
	}
	tree := Tree{Path: b, SameNames: true}
	for i, count := range []int{1, 0} { // the second time it is there
		if n, err := tree.rescue(context.Background(), src, "b", at.Add(-time.Minute), send); err != nil || n != count {
			t.Errorf("round %d sent %d, %v", i, n, err)
		}
	}
	if body(a, "spool") != "a's rows" {
		t.Error("the file in use was touched")
	}
}

// Same file length and modification time do not identify the call records.
// A second recovery can also find a different file at its intended destination.
func TestRescueSpoolCollision(t *testing.T) {
	for _, existing := range []bool{false, true} {
		t.Run(fmt.Sprintf("previous-copy-%t", existing), func(t *testing.T) {
			a, b := t.TempDir(), t.TempDir()
			at := time.Unix(1700000000, 0)
			const name = "cdr-spool.sql"
			suffix := fmt.Sprintf("%s.b-%d", name, at.UnixNano())
			prefix := strings.Repeat("x", 65536)
			put(t, a, name, prefix+"call-A", 0600)
			put(t, b, name, prefix+"call-B", 0600)
			for _, d := range []string{a, b} {
				p := filepath.Join(d, name)
				if err := os.Chtimes(p, at, at); err != nil {
					t.Fatal(err)
				}
			}
			if existing {
				put(t, a, suffix, prefix+"call-C", 0600)
			}
			src := treeSource{t: Tree{Path: a, SameNames: true}}
			tree := Tree{Path: b, SameNames: true}
			send := func(_ context.Context, _ string, e fileInfo, r io.Reader) error {
				if body(a, e.Path) != "-" || !strings.HasPrefix(e.Path, name+".b-") {
					t.Fatal("would overwrite another record")
				}
				data, err := io.ReadAll(r)
				if err != nil || string(data) != prefix+"call-B" {
					t.Fatal("missing final record")
				}
				put(t, a, e.Path, string(data), 0600)
				return nil
			}
			for round, want := range []int{1, 0} {
				n, err := tree.rescue(context.Background(), src, "b", at.Add(-time.Second), send)
				if err != nil || n != want {
					t.Fatalf("round %d expected %d copies, got %d, err %v", round, want, n, err)
				}
			}
			if body(a, name) != prefix+"call-A" || existing && body(a, suffix) != prefix+"call-C" {
				t.Fatal("changed existing record")
			}
		})
	}
}
