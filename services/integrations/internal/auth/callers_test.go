package auth

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func tok(t *testing.T, priv ed25519.PrivateKey, kid, sub, aud string, ttl time.Duration) string {
	t.Helper()
	now := time.Now()
	s, err := Mint(priv, kid, map[string]any{"iss": "zenconnect", "sub": sub, "aud": aud, "tid": "t1",
		"iat": now.Unix(), "exp": now.Add(ttl).Unix()})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func writeJWKS(t *testing.T, path string, keys ...[]byte) {
	t.Helper()
	// merge single-key documents into one set
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		s := string(k)
		parts = append(parts, s[strings.Index(s, "[")+1:strings.LastIndex(s, "]")])
	}
	if err := os.WriteFile(path+".tmp", []byte(`{"keys":[`+strings.Join(parts, ",")+`]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		t.Fatal(err)
	}
}

// A key from <service>.json signs only for service:<service>; web-admin's key
// (not bound) still signs for people; audience and lifetime are enforced.
func TestCallerKeysAreBoundToTheirService(t *testing.T) {
	dir := t.TempDir()
	chPub, chPriv, _ := ed25519.GenerateKey(rand.Reader)
	writeJWKS(t, filepath.Join(dir, "channels.json"), JWKSFor(chPub, "channels-1"))
	webPub, webPriv, _ := ed25519.GenerateKey(rand.Reader)
	vaPub, vaPriv, _ := ed25519.GenerateKey(rand.Reader)
	callers := &CallerDir{Dir: dir}
	if err := callers.Load(); err != nil {
		t.Fatal(err)
	}
	base := Bound{KeySource: StaticKeys{"web": webPub, "voice-agent": vaPub}, Subjects: map[string]string{"voice-agent": "service:voice-agent"}}
	v := &Verifier{Keys: Merged{base, callers}, Issuer: "zenconnect", Audience: "integrations"}
	ctx := t.Context()

	ok := []string{
		tok(t, chPriv, "channels-1", "service:channels", "integrations", time.Minute),
		tok(t, vaPriv, "voice-agent", "service:voice-agent", "integrations", time.Minute),
		tok(t, webPriv, "web", "user:42", "integrations", time.Minute),
	}
	for i, s := range ok {
		if _, err := v.Verify(ctx, s); err != nil {
			t.Fatalf("ok[%d]: %v", i, err)
		}
	}
	bad := map[string]string{
		"channels as voice agent":   tok(t, chPriv, "channels-1", "service:voice-agent", "integrations", time.Minute),
		"voice agent as a person":   tok(t, vaPriv, "voice-agent", "user:42", "integrations", time.Minute),
		"wrong audience":            tok(t, chPriv, "channels-1", "service:channels", "ai-gateway", time.Minute),
		"lifetime over five minute": tok(t, chPriv, "channels-1", "service:channels", "integrations", time.Hour),
		"unknown key":               tok(t, chPriv, "channels-9", "service:channels", "integrations", time.Minute),
	}
	for name, s := range bad {
		if _, err := v.Verify(ctx, s); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: accepted (%v)", name, err)
		}
	}
}

// Rotation: a new key added to the file works without a restart, the old one
// keeps working until it is removed, and a broken file keeps the last good set.
func TestCallerDirPicksUpRotation(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "reporting.json")
	oldPub, oldPriv, _ := ed25519.GenerateKey(rand.Reader)
	newPub, newPriv, _ := ed25519.GenerateKey(rand.Reader)
	writeJWKS(t, f, JWKSFor(oldPub, "reporting"))
	now := time.Unix(1_800_000_000, 0)
	var errs []error
	callers := &CallerDir{Dir: dir, Interval: time.Second, Now: func() time.Time { return now }, OnError: func(e error) { errs = append(errs, e) }}
	if err := callers.Load(); err != nil {
		t.Fatal(err)
	}
	v := &Verifier{Keys: Merged{callers}, Issuer: "zenconnect", Audience: "integrations"}
	ctx := t.Context()
	check := func(priv ed25519.PrivateKey, kid string, want bool) {
		t.Helper()
		_, err := v.Verify(ctx, tok(t, priv, kid, "service:reporting", "integrations", time.Minute))
		if (err == nil) != want {
			t.Fatalf("kid %s: want ok=%v, got %v", kid, want, err)
		}
	}
	check(oldPriv, "reporting", true)
	check(newPriv, "reporting-2", false)

	writeJWKS(t, f, JWKSFor(oldPub, "reporting"), JWKSFor(newPub, "reporting-2"))
	check(newPriv, "reporting-2", false) // not re-read inside the interval
	now = now.Add(2 * time.Second)
	check(newPriv, "reporting-2", true)
	check(oldPriv, "reporting", true)

	writeJWKS(t, f, JWKSFor(newPub, "reporting-2")) // retire the old key
	now = now.Add(2 * time.Second)
	check(oldPriv, "reporting", false)
	check(newPriv, "reporting-2", true)

	if err := os.WriteFile(f, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Second)
	check(newPriv, "reporting-2", true)
	if len(errs) != 1 {
		t.Fatalf("want one reload error, got %v", errs)
	}
	if err := os.WriteFile(filepath.Join(dir, "Bad_Name.json"), JWKSFor(newPub, "x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := (&CallerDir{Dir: dir}).Load(); err == nil {
		t.Fatal("bad file name accepted")
	}
}

func TestParseBoundKeys(t *testing.T) {
	m, err := ParseBoundKeys(" voice-agent=service:voice-agent , x=service:y")
	if err != nil || m["voice-agent"] != "service:voice-agent" || m["x"] != "service:y" {
		t.Fatal(m, err)
	}
	for _, bad := range []string{"voice-agent", "a=user:1", "=service:a"} {
		if _, err := ParseBoundKeys(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// Only: a directory shared with other callers; integrations reads just the named services' keys.
func TestCallerDirOnly(t *testing.T) {
	dir := t.TempDir()
	ciPub, ciPriv, _ := ed25519.GenerateKey(rand.Reader)
	chPub, chPriv, _ := ed25519.GenerateKey(rand.Reader)
	writeJWKS(t, filepath.Join(dir, "conv-intel.json"), JWKSFor(ciPub, "conv-intel"))
	writeJWKS(t, filepath.Join(dir, "channels.json"), JWKSFor(chPub, "channels"))
	callers := &CallerDir{Dir: dir, Only: []string{"conv-intel"}}
	if err := callers.Load(); err != nil {
		t.Fatal(err)
	}
	v := &Verifier{Keys: Merged{callers}, Issuer: "zenconnect", Audience: "integrations"}
	if _, err := v.Verify(t.Context(), tok(t, ciPriv, "conv-intel", "service:conv-intel", "integrations", time.Minute)); err != nil {
		t.Fatalf("conv-intel: %v", err)
	}
	if _, err := v.Verify(t.Context(), tok(t, chPriv, "channels", "service:channels", "integrations", time.Minute)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("channels accepted: %v", err)
	}
}
