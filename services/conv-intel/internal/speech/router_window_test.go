package speech

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func windowTestPCM(rate int) []int16 {
	pcm := make([]int16, rate*6)
	for _, start := range []int{rate / 2, 5 * rate} {
		for i := start; i < start+rate/2; i++ {
			pcm[i] = 2100
		}
	}
	return pcm
}
func TestWindowTimeMapping(t *testing.T) {
	for _, rate := range []int{8000, 16000, 48000} {
		pcm := windowTestPCM(rate)
		pcm[rate*3] = 32000
		w := compactWindow(pcm, rate)
		if len(w.index) != 94 || len(w.audio) != 94*min(rate, 16000)/50 || w.position(1.16) != 5000 {
			t.Fatal(rate, len(w.index), len(w.audio), w.position(1.16))
		}
		lines := w.results(&routerReply{Words: []routerWord{{"Hello?", .22, .68}, {"مرحبا", 1.16, 1.56}, {"[silence]", 1.56, 1.72}}}, SegEvent{StartMS: 10000, EndMS: 15500}, []string{"en", "ar"}, true)
		if len(lines) != 2 || lines[0].StartMS != 10500 || lines[1].StartMS != 15000 || lines[1].Lang != "ar" || lines[1].EndMS > 15500 {
			t.Fatal(lines)
		}
	}
}
func TestRouterContext(t *testing.T) {
	calls := 0
	r := &openRouter{model: "openai/whisper-large-v3", client: &http.Client{Transport: stubRouter(func(q *http.Request) (*http.Response, error) {
		calls++
		var b map[string]any
		if json.NewDecoder(q.Body).Decode(&b) != nil || b["response_format"] != "verbose_json" || b["timestamp_granularities"] == nil {
			t.Error("expected timestamps")
		}
		reply := `{"language":"ta","text":"foreign"}`
		if calls == 1 && b["language"] != nil {
			t.Error("unexpected language override")
		}
		if calls > 1 {
			if b["language"] != "en" {
				t.Error("expected retry")
			}
			reply = `{"language":"English","text":"Ready? Yes.","words":[{"word":"Ready?","start":0.22,"end":0.52},{"word":"Yes.","start":1.16,"end":1.56}]}`
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})}}
	s, _ := r.Open(context.Background(), Config{Batch: true, SampleRate: 8000, LanguageHints: []string{"en", "ar"}})
	if err := s.Write(windowTestPCM(8000)); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	var lines []Result
	for v := range s.Results() {
		lines = append(lines, v)
	}
	if calls != 2 || len(lines) != 2 || lines[1].StartMS != 5000 || lines[0].Text != "Ready?" {
		t.Fatal(calls, lines)
	}
}
func TestWindowNoise(t *testing.T) {
	pcm := make([]int16, 16000)
	for i := 0; i < 600; i++ {
		pcm[i] = 2000
	}
	if len(compactWindow(pcm, 16000).audio) > 0 {
		t.Fatal("uploaded an isolated impulse")
	}
}
func TestWindowBadAlignment(t *testing.T) {
	pcm := windowTestPCM(8000)
	for i := 40000; i < 44000; i++ {
		pcm[i] = 4100
	}
	w := compactWindow(pcm, 8000)
	lines := w.results(&routerReply{Words: []routerWord{{"Okay.", .2, 1.65}}}, SegEvent{EndMS: 6000}, nil, false)
	if len(lines) != 1 || lines[0].StartMS < 4800 || lines[0].EndMS > 5600 {
		t.Fatal(lines)
	}
	a := Result{Text: "I will check the ticket now.", StartMS: 50, EndMS: 2100}
	b := Result{Text: "I will check the ticket again.", StartMS: 2500, EndMS: 4200}
	if overlappingAlternative(a, b) {
		t.Fatal("removed real repetition")
	}
	b.Text = "We will check the ticket now."
	b.StartMS = 80
	if !overlappingAlternative(a, b) {
		t.Fatal("kept overlap")
	}
}
