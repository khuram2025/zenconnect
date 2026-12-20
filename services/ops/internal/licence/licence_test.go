package licence

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)

func testKey(t *testing.T) (Keyring, func(Licence) []byte) {
	t.Helper()
	pub, priv, err := GenerateKey("test-1")
	if err != nil {
		t.Fatal(err)
	}
	id, pk, err := ParsePublic(pub)
	if err != nil || id != "test-1" {
		t.Fatalf("parse public: %v %q", err, id)
	}
	return Keyring{id: pk}, func(l Licence) []byte {
		f, err := Sign(l, "test-1", priv)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(f)
		return b
	}
}

func sample() Licence {
	return Licence{ID: "LIC-0001", Customer: "Northwind Traders (demo)", IssuedAt: now.Add(-time.Hour),
		NotBefore: now.Add(-time.Hour), ExpiresAt: now.Add(365 * 24 * time.Hour),
		Limits: map[string]int{"agents": 50, "ai_agents": 5, "channels": 4}, Features: []string{"ai", "campaigns"}}
}

func TestSignParseAndTamper(t *testing.T) {
	keys, sign := testKey(t)
	raw := sign(sample())
	f, err := Parse(raw, keys)
	if err != nil {
		t.Fatal(err)
	}
	if f.Licence.Limits["agents"] != 50 || f.KeyID != "test-1" {
		t.Fatalf("parsed: %+v", f)
	}
	// Any change to the signed content breaks the signature.
	for _, edit := range []func(*File){
		func(f *File) { f.Licence.Limits["agents"] = 5000 },
		func(f *File) { f.Licence.ExpiresAt = f.Licence.ExpiresAt.Add(24 * time.Hour) },
		func(f *File) { f.Licence.Customer = "Someone else" },
		func(f *File) { f.Licence.Features = append(f.Licence.Features, "extra") },
	} {
		var g File
		json.Unmarshal(raw, &g)
		edit(&g)
		b, _ := json.Marshal(g)
		if _, err := Parse(b, keys); !errors.Is(err, ErrSignature) {
			t.Errorf("tampered licence: %v", err)
		}
	}
	// Feature order does not matter (canonical form sorts them).
	var g File
	json.Unmarshal(raw, &g)
	g.Licence.Features = []string{"campaigns", "ai"}
	b, _ := json.Marshal(g)
	if _, err := Parse(b, keys); err != nil {
		t.Errorf("reordered features: %v", err)
	}
	// Another key.
	other, _ := testKey(t)
	if _, err := Parse(raw, other); !errors.Is(err, ErrSignature) && !errors.Is(err, ErrUnknown) {
		t.Errorf("other keyring: %v", err)
	}
	if _, err := Parse(raw, Keyring{}); !errors.Is(err, ErrUnknown) {
		t.Errorf("empty keyring: %v", err)
	}
	for _, junk := range []string{"", "{}", `{"format":"zenconnect-licence/v1"}`, strings.Replace(string(raw), `"key_id"`, `"x":1,"key_id"`, 1), "not json"} {
		if _, err := Parse([]byte(junk), keys); err == nil {
			t.Errorf("accepted %q", junk)
		}
	}
	if _, err := Parse([]byte(strings.Repeat(" ", 70<<10)+string(raw)), keys); !errors.Is(err, ErrFormat) {
		t.Errorf("oversize: %v", err)
	}
}

func TestValidate(t *testing.T) {
	bad := []func(*Licence){
		func(l *Licence) { l.ID = "" },
		func(l *Licence) { l.ID = "has space" },
		func(l *Licence) { l.Customer = " " },
		func(l *Licence) { l.ExpiresAt = l.NotBefore },
		func(l *Licence) { l.Limits["seats"] = 3 },
		func(l *Licence) { l.Limits["agents"] = -1 },
		func(l *Licence) { l.ApplianceID = "bad id!" },
	}
	for i, b := range bad {
		l := sample()
		b(&l)
		if l.Validate() == nil {
			t.Errorf("case %d accepted", i)
		}
	}
}

func TestPrivateKeyRoundTripAndTrustDir(t *testing.T) {
	pub, priv, _ := GenerateKey("vendor-2027")
	id, p2, err := DecodePrivate(EncodePrivate("vendor-2027", priv))
	if err != nil || id != "vendor-2027" || !p2.Equal(priv) {
		t.Fatalf("decode private: %v", err)
	}
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "vendor.pub"), []byte(pub+"\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "README"), []byte("ignored"), 0o644)
	kr := Keyring{}
	if err := LoadTrustDir(dir, kr); err != nil || kr["vendor-2027"] == nil || len(kr) != 1 {
		t.Fatalf("trust dir: %v %v", err, kr)
	}
	if err := LoadTrustDir(filepath.Join(dir, "missing"), kr); err != nil {
		t.Errorf("missing trust dir should be empty, got %v", err)
	}
	if len(BuiltIn()) != 0 {
		t.Error("no production key is built in yet")
	}
}

func file(l Licence) *File { return &File{Format: Format, Licence: l, KeyID: "test-1"} }

func usage(a, ai, ch int) map[string]int {
	return map[string]int{"agents": a, "ai_agents": ai, "channels": ch}
}

