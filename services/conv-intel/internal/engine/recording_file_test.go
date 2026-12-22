package engine

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/recfile"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
)

// Both ways of transcribing a recording open it here: plain or encrypted, the audio is the same.
func TestEncryptedRecordingReadsAsPlainAudio(t *testing.T) {
	dir := t.TempDir()
	keys, err := recfile.ParseKeys("k1:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	pcm := make([]int16, 200_000) // several encrypted parts
	for i := range pcm {
		pcm[i] = int16(i * 7)
	}
	wav := speech.WAV(pcm, 8000, 2)
	rel := "acme.test/20261222/a.wav"
	_ = os.MkdirAll(filepath.Join(dir, filepath.Dir(rel)), 0o755)
	e := &Engine{RecordingsDir: dir, RecordingKeys: keys}
	for _, sealed := range []bool{false, true} {
		body := wav
		if sealed {
			var b bytes.Buffer
			if err := keys.Encrypt(&b, bytes.NewReader(wav), int64(len(wav)), rel); err != nil {
				t.Fatal(err)
			}
			body = b.Bytes()
		}
		if err := os.WriteFile(filepath.Join(dir, rel), body, 0o644); err != nil {
			t.Fatal(err)
		}
		f, err := e.openRecording(rel)
		if err != nil {
			t.Fatal(err)
		}
		rate, ch, frames, err := wavFrames(f)
		if err != nil || rate != 8000 || ch != 2 {
			t.Fatal(sealed, rate, ch, err)
		}
		got, err := io.ReadAll(frames)
		f.Close()
		want := make([]byte, 2*len(pcm))
		for i, v := range pcm {
			binary.LittleEndian.PutUint16(want[2*i:], uint16(v))
		}
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("encrypted=%v: other audio (%v)", sealed, err)
		}
	}
	// A service that was not given keys still reads plain recordings, and says why it cannot read the others.
	if _, err := (&Engine{RecordingsDir: dir}).openRecording(rel); err == nil {
		t.Fatal("read without the key")
	}
}
