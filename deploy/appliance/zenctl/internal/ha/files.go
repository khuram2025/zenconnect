package ha

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Files that are not in the database (recordings, voicemail, keys, settings, sound files) are
// copied from the server at work to the standby: a list of what changed every few seconds, and the
// whole list now and then, which also removes what is gone.

// Tree is a directory both servers have.
type Tree struct {
	Name string
	Path string
	// Skip are paths in it that stay as they are on each server.
	Skip []string
	// Rescue: when a server comes back after it was replaced, what it had not sent yet goes to
	// the server at work before the tree is made like the one there.
	Rescue bool
	// SameNames: both servers write to files of the same name in this tree. Rescued files get the
	// name of their server and their time behind their own, so that they never meet the ones in use.
	// Only files directly in the tree are rescued.
	SameNames bool

	// lost names files here that the other server could not copy: they are rescued whatever their time.
	lost map[string]bool
	// keep names files that only this server has and cannot read. pull never removes or replaces them.
	keep map[string]bool
	// settled tells whether a file failed often enough to go on without it.
	settled func(path string) bool
}

// MissingFile is a file that could not be copied, because the server that has it cannot read it.
type MissingFile struct {
	Tree   string    `json:"tree"`
	Path   string    `json:"path"`
	Size   int64     `json:"size"`
	OnlyOn string    `json:"only_on"` // the server that has it
	Since  time.Time `json:"since"`
	Rounds int       `json:"rounds"` // copies in a row that failed
	Why    string    `json:"why"`
}

// unreadable is the error for a file whose server cannot read it. It is not one of the connection, of the disk
// written to, or of the whole tree: the other files can still be copied.
type unreadable struct{ error }

func (u unreadable) Unwrap() error { return u.error }

// badFiles is the error of a copy that is complete but for files that could not be read.
type badFiles struct {
	tree  string
	files []fileInfo
	whys  []error
}

func (b *badFiles) add(e fileInfo, why error) {
	b.files, b.whys = append(b.files, e), append(b.whys, why)
}

func (b *badFiles) Error() string {
	s := fmt.Sprintf("%s/%s cannot be read: %v", b.tree, b.files[0].Path, b.whys[0])
	if n := len(b.files) - 1; n > 0 {
		s += fmt.Sprintf(" (and %d more)", n)
	}
	return s
}

func (b *badFiles) orNil() error {
	if len(b.files) == 0 {
		return nil
	}
	return b
}

// reads remembers how reading went, to tell a bad file from a bad connection or a full disk.
type reads struct {
	r    io.Reader
	mu   sync.Mutex // an HTTP client may go on reading after it has answered
	n    int64
	done bool
	err  error
}

func (r *reads) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.n += int64(n)
	if err == io.EOF {
		r.done = true
	} else if err != nil {
		r.err = err
	}
	return n, err
}

// bad says why what was read is not a whole file of at least size bytes, or nil.
func (r *reads) bad(size int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return unreadable{r.err}
	}
	if r.done && r.n < size {
		return unreadable{fmt.Errorf("%d of %d bytes: %w", r.n, size, io.ErrUnexpectedEOF)}
	}
	return nil
}

type fileInfo struct {
	Path  string `json:"p"`
	Mode  uint32 `json:"m"` // with fs.ModeDir and fs.ModeSymlink
	UID   int    `json:"u"`
	GID   int    `json:"g"`
	Size  int64  `json:"s,omitempty"`
	MTime int64  `json:"t"` // nanoseconds
	Link  string `json:"l,omitempty"`
}

// after: e is a later state of the file that the other server has as old. One that changed there since is not older.
func (e fileInfo) after(old fileInfo) bool {
	return fs.FileMode(old.Mode).IsRegular() && e.MTime > old.MTime
}

// goesOn: e is the file that the other server has only the beginning of. A shorter one was cut by the power failure. One
// of the same size a moment later can be the same recording, encrypted on both servers, here perhaps under an old key.
func (e fileInfo) goesOn(old fileInfo) bool {
	return e.after(old) && (e.Size > old.Size || e.Size == old.Size && e.MTime-old.MTime > int64(10*time.Millisecond))
}

func (t Tree) skipped(p string) bool {
	for _, s := range t.Skip {
		if p == s || strings.HasPrefix(p, s+"/") {
			return true
		}
	}
	return false
}

