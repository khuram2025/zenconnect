package webchat

import (
	"strings"
	"testing"
	"time"
)

func TestTokens(t *testing.T) {
	now := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	tk := NewTokens([]byte(strings.Repeat("k", 32)))
	tk.Now = func() time.Time { return now }
	tok := tk.Issue("tenant-a", "acct-1", "v_1")
	if v, ok := tk.Verify(tok, "tenant-a", "acct-1"); !ok || v != "v_1" {
		t.Fatalf("verify: %q %v", v, ok)
	}
	if _, ok := tk.Verify(tok, "tenant-b", "acct-1"); ok {
		t.Error("token valid for another tenant")
	}
	if _, ok := tk.Verify(tok, "tenant-a", "acct-2"); ok {
		t.Error("token valid for another widget")
	}
	if _, ok := tk.Verify(tok[:len(tok)-2]+"xx", "tenant-a", "acct-1"); ok {
		t.Error("tampered token accepted")
	}
	other := NewTokens([]byte(strings.Repeat("j", 32)))
	if _, ok := other.Verify(tok, "tenant-a", "acct-1"); ok {
		t.Error("token valid under another key")
	}
	now = now.Add(31 * 24 * time.Hour)
	if _, ok := tk.Verify(tok, "tenant-a", "acct-1"); ok {
		t.Error("expired token accepted")
	}
}

func TestLimiter(t *testing.T) {
	l := &Limiter{Rate: 0.0001, Burst: 3}
	for i := 0; i < 3; i++ {
		if !l.Allow("ip") {
			t.Fatalf("request %d refused inside the burst", i)
		}
	}
	if l.Allow("ip") {
		t.Error("burst exceeded")
	}
	if !l.Allow("other") {
		t.Error("keys share a bucket")
	}
}
