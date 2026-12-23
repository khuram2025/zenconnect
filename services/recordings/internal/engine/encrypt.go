package engine

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// Encryption modes (RECORDING_ENCRYPTION, docs/adr/0167-encryption-at-rest.md).
const (
	EncryptOff     = "off"     // files stay as they are; encrypted ones can still be read
	EncryptOn      = "on"      // every finished recording is encrypted, older ones too
	EncryptReverse = "decrypt" // the way back: every encrypted recording becomes plain audio again
)

var errChanged = errors.New("the file is not the one that was recorded (checksum differs)")

// target is the key new files are encrypted with, "" for plain files, and whether files are converted at all.
func (e *Engine) target() (string, bool) {
	switch e.EncryptMode {
	case EncryptOn:
		return e.Keys.Current(), e.Keys.Current() != "" && e.RecordingsDir != ""
	case EncryptReverse:
		return "", e.RecordingsDir != ""
	}
	return "", false
}

// kick wakes the encryption loop.
func (e *Engine) kick() {
	select {
	case e.wake() <- struct{}{}:
	default:
	}
}

func (e *Engine) wake() chan struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.encWake == nil {
		e.encWake = make(chan struct{}, 1)
	}
	return e.encWake
}

// RunEncryption converts files until ctx ends: right after a recording is ready, and every minute for older ones.
// It rests three times as long as it works, so a large archive does not slow calls down.
func (e *Engine) RunEncryption(ctx context.Context) {
	if _, ok := e.target(); !ok {
		return
	}
	e.mu.Lock()
	e.checking = map[string]int{}
	e.mu.Unlock()
	go e.runChecks(ctx)
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		if n := e.EncryptPending(ctx, func(worked time.Duration) {
			select {
			case <-ctx.Done():
			case <-time.After(min(3*worked, 5*time.Second)):
			}
		}); n > 0 {
			e.Log.Info("recordings converted", "mode", e.EncryptMode, "count", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-e.wake():
		}
	}
}

// EncryptPending converts every recording that is not yet in the wanted form and returns how many it did.
func (e *Engine) EncryptPending(ctx context.Context, rest func(time.Duration)) int {
	want, ok := e.target()
	if !ok {
		return 0
	}
	tids, err := e.Store.Tenants(ctx)
	if err != nil {
		e.Log.Warn("encryption: tenants", "err", err)
		return 0
	}
	n := 0
	for _, tid := range tids {
		n += e.rekeyScreens(ctx, tid)
		for ctx.Err() == nil {
			recs, err := e.Store.ToConvert(ctx, tid, want, 50)
			if err != nil {
				e.Log.Warn("encryption: list", "tenant", tid, "err", err)
			}
			if err != nil || len(recs) == 0 {
				break
			}
			for _, r := range recs {
				if ctx.Err() != nil {
					return n
				}
				start := time.Now()
				if err := e.convert(ctx, tid, r.ID, want); err != nil {
					e.Log.Warn("recording not converted", "recording_id", r.ID, "mode", e.EncryptMode, "err", err)
					// Without this mark the same file would be tried again at once, for ever.
					if e.Store.ConvertFailed(ctx, tid, r.ID, r.CallID, err.Error()) != nil {
						return n
					}
				} else {
					n++
				}
				if rest != nil {
					rest(time.Since(start))
				}
			}
		}
	}
	return n
}

// convert rewrites one recording under the key want ("" = plain) and notes it. The file lock keeps a deletion
// from running in between, which would bring the file back.
func (e *Engine) convert(ctx context.Context, tid, id, want string) error {
	e.files.Lock()
	defer e.files.Unlock()
	r, err := e.Store.Get(ctx, tid, id)
	if err != nil {
		return err
	}
	if r.Status != "ready" || !SafeRel(r.Path) {
		return nil
	}
	expect := r.SHA256
	if want != "" && r.EncKeyID == nil && r.EncryptedAt != nil {
		// It was encrypted, and a plain file has taken its place (see stored.go): perhaps another part of the recording than
		// the one noted. It is encrypted all the same. The stored checksum stays, so "Verify" still tells.
		expect = nil
	}
	sum, from, err := e.rewrite(r.Path, expect, want)
	if err != nil {
		return err
	}
	return e.Store.Converted(ctx, tid, r, from, want, sum)
}

