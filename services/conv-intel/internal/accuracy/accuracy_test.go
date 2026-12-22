package accuracy

import (
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge/kbtest"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"math"
	"slices"
	"testing"
)

func TestNormalize(t *testing.T) {
	for in, want := range map[string]string{
		"أُريدُ إِلغاءَ الطَّلبيّة، لو سمحت!": "اريد الغاء الطلبيه لو سمحت",
		"مشـــكلة في ٱلفاتورة على ١٢٣٤":       "مشكله في الفاتوره علي 1234",
		"Don't  charge AED 1,000.":            "dont charge aed 1000",
		"آسف":                                 "اسف",
		"مؤكد":                                "موكد",
	} {
		if got := Normalize(in); got != want {
			t.Errorf("Normalize(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCompare(t *testing.T) {
	e := Compare("وين طلبي رقم 4471 تأخر", "وين طلبي رقم 4471 متأخر مرة")
	if e.WordErrors != 2 || e.Words != 5 {
		t.Errorf("got %+v, want 2 word errors in 5 words", e)
	}
	if e := Compare("one two three", ""); e.WordErrors != 3 || e.CharErrors != 11 {
		t.Errorf("nothing recognised: %+v", e)
	}
	if e := Compare("الفاتورة", "الفاتوره"); e.WordErrors != 0 || e.CharErrors != 0 {
		t.Errorf("spelling variants must be equal: %+v", e)
	}
}

func TestIntervals(t *testing.T) {
	if s := Share(9, 10); s.Pct != 90 || s.Low < 55 || s.Low > 62 || s.High < 97 || s.High > 99 {
		t.Errorf("9 of 10: %+v", s)
	}
	errs, words := make([]int, 200), make([]int, 200)
	for i := range errs {
		errs[i], words[i] = i%5, 20 // 10% on average
	}
	r := ErrorRate(errs, words)
	if r.Pct != 10 || r.Low < 8 || r.Low >= 10 || r.High <= 10 || r.High > 12 {
		t.Errorf("error rate: %+v", r)
	}
	if ErrorRate(nil, nil) != (Rate{}) || Share(0, 0) != (Rate{}) {
		t.Error("no data gives no rate")
	}
}

// A tone inside the telephone band survives, tones outside it do not, and A-law adds little noise.
func TestTelephone(t *testing.T) {
	level := func(hz float64) float64 {
		pcm := make([]int16, 16000)
		for i := range pcm {
			pcm[i] = int16(8000 * math.Sin(2*math.Pi*hz*float64(i)/16000))
		}
		out := Telephone(pcm, 16000)
		if len(out) != 8000 {
			t.Fatalf("%d samples, want 8000", len(out))
		}
		var s float64
		for _, v := range out[500:7500] {
			s += float64(v) * float64(v)
		}
		return math.Sqrt(s/7000) / (8000 / math.Sqrt2)
	}
	if l := level(1000); l < 0.95 || l > 1.05 {
		t.Errorf("1 kHz: %.2f of its level, want about 1", l)
	}
	for _, hz := range []float64{60, 5000, 7000} {
		if l := level(hz); l > 0.1 {
			t.Errorf("%.0f Hz: %.2f of its level, want almost none", hz, l)
		}
	}
	for _, s := range []int16{0, 100, -100, 3000, -12000, 32767, -32768} {
		if d := math.Abs(float64(alaw(s)) - float64(s)); d > 16+math.Abs(float64(s))/16 {
			t.Errorf("alaw(%d) = %d", s, alaw(s))
		}
	}
}

// The written test data must pass its own checks: a correct answer or summary may never be scored as wrong.
func TestReferencesPass(t *testing.T) {
	calls, err := Calls()
	if err != nil {
		t.Fatal(err)
	}
	st := store.DefaultSettings()
	codes := func(l []store.Disposition) (out []string) {
		for _, d := range l {
			out = append(out, d.Code)
		}
		return out
	}
	for _, c := range calls {
		var script string
		for _, x := range c.Turns {
			script += x.Text + "\n"
		}
		s := store.Summary{Summary: c.Reference, Reason: &c.Reason[0], Disposition: &c.Disposition[0]}
		if r := CheckSummary(c, script, s, true); !r.Correct() || !r.ReasonOK || !r.DispositionOK {
			t.Errorf("%s: missing %v, wrong %v, invented %v", c.ID, r.Missing, r.Wrong, r.InventedNums)
		}
		for _, x := range c.Reason {
			if !slices.Contains(codes(st.Reasons), x) {
				t.Errorf("%s: unknown reason %s", c.ID, x)
			}
		}
		for _, x := range c.Disposition {
			if !slices.Contains(codes(st.Dispositions), x) {
				t.Errorf("%s: unknown disposition %s", c.ID, x)
			}
		}
		// A summary of another call must not pass.
		for _, o := range calls {
			if o.ID != c.ID && CheckSummary(c, script, store.Summary{Summary: o.Reference}, true).Correct() {
				t.Errorf("%s: the summary of %s passes", c.ID, o.ID)
			}
		}
	}
	qs, err := Questions()
	if err != nil {
		t.Fatal(err)
	}
	docs, _, err := kbtest.LoadEval()
	if err != nil {
		t.Fatal(err)
	}
	articles := map[string]string{}
	for _, d := range docs {
		articles[d.Key] = d.Markdown
	}
	seen := map[string]bool{}
	for _, q := range qs {
		lang := "en/"
		if arabic(q.Q) {
			lang = "ar/"
		}
		if q.Article != "" && articles[lang+q.Article] == "" {
			t.Errorf("%s: no article %s", q.ID, q.Article)
		}
		if r := CheckAnswer(q, q.Q+articles[lang+q.Article], store.Suggestion{Text: q.Reference}, true); len(r.Missing)+len(r.InventedNums) > 0 || !r.LanguageOK {
			t.Errorf("%s: missing %v, invented %v, language %v", q.ID, r.Missing, r.InventedNums, r.LanguageOK)
		}
		if seen[q.ID] {
			t.Errorf("%s twice", q.ID)
		}
		seen[q.ID] = true
	}
}

func TestChecksFindMistakes(t *testing.T) {
	if n := unsupported("Refund of AED 450 in 7 days, order 1234", "طلب ١٢٣٤ خلال أسبوع"); !slices.Equal(n, []string{"450"}) {
		t.Errorf("invented numbers: %v", n)
	}
	if n := unsupported("at 15:00 or 3 PM", "الساعة 3 العصر"); len(n) != 0 {
		t.Errorf("3 PM is 15:00: %v", n)
	}
	q := Question{Q: "كم يوم للإرجاع؟", Facts: []Fact{{"15 days", []string{"15"}}}}
	for text, ok := range map[string]bool{"خلال 15 يوماً": true, "خلال 30 يوماً": false, "Within 15 days": false, "": false} {
		if r := CheckAnswer(q, "الإرجاع خلال 15 يوماً", store.Suggestion{Text: text}, text != ""); (len(r.Missing) == 0 && r.LanguageOK) != ok {
			t.Errorf("%q: %+v", text, r)
		}
	}
}