func describe(root *os.Root, p string, fi fs.FileInfo) (fileInfo, bool) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return fileInfo{}, false
	}
	e := fileInfo{Path: p, Mode: uint32(fi.Mode()), UID: int(st.Uid), GID: int(st.Gid), MTime: fi.ModTime().UnixNano()}
	switch {
	case fi.IsDir():
	case fi.Mode().IsRegular():
		e.Size = fi.Size()
	case fi.Mode()&fs.ModeSymlink != 0:
		l, err := root.Readlink(p)
		if err != nil {
			return fileInfo{}, false
		}
		e.Link = l
	default:
		return fileInfo{}, false // sockets and devices
	}
	return e, true
}

// walk calls f for everything in the tree that changed at or after since.
func (t Tree) walk(since time.Time, f func(fileInfo) error) error {
	root, err := os.OpenRoot(t.Path)
	if err != nil {
		return err
	}
	defer root.Close()
	return fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return nil // removed while walking
		}
		if err != nil {
			return err
		}
		if p == "." {
			return nil
		}
		if t.skipped(p) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		fi, err := root.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		e, ok := describe(root, p, fi)
		if !ok || !d.IsDir() && fi.ModTime().Before(since) {
			return nil
		}
		return f(e)
	})
}

// writeList sends the tree's list, one JSON line per file, and a last line that says that it is
// complete: a list cut short must never look like files that were removed.
func (t Tree) writeList(w io.Writer, since time.Time) error {
	b := bufio.NewWriter(w)
	enc := json.NewEncoder(b)
	if err := t.walk(since, func(e fileInfo) error { return enc.Encode(e) }); err != nil {
		return err
	}
	if err := enc.Encode(fileInfo{Path: listEnd}); err != nil {
		return err
	}
	return b.Flush()
}

const listEnd = "."

func readList(r io.Reader) ([]fileInfo, error) {
	dec := json.NewDecoder(r)
	var out []fileInfo
	for {
		var e fileInfo
		if err := dec.Decode(&e); err != nil {
			return nil, fmt.Errorf("list of files is incomplete: %w", err)
		}
		if e.Path == listEnd {
			return out, nil
		}
		if !validName(e.Path) {
			return nil, fmt.Errorf("bad path %q in the list of files", e.Path)
		}
		out = append(out, e)
	}
}

// source is the other server's side of a copy.
type source interface {
	List(ctx context.Context, tree string, since time.Time) ([]fileInfo, error)
	Open(ctx context.Context, tree, path string) (io.ReadCloser, error)
}

// pull makes the tree like the source's. full also removes what the source does not have.
// Files that the source cannot read do not hold up the others: the error is then a *badFiles. Until all of them are
// settled nothing is removed. What is here under their names stays.
func (t Tree) pull(ctx context.Context, src source, since time.Time, full bool) (copied int, err error) {
	if full {
		since = time.Time{}
	}
	list, err := src.List(ctx, t.Name, since)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(t.Path, 0o755); err != nil {
		return 0, err
	}
	root, err := os.OpenRoot(t.Path)
	if err != nil {
		return 0, err
	}
	defer root.Close()
	have := map[string]bool{}
	bad, settled := &badFiles{tree: t.Name}, true
	for _, e := range list {
		if err := ctx.Err(); err != nil {
			return copied, err
		}
		if t.skipped(e.Path) {
			continue
		}
		have[e.Path] = true
		if t.keep[e.Path] {
			continue // the source has an earlier part of it
		}
		changed, err := t.put(ctx, root, src, e)
		if errors.Is(err, errGone) {
			continue // removed at the source since the list was made
		}
		if errors.As(err, new(unreadable)) && ctx.Err() == nil {
			bad.add(e, err)
			settled = settled && t.settled != nil && t.settled(e.Path)
			continue
		}
		if err != nil {
			return copied, fmt.Errorf("%s/%s: %w", t.Name, e.Path, err)
		}
		if changed {
			copied++
		}
	}
	if !full || !settled {
		return copied, bad.orNil()
	}
	for p := range t.keep {
		for ; p != "."; p = path.Dir(p) { // and the directories it is in
			have[p] = true
		}
	}
	var gone []string
	err = t.walk(time.Time{}, func(e fileInfo) error {
		if !have[e.Path] {
			gone = append(gone, e.Path)
		}
		return nil
	})
	if err != nil {
		return copied, err
	}
	for i := len(gone) - 1; i >= 0; i-- { // what is in a directory before the directory
		if err := root.Remove(gone[i]); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return copied, err
		}
	}
	return copied, bad.orNil()
}

