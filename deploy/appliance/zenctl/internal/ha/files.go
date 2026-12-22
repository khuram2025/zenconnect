package ha

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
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
	for _, e := range list {
		if err := ctx.Err(); err != nil {
			return copied, err
		}
		if t.skipped(e.Path) {
			continue
		}
		have[e.Path] = true
		changed, err := t.put(ctx, root, src, e)
		if errors.Is(err, errGone) {
			continue // removed at the source since the list was made
		}
		if err != nil {
			return copied, fmt.Errorf("%s/%s: %w", t.Name, e.Path, err)
		}
		if changed {
			copied++
		}
	}
	if !full {
		return copied, nil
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
	return copied, nil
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
	_, err = io.Copy(out, in)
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

// rescue sends files that only this server has and that changed after since, before the tree is
// made like the other server's: recordings from the last moments before it went down.
func (t Tree) rescue(ctx context.Context, src source, since time.Time, send func(context.Context, string, fileInfo, io.Reader) error) (int, error) {
	list, err := src.List(ctx, t.Name, time.Time{})
	if err != nil {
		return 0, err
	}
	have := map[string]bool{}
	for _, e := range list {
		have[e.Path] = true
	}
	root, err := os.OpenRoot(t.Path)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer root.Close()
	n := 0
	err = t.walk(since, func(e fileInfo) error {
		if have[e.Path] || !fs.FileMode(e.Mode).IsRegular() || strings.HasPrefix(path.Base(e.Path), ".zc-copy-") {
			return nil
		}
		f, err := root.Open(e.Path)
		if err != nil {
			return err
		}
		defer f.Close()
		n++
		return send(ctx, t.Name, e, f)
	})
	return n, err
}

// Owner is the user and group a file belongs to.
func Owner(fi fs.FileInfo) (uid, gid int) {
	st := fi.Sys().(*syscall.Stat_t)
	return int(st.Uid), int(st.Gid)
}
