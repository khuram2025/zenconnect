package itest

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
)

// A standby that takes over has the newest rows with files that were copied some minutes earlier. What the index says
// about a file is therefore checked against the file, and set right.
func TestFilesOlderThanTheIndex(t *testing.T) {
	e := setup(t)
	A := e.a.id
	admin := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	k1 := ring(t, "k1=a")
	e.eng.Keys, e.eng.EncryptMode = k1, engine.EncryptOn
	counts := func() string {
		t.Helper()
		_, s := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", admin, nil)
		return fmt.Sprint(s["encrypted"], "/", s["total"], " failed ", s["failed"])
	}
	want := func(what, got, want string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: %s, want %s", what, got, want)
		}
	}
	verify := func(id string) string {
		t.Helper()
		_, v := e.do("POST", "/api/v1/tenants/"+A+"/recordings/"+id+"/verify", admin, nil)
		return fmt.Sprint(v["result"])
	}
	history := func(id string) string {
		t.Helper()
		_, ev := e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+id+"/events", admin, nil)
		var out []string
		for _, x := range ev["items"].([]any) {
			out = append(out, x.(map[string]any)["action"].(string))
		}
		return strings.Join(out, " ")
	}
	put := func(rel string, b []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(e.dir, rel), b, 0o640); err != nil {
			t.Fatal(err)
		}
	}
	settle := func(corrected, converted int) {
		t.Helper()
		if n, m := e.eng.CheckStored(e.ctx, true), e.eng.EncryptPending(e.ctx, nil); n != corrected || m != converted {
			t.Fatalf("%d rows corrected and %d files converted, want %d and %d", n, m, corrected, converted)
		}
	}

	same, _, _ := e.recorded(e.a, admin)
	stale, audio, id := e.recorded(e.a, admin)
	part, whole, partID := e.recorded(e.a, admin)
	gone, _, goneID := e.recorded(e.a, admin)
	settle(0, 4)
	untouched := e.onDisk(same)
	old := e.onDisk(stale)

	// The plain file from before the conversion, a plain part of a recording, and one that was not copied yet.
	put(stale, audio)
	put(part, whole[:len(whole)/2])
	_ = os.Remove(filepath.Join(e.dir, gone))
	if n := e.eng.EncryptPending(e.ctx, nil); n != 0 {
		t.Fatal("converted without a check:", n)
	}
	if n := e.eng.CheckStored(e.ctx, true); n != 2 {
		t.Fatal("corrected", n)
	}
	want("the console after the check", counts(), "2/4 failed 0")
	settle(0, 2)
	want("the console after the conversion", counts(), "4/4 failed 0")
	for rel, b := range map[string][]byte{stale: audio, part: whole[:len(whole)/2]} {
		if got, err := e.read(k1, rel); err != nil || !bytes.Equal(got, b) || bytes.Contains(e.onDisk(rel), []byte("RIFF")) {
			t.Fatal("not stored encrypted, or other audio:", err)
		}
	}
	if !bytes.Equal(e.onDisk(same), untouched) {
		t.Fatal("a good file was touched")
	}
	want("verify", verify(id)+" "+verify(partID)+" "+verify(goneID), "intact changed missing")
	want("history", history(id), "ready encrypted encrypt_failed encrypted")

	// The other server returns and sends the whole recording, plain, in place of the encrypted part.
	put(part, whole)
	settle(1, 1)
	want("verify the whole", verify(partID), "intact")
	if bytes.Contains(e.onDisk(part), []byte("RIFF")) {
		t.Fatal("the whole recording stayed plain")
	}
	settle(0, 0)

	// A file under the old key, whose row names the new one: it moves, so the old key can go.
	_ = os.WriteFile(filepath.Join(e.dir, gone), []byte("x"), 0o640) // back, but damaged: reported by Verify, not lost
	e.eng.Keys = ring(t, "k2=b", "k1=a")
	e.eng.CheckStored(e.ctx, true)
	e.eng.EncryptPending(e.ctx, nil)
	put(stale, old)
	settle(1, 1)
	if _, err := e.read(ring(t, "k2=b"), stale); err != nil {
		t.Fatal("still needs the old key:", err)
	}

	// The way back: a file that is still encrypted although the row says plain would be unreadable without the key.
	sealed := e.onDisk(stale)
	e.eng.EncryptMode = engine.EncryptReverse
	settle(0, 4)
	want("taken back", counts(), "0/4 failed 0")
	put(stale, sealed)
	settle(1, 1)
	if !bytes.Equal(e.onDisk(stale), audio) {
		t.Fatal("not plain again")
	}
}

// After a start the console counts only files that were looked at, and the service sets the rest right by itself.
func TestStartChecksTheFiles(t *testing.T) {
	e := setup(t)
	A := e.a.id
	admin := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	e.eng.Keys, e.eng.EncryptMode = ring(t, "k1=a"), engine.EncryptOn
	rel, audio, _ := e.recorded(e.a, admin)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 1 {
		t.Fatal(n)
	}
	_ = os.WriteFile(filepath.Join(e.dir, rel), audio, 0o640)
	go e.eng.RunEncryption(e.ctx)
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		plain := bytes.Equal(e.onDisk(rel), audio)
		_, s := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", admin, nil)
		if s["encrypted"] == float64(1) {
			if bytes.Contains(e.onDisk(rel), []byte("RIFF")) {
				t.Fatal("called encrypted while the file is plain")
			}
			return
		}
		if time.Now().After(end) {
			t.Fatalf("not set right: plain %v, %v", plain, s)
		}
	}
}
