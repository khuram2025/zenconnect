package accuracy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Quality is what the recognizer hears.
type Quality string

const (
	Studio Quality = "recording" // 16 kHz
	Phone  Quality = "telephone" // 8 kHz A-law
)

// SpeechResult is one clip recognised once.
type SpeechResult struct {
	Clip    Clip    `json:"clip"`
	Quality Quality `json:"quality"`
	Text    string  `json:"text"`
	Seconds float64 `json:"seconds"`
	Failed  string  `json:"failed,omitempty"` // the service gave no result; not counted as wrong words
	Errors  Errors  `json:"errors"`
}

// SummaryResult is one summary and what is wrong with it.
type SummaryResult struct {
	Call          string        `json:"call"`
	Dialect       string        `json:"dialect"`
	FromSpeech    bool          `json:"from_speech"` // written from the recognised telephone audio, not the script
	Summary       store.Summary `json:"summary"`
	Failed        bool          `json:"failed"` // the model gave no usable summary
	Facts         int           `json:"facts"`
	Missing       []string      `json:"missing"`
	Wrong         bool          `json:"wrong"`
	InventedNums  []string      `json:"invented_numbers"`
	ReasonOK      bool          `json:"reason_ok"`
	DispositionOK bool          `json:"disposition_ok"`
	MS            int64         `json:"ms"`
}

// Correct means every fact is there and nothing checked is wrong or invented.
func (s SummaryResult) Correct() bool {
	return !s.Failed && len(s.Missing) == 0 && !s.Wrong && len(s.InventedNums) == 0
}

// AnswerResult is one suggested reply and what is wrong with it.
type AnswerResult struct {
	Question     Question         `json:"question"`
	Reply        store.Suggestion `json:"reply"`
	None         bool             `json:"none"`          // no reply at all
	Found        bool             `json:"found"`         // the right article was among the three given to the model
	Grounded     bool             `json:"grounded"`      // the reply could rest on it: found, and not quoted from another article
	Missing      []string         `json:"missing"`       //
	InventedNums []string         `json:"invented_nums"` // numbers in neither the question nor the articles
	LanguageOK   bool             `json:"language_ok"`
	MS           int64            `json:"ms"`
}

// Correct means every fact is there and comes from the right article, no number is invented and it is in the
// customer's language.
func (a AnswerResult) Correct() bool {
	return !a.None && (a.Grounded || a.Question.Article == "") && len(a.Missing) == 0 && len(a.InventedNums) == 0 && a.LanguageOK
}

// parallel runs f for 0..n-1, a few at a time, in no particular order.
func parallel(ctx context.Context, n, workers int, f func(i int)) {
	var wg sync.WaitGroup
	next := make(chan int)
	for range workers {
		wg.Go(func() {
			for i := range next {
				f(i)
			}
		})
	}
	for i := 0; i < n && ctx.Err() == nil; i++ {
		next <- i
	}
	close(next)
	wg.Wait()
}

// Recognize runs a recording through the product's recognizer the way a call recording goes through it
// (engine.TranscribeRecording): whole channel, company languages, 20 ms at a time.
func Recognize(ctx context.Context, r speech.Recognizer, tid string, pcm []int16, rate int, languages []string) (string, error) {
	st, err := r.Open(ctx, speech.Config{TenantID: tid, Label: "customer", SampleRate: rate, LanguageHints: languages, Batch: true})
	if err != nil {
		return "", err
	}
	rs := speech.NewRedacting(st)
	done := make(chan string)
	go func() {
		var out []string
		for x := range rs.Results() {
			if x.Final && x.Text != "" {
				out = append(out, x.Text)
			}
		}
		done <- strings.Join(out, " ")
	}()
	for j := 0; j < len(pcm); j += rate / 50 {
		if rs.Write(pcm[j:min(j+rate/50, len(pcm))]) != nil {
			break
		}
	}
	err = rs.Close()
	return <-done, err
}

// Speech recognises every clip as recorded and as a telephone would carry it.
func Speech(ctx context.Context, r speech.Recognizer, tid string, clips []Clip, languages []string, progress func(done, all int)) ([]SpeechResult, error) {
	qualities := []Quality{Studio, Phone}
	out := make([]SpeechResult, len(clips)*len(qualities))
	var mu sync.Mutex
	done := 0
	parallel(ctx, len(out), 6, func(i int) {
		c, q := clips[i/2], qualities[i%2]
		res := SpeechResult{Clip: c, Quality: q}
		pcm, rate, err := loadMono(c.File)
		if err == nil {
			res.Seconds = float64(len(pcm)) / float64(rate)
			if q == Phone {
				pcm, rate = Telephone(pcm, rate), 8000
			} else {
				pcm, rate = Wideband(pcm, rate), 16000
			}
			for try := range 3 { // a busy service is not a wrong word
				if res.Text, err = Recognize(ctx, r, tid, pcm, rate, languages); err == nil || ctx.Err() != nil {
					break
				}
				time.Sleep(time.Duration(try+1) * time.Second)
			}
		}
		if err != nil {
			res.Failed = err.Error()
		} else {
			res.Errors = Compare(c.Text, res.Text)
		}
		out[i] = res
		mu.Lock()
		done++
		progress(done, len(out))
		mu.Unlock()
	})
	return out, ctx.Err()
}

