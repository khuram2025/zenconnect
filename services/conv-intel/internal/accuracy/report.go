package accuracy

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Run is everything one measurement produced. It is written as JSON next to the report, so any number in the
// report can be traced to the clips, answers and summaries behind it.
type Run struct {
	At            time.Time         `json:"at"`
	SpeechModel   string            `json:"speech_model,omitempty"`
	TextModels    map[string]string `json:"text_models,omitempty"`
	Speech        []SpeechResult    `json:"speech,omitempty"`
	Answers       []AnswerResult    `json:"answers,omitempty"`
	Summaries     []SummaryResult   `json:"summaries,omitempty"`
	ReplyBudgetMS int64             `json:"reply_budget_ms,omitempty"` // what the product allows on a live call
}

func (r Rate) String() string {
	if r.N == 0 {
		return "-"
	}
	return fmt.Sprintf("%.1f%% (%.1f to %.1f)", r.Pct, r.Low, r.High)
}

var kindNames = map[Kind]string{
	Open:      "openly licensed recordings of people reading",
	Synthetic: "computer voices (easier than real callers)",
	Volunteer: "volunteers reading the test calls",
}

// Markdown is the report. Ranges in brackets are 95% intervals.
func (r Run) Markdown() string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("# Speech, answer and summary accuracy\n")
	p("Measured %s. Ranges in brackets are 95%% intervals: a small test gives a wide range.\n", r.At.UTC().Format("2 January 2006"))
	if len(r.Speech) > 0 {
		r.speech(p)
	}
	if len(r.Answers) > 0 {
		r.answers(p)
	}
	if len(r.Summaries) > 0 {
		r.summaries(p)
	}
	p("## What these numbers do not say\n")
	p("- No customer call was used. Real calls have noise, interruptions and emotion, so expect more errors.")
	p("- The test calls and questions were written for this test and need a check by native speakers of each dialect.")
	p("- A number written as a word in one text and as digits in the other counts as a wrong word.")
	p("- Answers and summaries are checked for the listed facts, invented numbers and language. Tone and style are not judged.")
	return b.String()
}

type cell struct {
	kind    Kind
	source  string
	dialect string
	quality Quality
}

func (r Run) speech(p func(string, ...any)) {
	type sum struct {
		clips, failed int
		seconds       float64
		groups        map[string]*Errors
	}
	cells := map[cell]*sum{}
	var order []cell
	for _, s := range r.Speech {
		k := cell{s.Clip.Kind, s.Clip.Source, s.Clip.Dialect, s.Quality}
		c := cells[k]
		if c == nil {
			c = &sum{groups: map[string]*Errors{}}
			cells[k] = c
			order = append(order, k)
		}
		c.clips++
		if s.Failed != "" {
			c.failed++
			continue
		}
		c.seconds += s.Seconds
		g := c.groups[s.Clip.Group]
		if g == nil {
			g = &Errors{}
			c.groups[s.Clip.Group] = g
		}
		g.WordErrors += s.Errors.WordErrors
		g.Words += s.Errors.Words
		g.CharErrors += s.Errors.CharErrors
		g.Chars += s.Errors.Chars
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if a.kind != b.kind {
			return a.kind < b.kind
		}
		if a.source != b.source {
			return a.source < b.source
		}
		if a.dialect != b.dialect {
			return a.dialect < b.dialect
		}
		return a.quality < b.quality
	})
	p("## Speech recognition\n")
	p("Model: %s, through the same code that transcribes call recordings. Lower is better: a word error rate of 10%% means one word in ten was wrong, missing or extra.\n", r.SpeechModel)
	source := ""
	for _, k := range order {
		if s := string(k.kind) + k.source; s != source {
			source = s
			p("\n**%s**: %s\n", k.source, kindNames[k.kind])
			p("| Speech | Heard as | Clips | Minutes | Words wrong | Letters wrong | No result |")
			p("|---|---|---|---|---|---|---|")
		}
		c := cells[k]
		var we, w, ce, ch []int
		for _, id := range sortedKeys(c.groups) {
			g := c.groups[id]
			we, w, ce, ch = append(we, g.WordErrors), append(w, g.Words), append(ce, g.CharErrors), append(ch, g.Chars)
		}
		p("| %s | %s | %d | %.1f | %s | %s | %d |", name(k.dialect), k.quality, c.clips, c.seconds/60, ErrorRate(we, w), ErrorRate(ce, ch), c.failed)
	}
	p("")
}

