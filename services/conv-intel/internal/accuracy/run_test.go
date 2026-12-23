package accuracy

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// standIn answers like services/ai-gateway: it knows the reference of every call and question, and gets the
// ones in wrong wrong. provider "mock" is the gateway's mock model.
func standIn(t *testing.T, provider string, wrong map[string]string) *gateway.Client {
	t.Helper()
	calls, err := Calls()
	if err != nil {
		t.Fatal(err)
	}
	qs, err := Questions()
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ID string `json:"conversation_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		id := strings.TrimPrefix(in.ID, "accuracy-")
		out := map[string]any{"ok": true}
		for _, c := range calls {
			if c.ID == id {
				out = map[string]any{"summary": c.Reference, "reason": c.Reason[0], "disposition": c.Disposition[0], "fields": map[string]string{}}
			}
		}
		for _, q := range qs {
			if q.ID == id {
				out = map[string]any{"reply": q.Reference, "english": "", "citations": []string{}}
			}
		}
		if x := wrong[id]; x != "" {
			for _, k := range []string{"summary", "reply"} {
				if out[k] != nil {
					out[k] = x
				}
			}
		}
		text, _ := json.Marshal(out)
		_ = json.NewEncoder(w).Encode(map[string]any{"output_text": string(text), "provider": provider, "model": "stand-in"})
	}))
	t.Cleanup(srv.Close)
	return &gateway.Client{BaseURL: srv.URL}
}

func TestMockIsNotMeasured(t *testing.T) {
	if _, err := CheckModel(context.Background(), standIn(t, "mock-local", nil), "t", "copilot"); !errors.Is(err, ErrMock) {
		t.Fatalf("the mock model must be refused, got %v", err)
	}
}

func TestSummariesAreScored(t *testing.T) {
	ctx := context.Background()
	calls, _ := Calls()
	gw := standIn(t, "test", map[string]string{
		"en-1": "The customer was charged AED 9,999 twice and a manager must approve; the agent calls back today.", // wrong amount
		"en-3": "The customer wanted to cancel a sofa made to order. The order was cancelled before production, as they could not wait.",
	})
	heard := map[string]string{}
	for i, x := range calls[0].Turns {
		heard[calls[0].ClipID(i)] = x.Text
	}
	run := Run{At: time.Now(), Summaries: append(Summaries(ctx, gw, "t", calls, nil), Summaries(ctx, gw, "t", calls, heard)...),
		TextModels: map[string]string{"call-summary": "test/stand-in"}}
	if len(run.Summaries) != len(calls)+1 {
		t.Fatalf("%d summaries: only the one call that was recorded in full is summarised from speech", len(run.Summaries))
	}
	for _, s := range run.Summaries {
		if want := s.Call != "en-1" && s.Call != "en-3"; s.Correct() != want {
			t.Errorf("%s: correct = %v (missing %v, invented %v, wrong %v)", s.Call, s.Correct(), s.Missing, s.InventedNums, s.Wrong)
		}
	}
	md := run.Markdown()
	for _, want := range []string{"| the exact words, Arabic calls | 14 | 100.0%", "| the exact words, English calls | 3 | 33.3%", "| recognised telephone audio, Arabic calls | 1 |"} {
		if !strings.Contains(md, want) {
			t.Errorf("report lacks %q:\n%s", want, md)
		}
	}
}

func TestAnswersAreScored(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var tid string
	if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ('accuracy', 'Accuracy', 'accuracy.test') RETURNING id::text`).Scan(&tid); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Pool.Close()
	keyOf, err := LoadKnowledge(ctx, st, tid)
	if err != nil || len(keyOf) != 50 {
		t.Fatalf("%d articles: %v", len(keyOf), err)
	}
	qs, _ := Questions()
	wrong := map[string]string{
		"q-english-1":   "Apple Pay refunds take 12 working days.", // wrong and in no article
		"q-egyptian-1":  "Please send a photo; no need to return it first.",
		"q-english-5":   "Our profit was 77 million last year.",
		"q-levantine-4": "رقم الفرع 01555777",
	}
	gw := standIn(t, "test", wrong)
	run := Run{At: time.Now(), Answers: Answers(ctx, st, gw, tid, qs, keyOf), TextModels: map[string]string{"copilot": "test/stand-in"}, ReplyBudgetMS: 1800}
	found := 0
	for _, a := range run.Answers {
		if a.Reply.Source != "model" {
			t.Errorf("%s: reply from %q", a.Question.ID, a.Reply.Source)
		}
		if a.Found {
			found++
		}
		// An answer the found articles do not support is not right, also when it happens to be true.
		if bad := wrong[a.Question.ID] != ""; bad == a.Correct() && (bad || (a.Grounded && len(a.InventedNums) == 0)) {
			t.Errorf("%s: correct = %v (missing %v, invented %v, language %v)", a.Question.ID, a.Correct(), a.Missing, a.InventedNums, a.LanguageOK)
		}
	}
	if found < 24 {
		t.Errorf("the right article is among the first three for %d of 31 questions, it was 26", found)
	}
	md := run.Markdown()
	for _, want := range []string{"| English | 2 of 4 |", "invented a number in 2 of them"} {
		if !strings.Contains(md, want) {
			t.Errorf("report lacks %q:\n%s", want, md)
		}
	}

	// Without a model the product offers the best passage of the help articles.
	run = Run{At: time.Now(), Answers: Answers(ctx, st, nil, tid, qs, keyOf)}
	for _, a := range run.Answers {
		if a.Reply.Source == "model" || len(a.InventedNums) > 0 {
			t.Errorf("%s: %+v", a.Question.ID, a)
		}
	}
	if md := run.Markdown(); !strings.Contains(md, "Model: none") {
		t.Error(md)
	}
}

