package itest

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
)

func ring(t *testing.T, spec ...string) *recfile.Keys {
	t.Helper()
	for i, s := range spec {
		id, b, _ := strings.Cut(s, "=")
		spec[i] = id + ":" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte(b), 32))
	}
	k, err := recfile.ParseKeys(strings.Join(spec, ","))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// recorded puts one finished call on the volume and in the index, and returns its path, audio and recording id.
func (e *env) recorded(tn tenant, tok string) (rel string, audio []byte, id string) {
	e.t.Helper()
	call := uuid()
	rel = tn.domain + "/20261222/" + call + ".wav"
	e.writeWAV(rel, 10)
	audio, _ = os.ReadFile(filepath.Join(e.dir, rel))
	e.callEvent(tn.id, "recording_ready", map[string]any{"call_id": call, "path": rel, "duration_sec": 10, "channels": 2})
	rec := e.waitStatus(tok, tn.id, call, "ready")
	return rel, audio, rec["id"].(string)
}

func (e *env) onDisk(rel string) []byte {
	e.t.Helper()
	b, err := os.ReadFile(filepath.Join(e.dir, rel))
	if err != nil {
		e.t.Fatal(err)
	}
	return b
}

func (e *env) read(k *recfile.Keys, rel string) ([]byte, error) {
	f, err := k.Open(filepath.Join(e.dir, rel), rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// The whole life of an archive: plain, encrypted in place, moved to a new key, and back to plain.
// The background worker and its storage checker read the engine configuration
// for their whole lifetime. Exercise them with a dedicated, fixed configuration.
func TestEncryptionWorkerPicksUpNewRecording(t *testing.T) {
	e := setup(t)
	admin := e.token(e.a.id, e.user(e.a.id, "tenant_admin"), "", "tenant_admin")
	e.eng.Keys, e.eng.EncryptMode = ring(t, "k1=a"), engine.EncryptOn
	go e.eng.RunEncryption(e.ctx)
	rel, audio, _ := e.recorded(e.a, admin)
	for end := time.Now().Add(5 * time.Second); bytes.Equal(e.onDisk(rel), audio); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("a new recording was not encrypted")
		}
	}
	if b, err := e.read(e.eng.Keys, rel); err != nil || !bytes.Equal(b, audio) {
		t.Fatal("background encryption did not preserve the audio", err)
	}
}

func TestEncryptionAndTheWayBack(t *testing.T) {
	e := setup(t)
	A := e.a.id
	admin := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	agent := e.token(A, e.user(A, "agent"), "1001", "agent")
	status := func(mode string, total, encrypted, failed int) {
		t.Helper()
		code, s := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", admin, nil)
		if got := fmt.Sprint(code, s["mode"], s["total"], s["encrypted"], s["failed"]); got != fmt.Sprint(200, mode, total, encrypted, failed) {
			t.Fatalf("status: %s, want %s %d/%d failed %d (%v)", got, mode, encrypted, total, failed, s)
		}
	}
	verify := func(id, want string) {
		t.Helper()
		if code, v := e.do("POST", "/api/v1/tenants/"+A+"/recordings/"+id+"/verify", admin, nil); code != 200 || v["result"] != want {
			t.Fatalf("verify: %d %v, want %s", code, v, want)
		}
	}
	if code, _ := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", agent, nil); code != 403 {
		t.Fatal("agent read the encryption status:", code)
	}

	// Recorded before encryption existed.
	rel, audio, id := e.recorded(e.a, admin)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 0 || !bytes.Equal(e.onDisk(rel), audio) {
		t.Fatal("off: the file was touched")
	}
	status("off", 1, 0, 0)

	// Asked for without a key: nothing breaks, and the status says it is not running.
	e.eng.EncryptMode = engine.EncryptOn
	e.eng.Keys = ring(t)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 0 || !bytes.Equal(e.onDisk(rel), audio) {
		t.Fatal("no key: the file was touched")
	}
	if _, s := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", admin, nil); s["ready"] != false {
		t.Fatal("no key reported as ready")
	}

	// Switched on: the old file is encrypted in place, under legal hold too, and still verifies.
	if code, _ := e.do("PUT", "/api/v1/tenants/"+A+"/recordings/"+id+"/legal-hold", admin, map[string]any{"reason": "dispute"}); code != 200 {
		t.Fatal(code)
	}
	before, _ := os.Stat(filepath.Join(e.dir, rel))
	k1 := ring(t, "k1=a")
	e.eng.Keys = k1
	if n := e.eng.EncryptPending(e.ctx, nil); n != 1 {
		t.Fatal("encrypted", n)
	}
	if b := e.onDisk(rel); bytes.Contains(b, []byte("RIFF")) || bytes.Contains(b, make([]byte, 64)) {
		t.Fatal("audio is still readable on disk")
	}
	after, _ := os.Stat(filepath.Join(e.dir, rel))
	if after.Mode().Perm() != before.Mode().Perm() || after.Sys().(*syscall.Stat_t).Gid != before.Sys().(*syscall.Stat_t).Gid || after.ModTime().Sub(before.ModTime()).Abs() > time.Millisecond {
		t.Fatalf("mode, group or time changed: %v -> %v", before, after)
	}
	if b, err := e.read(k1, rel); err != nil || !bytes.Equal(b, audio) {
		t.Fatal("does not read back:", err)
	}
	verify(id, "intact")
	status("on", 1, 1, 0)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 0 {
		t.Fatal("encrypted twice")
	}
	code, rec := e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+id, admin, nil)
	if code != 200 || rec["encrypted"] != true || rec["size_bytes"] != float64(len(audio)) || rec["sha256"] != fmt.Sprintf("%x", sha256.Sum256(audio)) {
		t.Fatalf("index: %v", rec)
	}

	// The event of the finished recording comes again: the row stays as it was.
	e.callEvent(A, "recording_ready", map[string]any{"call_id": rec["call_id"], "path": rel, "duration_sec": 10, "channels": 2})
	time.Sleep(300 * time.Millisecond)
	if _, again := e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+id, admin, nil); again["status"] != "ready" || again["sha256"] != rec["sha256"] || again["encrypted"] != true {
		t.Fatalf("after a repeated event: %v", again)
	}

	// Keep this engine synchronous while changing its key ring and mode below.
	rel2, audio2, id2 := e.recorded(e.a, admin)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 1 {
		t.Fatal("encrypted new recordings", n)
	}
	verify(id2, "intact")

	// A file swapped or changed on disk is noticed.
	good := e.onDisk(rel2)
	bad := bytes.Clone(good)
	bad[len(bad)-1] ^= 1
	_ = os.WriteFile(filepath.Join(e.dir, rel2), bad, 0o640)
	verify(id2, "changed")
	_ = os.WriteFile(filepath.Join(e.dir, rel2), e.onDisk(rel), 0o640)
	verify(id2, "changed")
	_ = os.WriteFile(filepath.Join(e.dir, rel2), good, 0o640)

	// A new key: files move to it, and the old key can go afterwards.
	e.eng.Keys = ring(t, "k2=b", "k1=a")
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		e.eng.EncryptPending(e.ctx, nil)
		if _, err := e.read(ring(t, "k2=b"), rel); err == nil {
			if _, err := e.read(ring(t, "k2=b"), rel2); err == nil {
				break
			}
		}
	}
	e.eng.Keys = ring(t, "k2=b")
	verify(id, "intact")
	verify(id2, "intact")

	// Without its key nothing is lost and nothing is called missing.
	e.eng.Keys = ring(t, "k9=z")
	verify(id, "locked")

	// The way back: plain audio again, bit for bit, so the version before this one can play it.
	e.eng.Keys = ring(t, "k2=b")
	e.eng.EncryptMode = engine.EncryptReverse
	if n := e.eng.EncryptPending(e.ctx, nil); n != 2 {
		t.Fatal("decrypted", n)
	}
	if !bytes.Equal(e.onDisk(rel), audio) || !bytes.Equal(e.onDisk(rel2), audio2) {
		t.Fatal("the audio is not what was recorded")
	}
	verify(id, "intact")
	status("decrypt", 2, 0, 0)
	_, ev := e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+id+"/events", admin, nil)
	var seen []string
	for _, x := range ev["items"].([]any) {
		seen = append(seen, x.(map[string]any)["action"].(string))
	}
	if got := strings.Join(seen, " "); got != "ready hold_set encrypted ready rekeyed decrypted" {
		t.Fatal("history:", got)
	}
	// Nothing but the recordings is left on the volume.
	left, _ := filepath.Glob(filepath.Join(e.dir, e.a.domain, "*", ".*"))
	if len(left) > 0 {
		t.Fatal("left behind:", left)
	}
}