var errGone = errors.New("no such file at the source")

func (t Tree) put(ctx context.Context, root *os.Root, src source, e fileInfo) (bool, error) {
	mode := fs.FileMode(e.Mode)
	old := fileInfo{}
	if fi, err := root.Lstat(e.Path); err == nil {
		old, _ = describe(root, e.Path, fi)
	}
	if old == e {
		return false, nil
	}
	if old.Path != "" && fs.FileMode(old.Mode).Type() != mode.Type() {
		if err := root.RemoveAll(e.Path); err != nil {
			return false, err
		}
		old = fileInfo{}
	}
	switch {
	case mode.IsDir():
		if old.Path == "" {
			if err := root.MkdirAll(e.Path, 0o700); err != nil {
				return false, err
			}
		}
	case mode&fs.ModeSymlink != 0:
		// The time of a link cannot be set, so it always differs: only what it points to counts.
		if old.Link == e.Link {
			return false, root.Lchown(e.Path, e.UID, e.GID)
		}
		if old.Path != "" {
			if err := root.Remove(e.Path); err != nil {
				return false, err
			}
		}
		if err := root.Symlink(e.Link, e.Path); err != nil {
			return false, err
		}
		return true, root.Lchown(e.Path, e.UID, e.GID)
	case old.Size != e.Size || old.MTime != e.MTime || old.Path == "":
		if err := t.fetch(ctx, root, src, e); err != nil {
			return false, err
		}
		return true, nil
	}
	if err := own(root, e.Path, e); err != nil {
		return false, err
	}
	// A directory's time changes with what is put in it: only its owner and mode matter.
	return !mode.IsDir(), nil
}

func own(root *os.Root, p string, e fileInfo) error {
	if err := root.Lchown(p, e.UID, e.GID); err != nil {
		return err
	}
	return root.Chmod(p, fs.FileMode(e.Mode).Perm()|fs.FileMode(e.Mode)&(fs.ModeSetgid|fs.ModeSticky))
}

func (t Tree) fetch(ctx context.Context, root *os.Root, src source, e fileInfo) error {
	in, err := src.Open(ctx, t.Name, e.Path)
	if err != nil {
		return err
	}
	defer in.Close()
	return store(root, e, in)
}

// store writes a file next to its place and moves it there when it is complete.
func store(root *os.Root, e fileInfo, in io.Reader) error {
	if d := path.Dir(e.Path); d != "." {
		if err := root.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	tmp := path.Join(path.Dir(e.Path), ".zc-copy-"+path.Base(e.Path))
	out, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	// A recording may have grown since the list was made. A shorter one never takes the place of a
	// good copy, nor the name that the whole one gets at the next attempt.
	from := &reads{r: in}
	_, err = io.Copy(out, from)
	if b := from.bad(e.Size); b != nil {
		err = b
	}
	if e := out.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if err := own(root, tmp, e); err != nil {
		return err
	}
	at := time.Unix(0, e.MTime)
	if err := root.Chtimes(tmp, at, at); err != nil {
		return err
	}
	return root.Rename(tmp, e.Path)
}

// sameSpool compares files in bounded chunks during rejoin, while the local writer is stopped.
func (t Tree) sameSpool(ctx context.Context, root *os.Root, src source, name string, other fileInfo) (bool, error) {
	if !fs.FileMode(other.Mode).IsRegular() {
		return false, nil
	}
	remote, err := src.Open(ctx, t.Name, other.Path)
	if errors.Is(err, errGone) || errors.As(err, new(unreadable)) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer remote.Close()
	local, err := openFile(root, name)
	if err != nil {
		return false, unreadable{err}
	}
	defer local.Close()
	var a, b [32 * 1024]byte
	for left := other.Size; left > 0; {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		n := min(int64(len(a)), left)
		if _, err := io.ReadFull(local, a[:n]); err != nil {
			return false, unreadable{err}
		}
		if _, err := io.ReadFull(remote, b[:n]); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return false, nil
			}
			return false, err
		}
		if !bytes.Equal(a[:n], b[:n]) {
			return false, nil
		}
		left -= n
	}
	return true, nil
}

// openFile opens a file to send. Tests put a file that cannot be read in its place.
var openFile = func(root *os.Root, name string) (io.ReadCloser, error) { return root.Open(name) }

