package engine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// The database says how a file is stored, but the file can be another one than the database knows: a standby that takes
// over has the newest rows with files that were copied some minutes earlier, and a restored backup can mix the two as
// well. So the files are looked at, and the rows follow them. The conversion then does the rest.

const (
	checkEvery = time.Hour // all files
	checkBatch = 500
)

// runChecks compares all rows with their files at the start and every hour, and those of the last day every minute.
func (e *Engine) runChecks(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	var all time.Time
	for ctx.Err() == nil {
		full := all.IsZero() || time.Since(all) >= checkEvery
		if n := e.CheckStored(ctx, false); n > 0 { // first, so that what a takeover left behind does not wait for the archive
			e.kick()
		}
		if full {
			began := time.Now()
			if n := e.CheckStored(ctx, true); n > 0 {
				e.kick()
			}
			if e.allChecked() {
				all = began
			}
		}
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
}

// CheckStored looks at the files of all recordings and screen parts, or of the recordings of the last day, and corrects
// the rows that say something else than the file. It returns how many did.
func (e *Engine) CheckStored(ctx context.Context, all bool) int {
	tids, err := e.Store.Tenants(ctx)
	if err != nil {
		e.Log.Warn("stored files not checked", "err", err)
		return 0
	}
	n, failed := 0, false
	for _, tid := range tids {
		m, err := e.checkTenant(ctx, tid, all)
		if err != nil {
			failed = true
			e.Log.Warn("stored files not checked", "tenant", tid, "err", err)
		} else if all {
			e.mu.Lock()
			if e.checking != nil {
				e.checking[tid] = -1
			}
			e.mu.Unlock()
		}
		if m > 0 {
			e.Log.Warn("files were stored in another form than noted", "tenant", tid, "count", m)
		}
		n += m
	}
	if all && !failed && ctx.Err() == nil {
		e.mu.Lock()
		e.checking = nil
		e.mu.Unlock()
	}
	return n
}

func (e *Engine) allChecked() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.checking == nil
}

func (e *Engine) checkTenant(ctx context.Context, tid string, all bool) (int, error) {
	n, seen, after := 0, 0, ""
	for ctx.Err() == nil {
		start := time.Now()
		rows, err := e.Store.StoredForms(ctx, tid, all, after, checkBatch)
		if err != nil {
			return n, err
		}
		for _, r := range rows {
			after = r.ID
			if e.differs(r.Path, r.KeyID) {
				changed, err := e.correct(ctx, tid, r.ID)
				if err != nil {
					return n, err
				}
				if changed {
					n++
				}
			} else if (r.KeyID != "") == (e.EncryptMode == EncryptOn) {
				seen++
			}
		}
		if all {
			e.mu.Lock()
			if e.checking != nil {
				e.checking[tid] = seen
			}
			e.mu.Unlock()
		}
		if len(rows) < checkBatch {
			break
		}
		select { // a large archive must not slow calls down
		case <-ctx.Done():
		case <-time.After(min(3*time.Since(start), 5*time.Second)):
		}
	}
	if all && ctx.Err() == nil {
		m, err := e.checkScreens(ctx, tid)
		return n + m, err
	}
	return n, ctx.Err()
}

// differs says whether the file is stored in another form than under the key noted ("" = plain). A file that is not
// there or cannot be read says nothing.
func (e *Engine) differs(rel, noted string) bool {
	if !SafeRel(rel) {
		return false
	}
	key, err := recfile.StoredKey(filepath.Join(e.RecordingsDir, rel))
	return err == nil && key != noted
}

// correct notes how a recording's file is really stored.
func (e *Engine) correct(ctx context.Context, tid, id string) (bool, error) {
	e.files.Lock() // a conversion that is running changes the file first and the row afterwards
	defer e.files.Unlock()
	r, err := e.Store.Get(ctx, tid, id)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	noted := ""
	if r.EncKeyID != nil {
		noted = *r.EncKeyID
	}
	key, err := recfile.StoredKey(filepath.Join(e.RecordingsDir, r.Path))
	if r.Status != "ready" || err != nil || key == noted {
		return false, nil // deleted, gone or converted this moment
	}
	return true, e.Store.SetStoredForm(ctx, tid, r, key)
}

// checkScreens does the same for screen parts. They are never stored plain, so only the key can be another one.
func (e *Engine) checkScreens(ctx context.Context, tid string) (int, error) {
	n, after := 0, ""
	for ctx.Err() == nil {
		parts, err := e.Store.ScreenPartsAfter(ctx, tid, after, checkBatch)
		if err != nil {
			return n, err
		}
		for _, p := range parts {
			after = p.ID
			if !e.differs(p.Path, p.KeyID) {
				continue
			}
			if err := e.correctScreen(ctx, tid, p); err != nil {
				return n, err
			}
			n++
		}
		if len(parts) < checkBatch {
			break
		}
	}
	return n, ctx.Err()
}

func (e *Engine) correctScreen(ctx context.Context, tid string, p store.ScreenPart) error {
	e.files.Lock()
	defer e.files.Unlock()
	key, err := recfile.StoredKey(filepath.Join(e.RecordingsDir, p.Path))
	if err != nil || key == "" {
		if !errors.Is(err, os.ErrNotExist) {
			e.Log.Error("a screen part is not stored encrypted", "part_id", p.ID)
		}
		return nil
	}
	return e.Store.SetScreenPartKey(ctx, tid, p.ID, key)
}
