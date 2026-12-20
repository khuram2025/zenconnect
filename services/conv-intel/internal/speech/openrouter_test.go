package speech

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type stubRouter func(*http.Request) (*http.Response, error)

func (f stubRouter) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestRouterSpeech(t *testing.T) {
	r := &openRouter{model: "openai/whisper-large-v3", client: &http.Client{Transport: stubRouter(func(q *http.Request) (*http.Response, error) {
		var b struct {
			Input map[string]string `json:"input_audio"`
		}
		if q.URL.String() != routerBase+"/audio/transcriptions" || json.NewDecoder(q.Body).Decode(&b) != nil || !strings.HasPrefix(b.Input["data"], "UklG") {
			t.Error("invalid speech request")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{\"text\":\"\u0645\u0631\u062d\u0628\u0627\"}"))}, nil
	})}}
	reply, err := r.recognize(context.Background(), []int16{50}, 16000, "", "")
	if err != nil || guessLang(*reply.Text, nil) != "ar" {
		t.Fatal(err)
	}
	if _, err := r.Open(context.Background(), Config{}); err == nil {
		t.Fatal("unexpected live mode")
	}
	r.client.Transport = stubRouter(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 429, Body: io.NopCloser(strings.NewReader("private"))}, nil
	})
	s, _ := r.Open(context.Background(), Config{Batch: true, SampleRate: 8000})
	pcm := make([]int16, 4000)
	for i := range pcm {
		pcm[i] = 3000
	}
	s.Write(pcm)
	if err := s.Close(); err == nil || !strings.Contains(err.Error(), "429") || strings.Contains(err.Error(), "private") {
		t.Fatal(err)
	}
}
