package engine

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestStorageBoundaries(t *testing.T) {
	root := t.TempDir()
	check := func(quota, reserve int64, expected string, used int64) {
		t.Helper()
		c := &Capacity{QuotaBytes: quota, ReserveBytes: reserve}
		s, err := c.check(context.Background(), root, "a.test")
		if err != nil || s.Status != expected || s.Used != used {
			t.Fatalf("unexpected capacity: %+v %v", s, err)
		}
	}
	check(10, 0, "ready", 0)
	for _, domain := range []string{"a.test", "b.test"} {
		dir := filepath.Join(root, domain, "20261209")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "held.wav"), []byte("secret"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check(7, 0, "ready", 6)
	check(6, 0, "quota_reached", 6)
	check(5, 0, "quota_reached", 6)
	check(0, 1<<62, "low_space", 6)
}

func TestStorageRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	c := &Capacity{QuotaBytes: 100}
	if err := os.Symlink(root, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	for _, domain := range []string{"link", ".", "..", "../other", "other/sub", ""} {
		if _, err := c.check(context.Background(), root, domain); err == nil {
			t.Fatalf("accepted unsafe domain %q", domain)
		}
	}
	if _, err := c.check(context.Background(), filepath.Join(root, "missing"), "a.test"); err == nil {
		t.Fatal("accepted missing mount")
	}
}