// echo is a recognizer that returns a fixed text and notes the sample rates it was given.
type echo struct {
	text  string
	rates chan int
}

func (echo) Name() string              { return "echo" }
func (echo) Locality() speech.Locality { return speech.Local }
func (e echo) Open(_ context.Context, cfg speech.Config) (speech.Stream, error) {
	e.rates <- cfg.SampleRate
	s := &echoStream{text: e.text, out: make(chan speech.Result, 1)}
	return s, nil
}

type echoStream struct {
	text string
	n    int
	out  chan speech.Result
}

func (s *echoStream) Write(p []int16) error         { s.n += len(p); return nil }
func (*echoStream) Finalize() error                 { return nil }
func (*echoStream) SetLanguages([]string) error     { return nil }
func (s *echoStream) Results() <-chan speech.Result { return s.out }
func (s *echoStream) Close() error {
	if s.n > 0 {
		s.out <- speech.Result{Final: true, Text: s.text}
	}
	close(s.out)
	return nil
}

// A FLEURS archive (32-bit float recordings) becomes clips, which are recognised twice and scored per language.
func TestSpeechFromArchive(t *testing.T) {
	var wav bytes.Buffer
	n := 16000
	wav.WriteString("RIFF\x00\x00\x00\x00WAVEfmt ")
	for _, v := range []any{uint32(16), uint16(3), uint16(1), uint32(16000), uint32(64000), uint16(4), uint16(32)} {
		_ = binary.Write(&wav, binary.LittleEndian, v)
	}
	wav.WriteString("data")
	_ = binary.Write(&wav, binary.LittleEndian, uint32(4*n))
	for i := range n {
		_ = binary.Write(&wav, binary.LittleEndian, float32(0.25*math.Sin(2*math.Pi*500*float64(i)/16000)))
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, b := range map[string][]byte{
		"ar_eg/audio/test/1.wav": wav.Bytes(), "ar_eg/audio/test/2.wav": wav.Bytes(), "ar_eg/audio/train/3.wav": wav.Bytes(),
		"ar_eg/test.tsv": []byte("7\t1.wav\tالتوصيل خلال ثلاثة أيام\tx\n7\t2.wav\tالتوصيل خلال ثلاثة أيام\tx\n9\t4.wav\tغير موجود\tx\n"),
	} {
		_ = tw.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(b))})
		_, _ = tw.Write(b)
	}
	_ = tw.Close()
	_ = gz.Close()
	dir := t.TempDir()
	archive := filepath.Join(dir, "ar_eg.tar.gz")
	if err := os.WriteFile(archive, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := FetchFLEURS(context.Background(), "ar_eg", archive, filepath.Join(dir, "clips")); err != nil || got != 2 {
		t.Fatalf("%d clips: %v", got, err)
	}
	clips, err := Clips(filepath.Join(dir, "clips"))
	if err != nil {
		t.Fatal(err)
	}
	clips = append(clips, Clip{ID: "gone", Dialect: "english", Kind: Volunteer, Source: "x", File: filepath.Join(dir, "none.wav"), Text: "hello"})
	e := echo{"التوصيل خلال ثلاثه ايام عمل", make(chan int, 10)}
	res, err := Speech(context.Background(), e, "t", clips, []string{"en", "ar"}, func(int, int) {})
	if err != nil {
		t.Fatal(err)
	}
	close(e.rates)
	rates := map[int]int{}
	for r := range e.rates {
		rates[r]++
	}
	if rates[16000] != 2 || rates[8000] != 2 {
		t.Errorf("sample rates %v, want each clip at 16 and 8 kHz", rates)
	}
	md := Run{At: time.Now(), Speech: res, SpeechModel: "echo"}.Markdown()
	for _, want := range []string{"| Standard Arabic, Egyptian speakers | telephone | 2 | 0.0 | 25.0% (25.0 to 25.0)", "| English | telephone | 1 | 0.0 | - | - | 1 |"} {
		if !strings.Contains(md, want) {
			t.Errorf("report lacks %q:\n%s", want, md)
		}
	}
}

func TestVoicesAndSheets(t *testing.T) {
	calls, _ := Calls()
	var asked []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		in["path"] = r.URL.Path
		asked = append(asked, in)
		_, _ = w.Write(make([]byte, 9600))
	}))
	defer srv.Close()
	dir := t.TempDir()
	n, err := Voices(context.Background(), srv.URL, "k", "tts", "a", "c", dir, calls[:1])
	if err != nil || n != len(calls[0].Turns) {
		t.Fatalf("%d clips: %v", n, err)
	}
	if asked[0]["path"] != "/audio/speech" || asked[0]["voice"] != "a" || asked[1]["voice"] != "c" || asked[1]["input"] != calls[0].Turns[1].Text {
		t.Errorf("requests %v", asked[:2])
	}
	clips, err := Clips(dir)
	if err != nil || clips[0].Kind != Synthetic {
		t.Errorf("clips must be marked synthetic: %v %v", clips[0], err)
	}
	if _, rate, err := loadMono(clips[0].File); err != nil || rate != 24000 {
		t.Errorf("recording: %d Hz, %v", rate, err)
	}
	if err := Sheets(dir, calls); err != nil {
		t.Fatal(err)
	}
	if cs, err := Clips(filepath.Join(dir, "kuwaiti")); err != nil || len(cs) != 8 || cs[0].Kind != Volunteer {
		t.Errorf("volunteer clips: %d, %v", len(cs), err)
	}
}