// rewrite puts the file at rel under the key want, in place. The new file is written next to the old one, read
// back and compared before it takes the old one's place, so a crash or a full disk leaves the old file. A plain file
// with another checksum than sha is left alone.
// It returns the checksum of the audio and the key the file had before.
func (e *Engine) rewrite(rel string, sha *string, want string) (sum, from string, err error) {
	path := filepath.Join(e.RecordingsDir, rel)
	src, err := e.Keys.Open(path, rel)
	if err != nil {
		return "", "", plainErr(err)
	}
	defer src.Close()
	from = src.KeyID()
	if from != "" {
		sha = nil // its own seal says that it is whole; if it was not what was recorded, that was so when it was encrypted
	}
	if from == want { // converted before a crash, or by hand
		if _, sum, err = readSum(src); err == nil && sha != nil && *sha != sum {
			err = errChanged
		}
		return sum, from, err
	}
	st, err := os.Lstat(path)
	if err != nil {
		return "", "", plainErr(err)
	}
	if !st.Mode().IsRegular() {
		return "", "", errors.New("not a regular file")
	}
	var fs syscall.Statfs_t
	if syscall.Statfs(e.RecordingsDir, &fs) == nil && int64(fs.Bavail)*int64(fs.Bsize) < 2*src.Size()+16<<20 {
		return "", "", errors.New("not enough free disk space for the new file")
	}

	tmp := tempName(path)
	// Left by a crash, if anything: files are only written while the lock is held.
	if err := os.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", "", plainErr(err)
	}
	out, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", "", plainErr(err)
	}
	defer func() {
		out.Close()
		if err != nil {
			_ = os.Remove(tmp)
		}
	}()
	h := sha256.New()
	w := bufio.NewWriterSize(out, 256<<10)
	in := io.TeeReader(src, h)
	if want == "" {
		_, err = io.Copy(w, in)
	} else {
		err = e.Keys.Encrypt(w, in, src.Size(), rel)
	}
	if err == nil {
		err = w.Flush()
	}
	if err != nil {
		return "", "", plainErr(err)
	}
	sum = hex.EncodeToString(h.Sum(nil))
	if sha != nil && *sha != sum {
		return "", "", errChanged
	}
	// The console and conv-intel read recordings through the file's group.
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		if err = out.Chown(-1, int(sys.Gid)); err != nil {
			return "", "", fmt.Errorf("the new file cannot get the old one's group: %w", plainErr(err))
		}
	}
	if err = out.Chmod(st.Mode().Perm() | 0o440); err != nil {
		return "", "", plainErr(err)
	}
	if err = out.Sync(); err != nil {
		return "", "", plainErr(err)
	}
	check, err := e.Keys.Open(tmp, rel)
	if err != nil {
		return "", "", plainErr(err)
	}
	_, back, err := readSum(check)
	check.Close()
	if err != nil || back != sum || check.KeyID() != want {
		err = errors.Join(errors.New("the new file did not read back"), err)
		return "", "", err
	}
	at := st.ModTime()
	if want != "" {
		// A standby finds a changed file by its size and time, and the size is the same under every key. Less than a
		// millisecond more tells them apart, and is still earlier than the rest of a recording that only the other
		// server has.
		at = at.Add(time.Microsecond + rand.N(time.Millisecond-time.Microsecond))
	}
	if err = os.Chtimes(tmp, time.Time{}, at); err != nil {
		return "", "", plainErr(err)
	}
	if err = os.Rename(tmp, path); err != nil {
		return "", "", plainErr(err)
	}
	if d, e2 := os.Open(filepath.Dir(path)); e2 == nil {
		_ = d.Sync()
		d.Close()
	}
	return sum, from, nil
}

func tempName(path string) string {
	return filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".zctmp")
}

// plainErr drops the file path from an error: these messages are stored and shown to administrators.
func plainErr(err error) error {
	var pe *os.PathError
	if errors.As(err, &pe) {
		return fmt.Errorf("%s: %w", pe.Op, pe.Err)
	}
	var le *os.LinkError
	if errors.As(err, &le) {
		return fmt.Errorf("%s: %w", le.Op, le.Err)
	}
	return err
}

func readSum(f *recfile.File) (int64, string, error) {
	h := sha256.New()
	n, err := io.Copy(h, f)
	return n, hex.EncodeToString(h.Sum(nil)), err
}

// EncryptionStatus is what administrators see about encrypted storage.
type EncryptionStatus struct {
	Mode string `json:"mode"` // off, on, decrypt
	// Ready is false when encryption is asked for but cannot run (no key).
	Ready bool `json:"ready"`
	store.EncryptionCounts
}

// Encryption reports the state of a tenant's stored recordings.
func (e *Engine) Encryption(ctx context.Context, tid string) (EncryptionStatus, error) {
	c, err := e.Store.EncryptionCounts(ctx, tid)
	_, ok := e.target()
	// After a start only what has been looked at counts: the files can be older than the database (stored.go).
	e.mu.Lock()
	if seen := e.checking[tid]; ok && e.checking != nil && seen >= 0 {
		if e.EncryptMode == EncryptOn {
			c.Encrypted = min(c.Encrypted, seen)
		} else {
			c.Encrypted = max(c.Encrypted, c.Total-seen)
		}
	}
	e.mu.Unlock()
	mode := e.EncryptMode
	if mode == "" {
		mode = EncryptOff
	}
	return EncryptionStatus{Mode: mode, Ready: ok, EncryptionCounts: c}, err
}
