package speech

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Synth returns rate-Hz PCM: a tone for each speech burst (ms) separated by
// silence (ms).
func synth(rate int, parts ...int) []int16 {
	var out []int16
	for i, ms := range parts {
		n := rate * ms / 1000
		for j := 0; j < n; j++ {
			if i%2 == 0 { // speech
				out = append(out, int16(8000*math.Sin(2*math.Pi*220*float64(j)/float64(rate))))
			} else {
				out = append(out, int16((j%7)-3)) // low noise
			}
		}
	}
	return out
}

func feed(t *testing.T, s Stream, pcm []int16, rate int) {
	t.Helper()
	frame := rate / 50
	for i := 0; i < len(pcm); i += frame {
		end := i + frame
		if end > len(pcm) {
			end = len(pcm)
		}
		if err := s.Write(pcm[i:end]); err != nil {
			t.Fatal(err)
		}
	}
}

func collect(s Stream) (finals, partials []Result) {
	for r := range s.Results() {
		if r.Final {
			finals = append(finals, r)
		} else {
			partials = append(partials, r)
		}
	}
	return
}

func TestMockScriptAndTiming(t *testing.T) {
	m := NewMock(map[string][]string{"customer": {"hello there I need help", "مرحبا أحتاج مساعدة"}})
	s, err := m.Open(context.Background(), Config{Label: "customer", SampleRate: 16000, LanguageHints: []string{"en", "ar"}})
	if err != nil {
		t.Fatal(err)
	}
	feed(t, s, synth(16000, 1200, 900, 1000, 900), 16000)
	go s.Close()
	finals, partials := collect(s)
	if len(finals) != 2 {
		t.Fatalf("finals %+v", finals)
	}
	if finals[0].Text != "hello there I need help" || finals[0].Lang != "en" {
		t.Fatalf("first %+v", finals[0])
	}
	if finals[1].Lang != "ar" {
		t.Fatalf("second lang %+v", finals[1])
	}
	if finals[0].StartMS > 100 || finals[0].EndMS < 1100 || finals[0].EndMS > 1300 {
		t.Fatalf("timing %+v", finals[0])
	}
	if finals[1].StartMS < 1900 || finals[1].StartMS > 2200 {
		t.Fatalf("timing2 %+v", finals[1])
	}
	if len(partials) < 3 {
		t.Fatalf("want partials at least every 300 ms, got %d", len(partials))
	}
}

func TestFinalizeFlushesNow(t *testing.T) {
	m := NewMock(map[string][]string{"caller": {"book me for tomorrow"}})
	s, _ := m.Open(context.Background(), Config{Label: "caller", SampleRate: 8000})
	feed(t, s, synth(8000, 700), 8000) // still speaking: no silence yet
	_ = s.Finalize()
	select {
	case r := <-s.Results():
		for !r.Final {
			r = <-s.Results()
		}
		if !r.FromFinalize || r.Text != "book me for tomorrow" {
			t.Fatalf("got %+v", r)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("finalize did not flush")
	}
	_ = s.Close()
}

func TestRedactingMergesSplitCard(t *testing.T) {
	m := NewMock(map[string][]string{"customer": {"my card number is 4111 1111", "1111 1111 and that's it"}})
	inner, _ := m.Open(context.Background(), Config{Label: "customer", SampleRate: 16000})
	s := NewRedacting(inner)
	feed(t, s, synth(16000, 1000, 800, 1000, 800), 16000)
	go s.Close()
	finals, partials := collect(s)
	if len(finals) != 1 {
		t.Fatalf("want the two halves merged, got %+v", finals)
	}
	if strings.Contains(finals[0].Text, "1111") || !strings.Contains(finals[0].Text, "[card number removed]") {
		t.Fatalf("card leaked: %q", finals[0].Text)
	}
	for _, p := range partials {
		if strings.Contains(p.Text, "1111") {
			t.Fatalf("partial leaked: %q", p.Text)
		}
	}
	if s.Counts().Card != 1 {
		t.Fatalf("counts %+v", s.Counts())
	}
}

func TestRedactingReleasesHeldAfterTimeout(t *testing.T) {
	m := NewMock(map[string][]string{"agent": {"your order is 12345"}})
	inner, _ := m.Open(context.Background(), Config{Label: "agent", SampleRate: 16000})
	s := NewRedacting(inner)
	feed(t, s, synth(16000, 900, 800), 16000)
	start := time.Now()
	for r := range s.Results() {
		if r.Final {
			if r.Text != "your order is 12345" {
				t.Fatalf("got %q", r.Text)
			}
			if d := time.Since(start); d < HoldBack/2 {
				t.Fatalf("released too early: %v", d)
			}
			break
		}
	}
	_ = s.Close()
}

func TestRouterOnPremOnly(t *testing.T) {
	r := &Router{Providers: []Recognizer{&Deepgram{APIKey: "x", URL: "ws://127.0.0.1:1"}, NewMock(nil)},
		OnPremOnly: func(string) bool { return true }}
	s, err := r.Open(context.Background(), Config{SampleRate: 16000})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Close()
	if _, err := (&Router{}).Open(context.Background(), Config{SampleRate: 44100}); err == nil {
		t.Fatal("bad rate accepted")
	}
}

func TestWhisperAdapter(t *testing.T) {
	var gotLang, gotModel string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		_ = r.ParseMultipartForm(1 << 20)
		gotLang, gotModel = r.FormValue("language"), r.FormValue("model")
		f, _, err := r.FormFile("file")
		if err != nil {
			http.Error(w, "no file", 400)
			return
		}
		pcm, rate, ch, err := ReadWAV(f)
		if err != nil || rate != 16000 || ch != 1 || len(pcm) < 8000 {
			http.Error(w, "bad wav", 400)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"text": " مرحبا ", "language": "arabic"})
	}))
	defer srv.Close()
	wh := &Whisper{BaseURL: srv.URL, Model: "large-v3"}
	s, _ := wh.Open(context.Background(), Config{SampleRate: 16000, LanguageHints: []string{"ar-AE"}})
	feed(t, s, synth(16000, 800, 800), 16000)
	go s.Close()
	finals, _ := collect(s)
	if len(finals) != 1 || finals[0].Text != "مرحبا" || finals[0].Lang != "ar" {
		t.Fatalf("finals %+v", finals)
	}
	if gotLang != "ar" || gotModel != "large-v3" {
		t.Fatalf("form lang=%q model=%q", gotLang, gotModel)
	}
}