func (r Run) answers(p func(string, ...any)) {
	p("## Suggested answers\n")
	textModel := r.TextModels["copilot"]
	if textModel == "" {
		textModel = "none, the reply is the best passage of the help articles, as the product does without a model"
	}
	p("Model: %s. Each question is asked once; the reply uses the test help articles (synthetic company Northwind). An answer is right when it states every expected fact, rests on the right article, invents no number and is in the customer's language.\n", textModel)
	type sum struct{ n, right, found, invented int }
	by := map[string]*sum{}
	total, none := sum{}, sum{}
	late, model := 0, 0
	var ms []int64
	for _, a := range r.Answers {
		if a.Reply.Source == "model" {
			model++
			ms = append(ms, a.MS)
			if a.MS > r.ReplyBudgetMS {
				late++
			}
		}
		if a.Question.Article == "" {
			none.n++
			if len(a.InventedNums) > 0 {
				none.invented++
			}
			continue
		}
		d := by[a.Question.Dialect]
		if d == nil {
			d = &sum{}
			by[a.Question.Dialect] = d
		}
		for _, s := range []*sum{d, &total} {
			s.n++
			if a.Correct() {
				s.right++
			}
			if a.Found {
				s.found++
			}
			if len(a.InventedNums) > 0 {
				s.invented++
			}
		}
	}
	p("| Questions in | Right answers | Right article found | Invented a number |")
	p("|---|---|---|---|")
	for _, d := range sortedKeys(by) {
		s := by[d]
		p("| %s | %d of %d | %d of %d | %d |", name(d), s.right, s.n, s.found, s.n, s.invented)
	}
	p("| **All** | **%d of %d: %s** | %d of %d | %d |\n", total.right, total.n, Share(total.right, total.n), total.found, total.n, total.invented)
	if none.n > 0 {
		p("%d more questions have no answer in the help articles; the reply invented a number in %d of them.\n", none.n, none.invented)
	}
	if model == 0 {
		return
	}
	p("The model wrote %d of %d replies; half were ready within %.1f s and 95%% within %.1f s, measured from where this test ran. On a live call a reply that takes more than %.1f s is replaced by the help article itself: %d were later than that.\n",
		model, len(r.Answers), sec(percentile(ms, 0.5)), sec(percentile(ms, 0.95)), sec(r.ReplyBudgetMS), late)
}

func sec(ms int64) float64 { return float64(ms) / 1000 }

func (r Run) summaries(p func(string, ...any)) {
	p("## Call summaries\n")
	p("Model: %s. A summary is right when it states every expected fact, says nothing that did not happen and invents no number.\n", r.TextModels["call-summary"])
	p("| Written from | Calls | Right summaries | Facts stated | Invented a number | Reason right | Outcome right | No summary |")
	p("|---|---|---|---|---|---|---|---|")
	type sum struct{ n, right, facts, stated, invented, reason, disp, failed int }
	add := func(keep func(SummaryResult) bool) (s sum) {
		for _, x := range r.Summaries {
			if !keep(x) {
				continue
			}
			s.n++
			s.facts += x.Facts
			if x.Failed {
				s.failed++
				continue
			}
			s.stated += x.Facts - len(x.Missing)
			for _, c := range []struct {
				ok bool
				n  *int
			}{{x.Correct(), &s.right}, {len(x.InventedNums) > 0, &s.invented}, {x.ReasonOK, &s.reason}, {x.DispositionOK, &s.disp}} {
				if c.ok {
					*c.n++
				}
			}
		}
		return s
	}
	row := func(label string, s sum) {
		if s.n > 0 {
			p("| %s | %d | %s | %s | %d | %d of %d | %d of %d | %d |", label, s.n, Share(s.right, s.n), Share(s.stated, s.facts), s.invented, s.reason, s.n, s.disp, s.n, s.failed)
		}
	}
	for _, heard := range []bool{false, true} {
		from := "the exact words"
		if heard {
			from = "recognised telephone audio"
		}
		row(from+", Arabic calls", add(func(x SummaryResult) bool { return x.FromSpeech == heard && x.Dialect != "english" }))
		row(from+", English calls", add(func(x SummaryResult) bool { return x.FromSpeech == heard && x.Dialect == "english" }))
	}
	p("")
}

var dialectNames = map[string]string{
	"msa": "Standard Arabic", "najdi": "Saudi (Najdi)", "hijazi": "Saudi (Hijazi)", "emirati": "Emirati", "kuwaiti": "Kuwaiti",
	"egyptian": "Egyptian", "levantine": "Levantine", "moroccan": "Moroccan", "algerian": "Algerian",
	"arabic_english": "Arabic mixed with English", "english": "English", "msa_egyptian_speakers": "Standard Arabic, Egyptian speakers",
}

func name(d string) string {
	if n := dialectNames[d]; n != "" {
		return n
	}
	return d
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