func TestEvaluateStates(t *testing.T) {
	st, br := Evaluate(nil, usage(3, 1, 0), "", nil, now)
	if st.State != StateUnlicensed || len(br) != 0 || !st.CanAdd["agents"] || st.CallsAffected {
		t.Fatalf("unlicensed: %+v", st)
	}

	st, br = Evaluate(file(sample()), usage(10, 1, 1), "", nil, now)
	if st.State != StateValid || len(br) != 0 || len(st.Warnings) != 0 || *st.DaysLeft != 365 {
		t.Fatalf("valid: %+v", st)
	}

	// 45 of 50 agents = 90%: warning, can still add.
	st, _ = Evaluate(file(sample()), usage(45, 1, 1), "", nil, now)
	if st.State != StateWarning || st.Warnings[0].Code != "limit_near" || !st.CanAdd["agents"] {
		t.Fatalf("near limit: %+v", st)
	}

	// Expires in 12 days.
	l := sample()
	l.ExpiresAt = now.Add(12*24*time.Hour + time.Hour)
	st, _ = Evaluate(file(l), usage(1, 0, 0), "", nil, now)
	if st.State != StateWarning || st.Warnings[0].Code != "expires_soon" || !strings.Contains(st.Warnings[0].Message, "in 12 days") {
		t.Fatalf("expires soon: %+v", st.Warnings)
	}

	l = sample()
	l.NotBefore = now.Add(24 * time.Hour)
	if st, _ = Evaluate(file(l), usage(1, 0, 0), "", nil, now); st.State != StateWarning || st.Warnings[0].Code != "not_yet_valid" {
		t.Fatalf("not yet valid: %+v", st)
	}
}

// Over a limit: warnings for 30 days from the first time it was seen, then only that resource is
// blocked from growing. Calls are never affected.
func TestExceededLimitGraceThenRestricted(t *testing.T) {
	st, br := Evaluate(file(sample()), usage(55, 1, 1), "", nil, now)
	if st.State != StateGrace || len(br) != 1 || br[0].Resource != "agents" || br[0].Used != 55 || br[0].Limit != 50 {
		t.Fatalf("grace: %+v %+v", st, br)
	}
	if !st.CanAdd["agents"] || st.CallsAffected || st.GraceEndsAt == nil || !st.GraceEndsAt.Equal(now.Add(GracePeriod)) {
		t.Fatalf("grace allows: %+v", st)
	}
	if !strings.Contains(st.Warnings[0].Message, "Calls and chats continue") {
		t.Errorf("message: %s", st.Warnings[0].Message)
	}
	first := map[string]time.Time{"agents": now}
	day29 := now.Add(29 * 24 * time.Hour)
	if st, _ = Evaluate(file(sample()), usage(55, 1, 1), "", first, day29); st.State != StateGrace || !st.CanAdd["agents"] {
		t.Fatalf("day 29: %+v", st)
	}
	day30 := now.Add(GracePeriod)
	st, _ = Evaluate(file(sample()), usage(55, 1, 1), "", first, day30)
	if st.State != StateRestricted || st.CanAdd["agents"] || !st.CanAdd["ai_agents"] || !st.CanAdd["channels"] || st.CallsAffected {
		t.Fatalf("day 30: %+v", st)
	}
	// Back under the limit clears it.
	if st, br = Evaluate(file(sample()), usage(50, 1, 1), "", first, day30); st.State == StateRestricted || len(br) != 0 {
		t.Fatalf("back under: %+v", st)
	}
}

// Expired: the 30 days run from the expiry date; after them nothing can be added, calls go on.
func TestExpiredGraceRunsFromExpiry(t *testing.T) {
	l := sample()
	l.ExpiresAt = now.Add(-10 * 24 * time.Hour)
	l.NotBefore = now.Add(-400 * 24 * time.Hour)
	st, br := Evaluate(file(l), usage(1, 0, 0), "", nil, now)
	if st.State != StateGrace || len(br) != 1 || br[0].Resource != "expiry" || !br[0].FirstSeen.Equal(l.ExpiresAt) {
		t.Fatalf("expired: %+v %+v", st, br)
	}
	if !st.GraceEndsAt.Equal(l.ExpiresAt.Add(GracePeriod)) || st.CallsAffected {
		t.Fatalf("grace end: %v", st.GraceEndsAt)
	}
	st, _ = Evaluate(file(l), usage(1, 0, 0), "", nil, now.Add(21*24*time.Hour))
	if st.State != StateRestricted || st.CanAdd["agents"] || st.CanAdd["ai_agents"] || st.CanAdd["channels"] || st.CallsAffected {
		t.Fatalf("expired + 31 days: %+v", st)
	}
}

func TestApplianceBinding(t *testing.T) {
	l := sample()
	l.ApplianceID = "zc-aaaa"
	if st, _ := Evaluate(file(l), usage(1, 0, 0), "zc-aaaa", nil, now); st.State != StateValid {
		t.Fatalf("same appliance: %+v", st)
	}
	st, br := Evaluate(file(l), usage(1, 0, 0), "zc-bbbb", nil, now)
	if st.State != StateGrace || br[0].Resource != "appliance" {
		t.Fatalf("other appliance: %+v", st)
	}
}

func TestApplianceIDFrom(t *testing.T) {
	p := filepath.Join(t.TempDir(), "machine-id")
	os.WriteFile(p, []byte("0123456789abcdef0123456789abcdef\n"), 0o644)
	a, b := ApplianceIDFrom(p), ApplianceIDFrom(p)
	if a == "" || a != b || !strings.HasPrefix(a, "zc-") || strings.Contains(a, "0123456789abcdef") {
		t.Fatalf("appliance id %q", a)
	}
	if ApplianceIDFrom(filepath.Join(t.TempDir(), "none")) != "" {
		t.Error("missing file should give no id")
	}
}