func TestDeepgramAdapterAgainstFake(t *testing.T) {
	var auth, query string
	got := make(chan int, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, query = r.Header.Get("Authorization"), r.URL.RawQuery
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		ctx := r.Context()
		bytesIn := 0
		for {
			typ, b, err := c.Read(ctx)
			if err != nil {
				return
			}
			if typ == websocket.MessageBinary {
				bytesIn += len(b)
				if bytesIn == 640*5 {
					_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"Results","is_final":false,"start":0,"duration":0.1,"channel":{"alternatives":[{"transcript":"my card","confidence":0.5}]}}`))
				}
				continue
			}
			var m map[string]string
			_ = json.Unmarshal(b, &m)
			switch m["type"] {
			case "Finalize":
				got <- bytesIn
				_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"Results","is_final":true,"from_finalize":true,"start":0,"duration":0.2,"channel":{"alternatives":[{"transcript":"my card is 4111 1111 1111 1111","confidence":0.9,"languages":["en"]}]}}`))
			case "CloseStream":
				_ = c.Close(websocket.StatusNormalClosure, "")
				return
			}
		}
	}))
	defer srv.Close()
	d := &Deepgram{APIKey: "test-key", URL: "ws" + strings.TrimPrefix(srv.URL, "http")}
	inner, err := d.Open(context.Background(), Config{SampleRate: 16000, LanguageHints: []string{"en", "ar"}})
	if err != nil {
		t.Fatal(err)
	}
	s := NewRedacting(inner)
	for i := 0; i < 5; i++ {
		_ = s.Write(make([]int16, 320))
	}
	_ = s.Finalize()
	<-got
	var final Result
	for r := range s.Results() {
		if r.Final {
			final = r
			break
		}
	}
	_ = s.Close()
	if auth != "Token test-key" || !strings.Contains(query, "language=multi") || !strings.Contains(query, "sample_rate=16000") {
		t.Fatalf("auth %q query %q", auth, query)
	}
	if !final.FromFinalize || final.Text != "my card is [card number removed]" || final.Lang != "en" {
		t.Fatalf("final %+v", final)
	}
}

func TestWAVRoundTrip(t *testing.T) {
	pcm := []int16{1, -2, 300, -32768, 32767, 0}
	out, rate, ch, err := ReadWAV(bytes.NewReader(WAV(pcm, 8000, 2)))
	if err != nil || rate != 8000 || ch != 2 || len(out) != len(pcm) || out[3] != -32768 {
		t.Fatalf("%v %d %d %v", err, rate, ch, out)
	}
	l, r := Deinterleave(out)
	if l[1] != 300 || r[1] != -32768 {
		t.Fatal(l, r)
	}
	if len(Upsample8to16(l)) != 6 {
		t.Fatal("upsample")
	}
}

func TestMockScriptFileStartsEachCallAtTheFirstLine(t *testing.T) {
	f := filepath.Join(t.TempDir(), "script.json")
	if err := os.WriteFile(f, []byte(`{"caller": ["lookup_order A-100", "I want a person"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	m := NewMock(nil)
	m.ScriptFile = f
	final := func(callID string) string {
		s, err := m.Open(context.Background(), Config{CallID: callID, Label: "caller", SampleRate: 8000})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		feed(t, s, synth(8000, 700), 8000)
		_ = s.Finalize()
		for r := range s.Results() {
			if r.Final {
				return r.Text
			}
		}
		return ""
	}
	if a, b := final("call-1"), final("call-2"); a != "lookup_order A-100" || b != "lookup_order A-100" {
		t.Fatalf("each call starts at line 1: %q %q", a, b)
	}
	bad := filepath.Join(t.TempDir(), "bad.json")
	_ = os.WriteFile(bad, []byte(`{"caller": "not a list"}`), 0o600)
	m.ScriptFile = bad
	if _, err := m.Open(context.Background(), Config{CallID: "c3", Label: "caller", SampleRate: 8000}); err == nil {
		t.Fatal("an unreadable script must fail the stream")
	}
	m2 := NewMock(nil)
	m2.ScriptFile = filepath.Join(t.TempDir(), "missing.json")
	if _, err := m2.Open(context.Background(), Config{CallID: "c4", Label: "caller", SampleRate: 8000}); err != nil {
		t.Fatalf("a missing script file means placeholders: %v", err)
	}
}