// Files that must not be converted, and a crash half way.
func TestEncryptionLeavesDoubtfulFilesAlone(t *testing.T) {
	e := setup(t)
	A := e.a.id
	admin := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	e.eng.Keys, e.eng.EncryptMode = ring(t, "k1=a"), engine.EncryptOn

	// Changed since it was recorded: converting it would hide that.
	rel, audio, id := e.recorded(e.a, admin)
	changed := append(bytes.Clone(audio[:len(audio)-1]), 7)
	_ = os.WriteFile(filepath.Join(e.dir, rel), changed, 0o640)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 0 || !bytes.Equal(e.onDisk(rel), changed) {
		t.Fatal("a changed file was converted")
	}
	_, s := e.do("GET", "/api/v1/tenants/"+A+"/recording-encryption", admin, nil)
	if s["failed"] != float64(1) || !strings.Contains(fmt.Sprint(s["last_error"]), "checksum") {
		t.Fatalf("not reported: %v", s)
	}
	if _, v := e.do("POST", "/api/v1/tenants/"+A+"/recordings/"+id+"/verify", admin, nil); v["result"] != "changed" {
		t.Fatalf("verify: %v", v)
	}

	// A half-written file from a crash is replaced, not used.
	rel2, audio2, id2 := e.recorded(e.a, admin)
	tmp := filepath.Join(e.dir, filepath.Dir(rel2), "."+filepath.Base(rel2)+".zctmp")
	_ = os.WriteFile(tmp, []byte("half"), 0o600)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 1 {
		t.Fatal("converted", n)
	}
	if b, err := e.read(e.eng.Keys, rel2); err != nil || !bytes.Equal(b, audio2) {
		t.Fatal(err)
	}
	if _, err := os.Stat(tmp); err == nil {
		t.Fatal("the half file is still there")
	}

	// Converted on disk, crashed before the row was written: the row catches up.
	if _, err := e.admin.Exec(e.ctx, "UPDATE rec_recordings SET enc_key_id = NULL WHERE id = $1", id2); err != nil {
		t.Fatal(err)
	}
	same := e.onDisk(rel2)
	if n := e.eng.EncryptPending(e.ctx, nil); n != 1 || !bytes.Equal(e.onDisk(rel2), same) {
		t.Fatal("not caught up", n)
	}

	// Deleting removes an encrypted file like any other.
	if code, _ := e.do("DELETE", "/api/v1/tenants/"+A+"/recordings/"+id2, admin, nil); code != 200 {
		t.Fatal(code)
	}
	if _, err := os.Stat(filepath.Join(e.dir, rel2)); err == nil {
		t.Fatal("the file is still there")
	}
}
