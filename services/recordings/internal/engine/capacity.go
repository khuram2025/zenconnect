package engine

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Capacity limits admission to new recordings. Existing calls and files are never changed.
type Capacity struct {
	QuotaBytes   int64
	ReserveBytes int64
	mu           sync.Mutex
	cache        map[string]sample
}

type sample struct {
	at   time.Time
	used int64
}

type Storage struct {
	Quota     int64  `json:"quota_bytes"`
	Reserve   int64  `json:"reserve_bytes"`
	Used      int64  `json:"used_bytes"`
	Available int64  `json:"available_bytes"`
	Status    string `json:"status"`
}

var ErrCapacity = errors.New("recording capacity unavailable")

func (c *Capacity) check(ctx context.Context, dir, domain string) (Storage, error) {
	s := Storage{Quota: c.QuotaBytes, Reserve: c.ReserveBytes, Status: "unavailable"}
	if dir == "" || strings.ContainsAny(domain, "/\\") || !SafeRel(domain+"/file") {
		return s, ErrCapacity
	}
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return s, err
	}
	s.Available = int64(stat.Bavail) * int64(stat.Bsize)
	used, err := c.usage(ctx, filepath.Join(dir, domain))
	if err != nil {
		return s, err
	}
	s.Used = used
	switch {
	case s.Quota > 0 && s.Used >= s.Quota:
		s.Status = "quota_reached"
	case s.Available <= s.Reserve:
		s.Status = "low_space"
	default:
		s.Status = "ready"
	}
	return s, nil
}

// Count active, held and unindexed files as well as recordings already in the database.
// Do not follow links. Share one sample across calls within a short burst.
func (c *Capacity) usage(ctx context.Context, dir string) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if v, ok := c.cache[dir]; ok && time.Since(v.at) < 15*time.Second {
		return v.used, nil
	}
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil // first recording for this tenant
	}
	if err != nil || !info.IsDir() {
		return 0, ErrCapacity
	}
	var total int64
	err = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		// Files come and go while this runs (deletion, encryption): one that is gone takes no space.
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.IsDir() {
			return nil
		}
		f, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !f.Mode().IsRegular() || f.Size() < 0 || total+f.Size() < total {
			return ErrCapacity
		}
		total += f.Size()
		return nil
	})
	if err != nil {
		return 0, err
	}
	if c.cache == nil {
		c.cache = make(map[string]sample)
	}
	c.cache[dir] = sample{time.Now(), total}
	return total, nil
}

func (e *Engine) Storage(ctx context.Context, tid string) (Storage, error) {
	if e.Capacity == nil {
		return Storage{Status: "disabled"}, nil
	}
	domain, err := e.Store.SipDomain(ctx, tid)
	if err != nil {
		return Storage{Status: "unavailable"}, err
	}
	return e.Capacity.check(ctx, e.RecordingsDir, domain)
}