// rescue sends files that only this server has and that changed after since, or that the other one says it lacks,
// before the tree is made like the other server's: recordings from the last moments before it went down. A recording
// that the other one copied while it was written is among them: only this server has the rest. from is this server's
// name. Files that cannot be read here do not hold up the others: the error is then a *badFiles with the
// names they have here now.
func (t Tree) rescue(ctx context.Context, src source, from string, since time.Time, send func(context.Context, string, fileInfo, io.Reader) error) (int, error) {
	list, err := src.List(ctx, t.Name, time.Time{})
	if err != nil {
		return 0, err
	}
	have := map[string]fileInfo{}
	for _, e := range list {
		have[e.Path] = e
	}
	root, err := os.OpenRoot(t.Path)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer root.Close()
	var todo []fileInfo
	all := since
	if len(t.lost) > 0 {
		all = time.Time{}
	}
	err = t.walk(all, func(e fileInfo) error {
		if fs.FileMode(e.Mode).IsRegular() && !strings.HasPrefix(path.Base(e.Path), ".zc-copy-") &&
			(t.lost[e.Path] || !time.Unix(0, e.MTime).Before(since)) {
			todo = append(todo, e)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	n, bad := 0, &badFiles{tree: t.Name}
	for _, e := range todo {
		name := e.Path
		e.Path, err = t.nameThere(ctx, root, src, from, e, have)
		if err == nil && e.Path == "" {
			continue // it is there, or nothing worth sending
		}
		if err == nil {
			err = t.sendOne(ctx, root, name, e, send)
		}
		if errors.As(err, new(unreadable)) && ctx.Err() == nil {
			if e.Path != name {
				// The other server uses a file of this name too. Its copy must not replace the one here.
				if _, e2 := root.Lstat(e.Path); e2 == nil {
					return n, fmt.Errorf("%s/%s cannot be read, and %s exists", t.Name, name, e.Path)
				}
				if err := root.Rename(name, e.Path); err != nil {
					return n, err
				}
			}
			bad.add(e, err)
			continue
		}
		if err != nil {
			return n, fmt.Errorf("%s/%s: %w", t.Name, name, err)
		}
		n++
	}
	return n, bad.orNil()
}

func (t Tree) sendOne(ctx context.Context, root *os.Root, name string, e fileInfo, send func(context.Context, string, fileInfo, io.Reader) error) error {
	f, err := openFile(root, name)
	if errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err != nil {
		return unreadable{err}
	}
	defer f.Close()
	body := &reads{r: f}
	err = send(ctx, t.Name, e, body)
	if b := body.bad(e.Size); err != nil && b != nil {
		return b
	}
	return err
}

// nameThere is the name under which a file is sent, "" if it need not be. When it cannot be read here to compare it,
// the name comes with the error.
func (t Tree) nameThere(ctx context.Context, root *os.Root, src source, from string, e fileInfo, have map[string]fileInfo) (string, error) {
	there, ok := have[e.Path]
	if !t.SameNames {
		if ok && !(t.lost[e.Path] && e.after(there)) && !e.goesOn(there) {
			return "", nil
		}
		return e.Path, nil
	}
	if e.Size == 0 || path.Dir(e.Path) != "." {
		return "", nil
	}
	if !ok && t.lost[e.Path] && strings.Contains(e.Path, "."+from+"-") {
		return e.Path, nil // it got its name when it could not be read before
	}
	base := fmt.Sprintf("%s.%s-%d", e.Path, from, e.MTime)
	var unread error
	same := func(other fileInfo) (bool, error) {
		same, err := t.sameSpool(ctx, root, src, e.Path, other)
		if errors.As(err, new(unreadable)) {
			unread, err = err, nil
		}
		return same, err
	}
	// Both writers can produce distinct calls with identical size and mtime.
	// Verify the bytes before skipping a rescue, including after a retry.
	if ok && there.Size == e.Size && there.MTime == e.MTime {
		if same, err := same(there); err != nil || same {
			return "", err
		}
	}
	name := base
	for i := 1; ; i++ {
		other, exists := have[name]
		if !exists {
			return name, unread
		}
		if other.Size == e.Size {
			if same, err := same(other); err != nil || same {
				return "", err
			}
		}
		name = fmt.Sprintf("%s-%d", base, i)
	}
}

// Owner is the user and group a file belongs to.
func Owner(fi fs.FileInfo) (uid, gid int) {
	st := fi.Sys().(*syscall.Stat_t)
	return int(st.Uid), int(st.Gid)
}
