package itest

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// voicemailWAV writes one second of 8 kHz tone, as mod_voicemail stores a message.
func voicemailWAV(t *testing.T, path string) {
	t.Helper()
	const n = 8000
	b := []byte("RIFF\x00\x00\x00\x00WAVEfmt ")
	b = binary.LittleEndian.AppendUint32(b, 16)
	for _, v := range []uint16{1, 1} {
		b = binary.LittleEndian.AppendUint16(b, v)
	}
	b = binary.LittleEndian.AppendUint32(b, 8000)
	b = binary.LittleEndian.AppendUint32(b, 16000)
	b = binary.LittleEndian.AppendUint16(b, 2)
	b = binary.LittleEndian.AppendUint16(b, 16)
	b = append(b, "data"...)
	b = binary.LittleEndian.AppendUint32(b, 2*n)
	for i := range n {
		v := int16(8000)
		if i/8%2 == 1 {
			v = -8000
		}
		b = binary.LittleEndian.AppendUint16(b, uint16(v))
	}
	binary.LittleEndian.PutUint32(b[4:], uint32(len(b)-8))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestVoicemailToText(t *testing.T) {
	db := testpg.Start(t)
	ctx := t.Context()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a, b := seedTenant(t, ctx, admin, "vma"), seedTenant(t, ctx, admin, "vmb")
	e := start(t, a.id, db.AppURL, t.TempDir())
	dir := t.TempDir()
	e.eng.VoicemailDir = dir
	e.eng.VoicemailSpeech = e.mock
	if err := (&events.Bus{NC: e.nc}).Serve(e.ctx, "voicemail_transcribe", 2, func(ctx context.Context, tid string, data json.RawMessage) any {
		return e.eng.TranscribeVoicemail(ctx, tid, data)
	}); err != nil {
		t.Fatal(err)
	}
	if err := e.nc.Flush(); err != nil {
		t.Fatal(err)
	}
	sql := func(q string, args ...any) {
		t.Helper()
		if _, err := admin.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	// message files; returns the id
	message := func(tn tenant, ext, line string) (id, rel string) {
		id = events.UUIDv7()
		rel = "default/" + tn.domain + "/" + ext + "/msg_" + id + ".wav"
		voicemailWAV(t, filepath.Join(dir, rel))
		if line != "" {
			e.mock.SetScript(id+"/customer", []string{line})
		}
		return id, rel
	}
	ask := func(tid, id, ext, rel string) (r engine.VoicemailReply) {
		t.Helper()
		env, _ := json.Marshal(map[string]any{"type": "zc.insight.cmd.voicemail_transcribe", "tenantid": tid,
			"data": map[string]any{"message_id": id, "extension": ext, "path": rel}})
		m, err := e.nc.Request("zc."+tid+".insight.cmd.voicemail_transcribe", env, 10*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(m.Data, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	stored := func(id string) (status, text string) {
		t.Helper()
		if err := admin.QueryRow(ctx, "SELECT status, coalesce(text, '') FROM voicemail_transcripts WHERE message_id = $1", id).Scan(&status, &text); err != nil {
			t.Fatal(err)
		}
		return
	}

	id, rel := message(a, "1001", "Please call me back about my order, my card is 4111 1111 1111 1111")
	if r := ask(a.id, id, "1001", rel); r.OK || r.Code != "off" {
		t.Fatalf("a company that did not switch it on: %+v", r)
	}
	sql("INSERT INTO pbx_voicemail_policy (tenant_id, transcribe) VALUES ($1, true)", a.id)
	r := ask(a.id, id, "1001", rel)
	if !r.OK || !strings.Contains(r.Text, "Please call me back") || strings.Contains(r.Text, "4111") {
		t.Fatalf("got %+v", r)
	}
	if s, text := stored(id); s != "done" || text != r.Text {
		t.Fatalf("stored %s %q", s, text)
	}
	// asked again: the stored text, not a second reading
	e.mock.SetScript(id+"/customer", []string{"something else"})
	if again := ask(a.id, id, "1001", rel); again != r {
		t.Fatalf("second answer %+v", again)
	}

	idAr, relAr := message(a, "1001", "مرحبا، أرجو الاتصال بي غدا")
	if r := ask(a.id, idAr, "1001", relAr); !r.OK || r.Text != "مرحبا، أرجو الاتصال بي غدا" {
		t.Fatalf("Arabic: %+v", r)
	}
	idQ, relQ := message(a, "1001", " ")
	if r := ask(a.id, idQ, "1001", relQ); r.OK || r.Code != "no_speech" {
		t.Fatalf("no speech: %+v", r)
	}
	if s, _ := stored(idQ); s != "no_speech" {
		t.Fatalf("no speech stored as %s", s)
	}

	// Files of another box, another company or outside the volume are refused.
	idB, relB := message(b, "1001", "company b")
	for name, bad := range map[string][2]string{"other company": {"1001", relB}, "other box": {"1002", rel},
		"outside": {"1001", "default/" + a.domain + "/1001/../../../etc/msg_x.wav"}} {
		if r := ask(a.id, idB, bad[0], bad[1]); r.OK || r.Code != "invalid" {
			t.Errorf("%s: %+v", name, r)
		}
	}
	outside := filepath.Join(t.TempDir(), "x.wav")
	voicemailWAV(t, outside)
	link := "default/" + a.domain + "/1001/msg_" + events.UUIDv7() + ".wav"
	if err := os.Symlink(outside, filepath.Join(dir, link)); err != nil {
		t.Fatal(err)
	}
	if r := ask(a.id, events.UUIDv7(), "1001", link); r.OK || r.Code != "failed" {
		t.Errorf("link out of the volume: %+v", r)
	}
	if r := ask(a.id, events.UUIDv7(), "1001", "default/"+a.domain+"/1001/msg_"+events.UUIDv7()+".wav"); r.Code != "not_found" {
		t.Errorf("missing file: %+v", r)
	}

	// Deleted while it was being read: the text is not written back.
	sql("DELETE FROM voicemail_transcripts WHERE message_id = $1", id)
	if err := e.st.FinishVoicemail(ctx, a.id, id, "done", "late", ""); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := admin.QueryRow(ctx, "SELECT count(*) FROM voicemail_transcripts WHERE message_id = $1", id).Scan(&n); err != nil || n != 0 {
		t.Fatalf("late text stored (%d, %v)", n, err)
	}
	// Company B cannot read company A's text.
	if _, _, _, err := e.st.Voicemail(ctx, b.id, idAr); err == nil {
		t.Fatal("another company read the text")
	}

	e.eng.VoicemailSpeech = nil
	idN, relN := message(a, "1001", "x")
	if r := ask(a.id, idN, "1001", relN); r.Code != "unavailable" {
		t.Fatalf("without a provider: %+v", r)
	}
	e.eng.VoicemailSpeech = &speech.Router{Providers: []speech.Recognizer{e.mock}, OnPremOnly: func(string) bool { return true }}
	if r := ask(a.id, idN, "1001", relN); !r.OK {
		t.Fatalf("on-premises provider: %+v", r)
	}
}