func loadMono(path string) ([]int16, int, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	pcm, rate, ch, err := speech.ReadWAV(f)
	if err != nil {
		return nil, 0, fmt.Errorf("%s: %w", path, err)
	}
	if rate < 8000 || len(pcm) == 0 {
		return nil, 0, fmt.Errorf("%s: %d samples at %d Hz", path, len(pcm), rate)
	}
	if ch == 2 {
		l, r := speech.Deinterleave(pcm)
		for i := range l {
			l[i] = int16((int(l[i]) + int(r[i])) / 2)
		}
		pcm = l
	}
	return pcm, rate, nil
}

// ErrMock means the gateway has no real model: there is nothing to measure.
var ErrMock = errors.New("the AI gateway answers with its mock model, so there is no accuracy to measure: set a real model for the tasks copilot and call-summary")

// CheckModel asks each route one question and returns the models that answer, or ErrMock.
func CheckModel(ctx context.Context, gw *gateway.Client, tid string, routes ...string) (map[string]string, error) {
	out := map[string]string{}
	for _, route := range routes {
		r, err := gw.JSON(ctx, gateway.Request{TenantID: tid, ConversationID: "accuracy-check-" + route, Route: route,
			System: `Reply with JSON only: {"ok":true}`, User: "Say ok.", MaxTokens: 300})
		if err != nil {
			return nil, fmt.Errorf("%s: %w", route, err)
		}
		if r.Mock() {
			return nil, ErrMock
		}
		out[route] = r.Provider + "/" + r.Model
	}
	return out, nil
}

// Summaries writes a summary of every call and checks it. heard replaces the script by what the recognizer made of
// it (clip id to text); calls that were not recorded in full are left out then.
func Summaries(ctx context.Context, gw *gateway.Client, tid string, calls []Call, heard map[string]string) []SummaryResult {
	if heard != nil {
		calls = slices.DeleteFunc(slices.Clone(calls), func(c Call) bool {
			for i := range c.Turns {
				if _, ok := heard[c.ClipID(i)]; !ok {
					return true
				}
			}
			return false
		})
	}
	out := make([]SummaryResult, len(calls))
	st := store.DefaultSettings()
	parallel(ctx, len(calls), 4, func(i int) {
		c := calls[i]
		segs := make([]store.Segment, len(c.Turns))
		var script strings.Builder
		for j, t := range c.Turns {
			segs[j] = store.Segment{Seq: j + 1, Speaker: t.Speaker, Text: t.Text}
			script.WriteString(t.Text + "\n")
			if heard != nil {
				segs[j].Text = heard[c.ClipID(j)]
			}
		}
		t0 := time.Now()
		s, ok := engine.MeasureSummary(ctx, gw, tid, "accuracy-"+c.ID, segs, st)
		out[i] = CheckSummary(c, script.String(), s, ok)
		out[i].FromSpeech, out[i].MS = heard != nil, time.Since(t0).Milliseconds()
	})
	return out
}

// CheckSummary compares a summary with what was said on the call.
func CheckSummary(c Call, script string, s store.Summary, ok bool) SummaryResult {
	r := SummaryResult{Call: c.ID, Dialect: c.Dialect, Summary: s, Failed: !ok, Facts: len(c.Facts)}
	text := strings.Join([]string{s.Summary, s.Fields["reason"], s.Fields["resolution"], s.Fields["follow_up"]}, " . ")
	r.Missing = missing(c.Facts, text)
	r.Wrong = matches(c.Wrong, Normalize(text))
	r.InventedNums = unsupported(text, script)
	r.ReasonOK = s.Reason != nil && slices.Contains(c.Reason, *s.Reason)
	r.DispositionOK = s.Disposition != nil && slices.Contains(c.Disposition, *s.Disposition)
	return r
}

// Answers asks every question as a customer on a call and checks the reply the agent would be offered. st holds the
// test knowledge base; keyOf maps a document id to its article ("ar/01-returns").
func Answers(ctx context.Context, st *store.Store, gw *gateway.Client, tid string, qs []Question, keyOf map[string]string) []AnswerResult {
	out := make([]AnswerResult, len(qs))
	parallel(ctx, len(qs), 4, func(i int) {
		q := qs[i]
		t0 := time.Now()
		s, ok := engine.MeasureReply(ctx, st, gw, tid, "accuracy-"+q.ID, []store.Segment{{Seq: 1, Speaker: "customer", Text: q.Q}}, store.DefaultSettings())
		ms := time.Since(t0).Milliseconds()
		// What the reply could use: the same search the product made.
		hits, _ := st.Search(ctx, tid, q.Q, s.Language, 3)
		if len(hits) == 0 {
			hits, _ = st.Search(ctx, tid, q.Q, "", 3)
		}
		right := func(doc string) bool {
			_, article, _ := strings.Cut(keyOf[doc], "/")
			return q.Article != "" && article == q.Article
		}
		source, found := q.Q, false
		for _, h := range hits {
			source += "\n" + h.Title + "\n" + h.Snippet
			found = found || right(h.DocumentID)
		}
		r := CheckAnswer(q, source, s, ok)
		r.Found, r.Grounded, r.MS = found, found, ms
		if s.Source == "knowledge" {
			r.Grounded = right(s.Citations[0].ArticleID)
		}
		out[i] = r
	})
	return out
}

// CheckAnswer compares a reply with the facts and the articles it may use.
func CheckAnswer(q Question, source string, s store.Suggestion, ok bool) AnswerResult {
	r := AnswerResult{Question: q, Reply: s, None: !ok}
	r.Missing = missing(q.Facts, s.Text)
	r.InventedNums = unsupported(s.Text, source)
	r.LanguageOK = q.Dialect == "arabic_english" || arabic(s.Text) == arabic(q.Q)
	return r
}
