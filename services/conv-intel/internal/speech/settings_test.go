package speech

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestElevenLabsAdapter(t *testing.T) {
	var key, model, lang string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/speech-to-text" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		_ = r.ParseMultipartForm(1 << 20)
		key, model, lang = r.Header.Get("xi-api-key"), r.FormValue("model_id"), r.FormValue("language_code")
		if _, _, err := r.FormFile("file"); err != nil {
			http.Error(w, "no file", 400)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"text": " I was charged twice. ", "language_code": "eng"})
	}))
	defer srv.Close()
	e := &ElevenLabs{APIKey: "el-key", BaseURL: srv.URL, Model: "scribe_v3"}
	s, err := e.Open(context.Background(), Config{SampleRate: 8000, LanguageHints: []string{"en"}})
	if err != nil {
		t.Fatal(err)
	}
	feed(t, s, synth(8000, 900, 900), 8000)
	go s.Close()
	finals, partials := collect(s)
	if len(finals) != 1 || finals[0].Text != "I was charged twice." || finals[0].Lang != "en" {
		t.Fatalf("finals %+v", finals)
	}
	for _, p := range partials {
		if p.Text != "" {
			t.Fatalf("batch API gave partial text %+v", p)
		}
	}
	if key != "el-key" || model != "scribe_v3" || lang != "en" {
		t.Fatalf("key=%q model=%q lang=%q", key, model, lang)
	}
	if _, err := (&ElevenLabs{}).Open(context.Background(), Config{SampleRate: 8000}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("no key: %v", err)
	}
}

func TestFromTarget(t *testing.T) {
	cases := []struct {
		t    Target
		want string
	}{
		{Target{Provider: "deepgram", BaseURL: "https://api.deepgram.com", APIKey: "k", Model: "nova-3"}, "wss://api.deepgram.com/v1/listen"},
		{Target{Provider: "deepgram", BaseURL: "http://dg.local:8080/v1", APIKey: "k"}, "ws://dg.local:8080/v1/listen"},
		{Target{Provider: "openai", BaseURL: "https://api.openai.com/v1", APIKey: "k", Model: "gpt-4o-transcribe"}, "https://api.openai.com"},
		{Target{Provider: "openai-compatible", BaseURL: "http://whisper:8000/v1/", Locality: "local", Model: "large-v3"}, "http://whisper:8000"},
		{Target{Provider: "elevenlabs", BaseURL: "https://api.elevenlabs.io", APIKey: "k", Model: "scribe_v3"}, "https://api.elevenlabs.io"},
	}
	for _, c := range cases {
		r, err := FromTarget(c.t, nil)
		if err != nil {
			t.Fatalf("%s: %v", c.t.Provider, err)
		}
		var got string
		switch v := r.(type) {
		case *Deepgram:
			got = v.URL
		case *Whisper:
			got = v.BaseURL
			if c.t.Locality == "local" && v.Locality() != Local {
				t.Fatalf("local whisper reported %s", v.Locality())
			}
		case *ElevenLabs:
			got = v.BaseURL
		}
		if got != c.want {
			t.Fatalf("%s: got %q want %q", c.t.Provider, got, c.want)
		}
	}
	if _, err := FromTarget(Target{Provider: "anthropic"}, nil); err == nil {
		t.Fatal("a provider without speech-to-text was accepted")
	}
}

func TestSettingsRecognizer(t *testing.T) {
	var whisperCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		whisperCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer company-key" {
			http.Error(w, "bad key", 401)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"text": "from the company's provider", "language": "en"})
	}))
	defer srv.Close()

	var fetches atomic.Int32
	var tasks []string
	s := &Settings{
		Fetch: func(_ context.Context, tid, task string) ([]Target, error) {
			fetches.Add(1)
			tasks = append(tasks, task)
			switch tid {
			case "with-picks":
				if task == "stt-batch" {
					return []Target{{Provider: "openai-compatible", BaseURL: srv.URL + "/v1", APIKey: "company-key", Model: "whisper-1"}}, nil
				}
				return nil, nil
			case "cloud-pick-on-prem":
				return []Target{{Provider: "deepgram", APIKey: "k", Locality: "cloud"}}, nil
			case "gateway-down":
				return nil, errors.New("status 503")
			}
			return nil, nil
		},
		OnPremOnly: func(tid string) bool { return tid == "cloud-pick-on-prem" },
	}
	// No picks for live audio: the Router moves on to SPEECH_PROVIDERS (here the mock).
	router := &Router{Providers: []Recognizer{s, NewMock(nil)}}
	live, err := router.Open(context.Background(), Config{TenantID: "with-picks", SampleRate: 8000})
	if err != nil {
		t.Fatal(err)
	}
	_ = live.Close()
	if _, ok := live.(*chunkStream); !ok || live.(*chunkStream).name != "mock" {
		t.Fatalf("live stream from %T, want the mock", live)
	}

	// Recordings use the stt-batch pick.
	batch, err := router.Open(context.Background(), Config{TenantID: "with-picks", SampleRate: 8000, Batch: true})
	if err != nil {
		t.Fatal(err)
	}
	feed(t, batch, synth(8000, 900, 900), 8000)
	go batch.Close()
	finals, _ := collect(batch)
	if len(finals) != 1 || finals[0].Text != "from the company's provider" || whisperCalls.Load() != 1 {
		t.Fatalf("finals %+v calls %d", finals, whisperCalls.Load())
	}
	if strings.Join(tasks, ",") != "stt-live,stt-batch" {
		t.Fatalf("tasks %v", tasks)
	}

	// Cached: no new fetch within the TTL.
	n := fetches.Load()
	b2, _ := router.Open(context.Background(), Config{TenantID: "with-picks", SampleRate: 8000, Batch: true})
	_ = b2.Close()
	if fetches.Load() != n {
		t.Fatal("speech settings fetched again within the TTL")
	}

	// A cloud pick is skipped for an on-prem-only company; a gateway error falls through.
	for _, tid := range []string{"cloud-pick-on-prem", "gateway-down"} {
		st, err := router.Open(context.Background(), Config{TenantID: tid, SampleRate: 8000})
		if err != nil {
			t.Fatalf("%s: %v", tid, err)
		}
		if st.(*chunkStream).name != "mock" {
			t.Fatalf("%s: stream from %s", tid, st.(*chunkStream).name)
		}
		_ = st.Close()
	}
}
