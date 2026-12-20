package speech

import (
	"context"
	"math"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A window keeps the recording frame numbers even when long silences are
// omitted from the upload. Seek positions always refer to the original WAV.
type routerWindow struct {
	audio  []int16
	index  []int
	levels []float64
	voiced []bool
	rate   int
}

func compactWindow(pcm []int16, rate int) routerWindow {
	w := routerWindow{rate: rate}
	frame := rate / 50
	if frame <= 0 {
		return w
	}
	n := (len(pcm) + frame - 1) / frame
	levels := make([]float64, n)
	w.levels = levels
	var peaks []float64
	for i := range levels {
		levels[i] = rms(pcm[i*frame : min((i+1)*frame, len(pcm))])
		if levels[i] > 300 {
			peaks = append(peaks, levels[i])
		}
	}
	if len(peaks) < 5 {
		return w
	}
	// Scale independently on each leg. Use the upper speech level rather
	// than the maximum so a single click cannot raise the threshold.
	slices.Sort(peaks)
	floor := max(300.0, min(1400.0, peaks[len(peaks)*95/100]*0.28))
	w.voiced = make([]bool, n)
	for i, l := range levels {
		w.voiced[i] = l > floor
	}
	step := 1
	if rate > 16000 && rate%16000 == 0 {
		step = rate / 16000
		w.rate = 16000
	}
	for i := range levels {
		hits := 0
		for _, v := range w.voiced[max(0, i-14):min(n, i+15)] {
			if v {
				hits++
			}
		}
		if hits < 4 {
			continue
		}
		w.index = append(w.index, i)
		f := pcm[i*frame : min((i+1)*frame, len(pcm))]
		if step == 1 {
			w.audio = append(w.audio, f...)
			continue
		}
		for j := 0; j+step <= len(f); j += step {
			sum := 0
			for _, s := range f[j : j+step] {
				sum += int(s)
			}
			w.audio = append(w.audio, int16(sum/step))
		}
	}
	return w
}

func (w routerWindow) position(t float64) int64 {
	ms := max(0, int(math.Round(t*1000)))
	if ms/20 >= len(w.index) {
		return int64(w.index[len(w.index)-1]+1) * 20
	}
	return int64(w.index[ms/20]*20 + ms%20)
}

func (r *openRouter) lines(ctx context.Context, ev SegEvent, rate int, hints []string) ([]Result, error) {
	w := compactWindow(ev.Audio, rate)
	if len(w.index) == 0 {
		return nil, nil
	}
	lang, prompt := "", ""
	allowed := map[string]bool{}
	for _, h := range hints {
		code, _, _ := strings.Cut(NormalizeLang(h), "-")
		if len(code) == 2 {
			allowed[code] = true
		}
	}
	if len(allowed) == 1 {
		for code := range allowed {
			lang = code
		}
	}
	bilingual := len(allowed) == 2 && allowed["en"] && allowed["ar"]
	if bilingual {
		prompt = "Phone call. مكالمة هاتفية."
	}
	out, err := r.recognize(ctx, w.audio, w.rate, lang, prompt)
	if err != nil {
		return nil, err
	}
	// Some providers identify short English or Arabic speech as another
	// language. Retry once, using the observed script or the primary hint.
	detected, _, _ := strings.Cut(NormalizeLang(out.Language), "-")
	if bilingual && strings.TrimSpace(*out.Text) != "" && detected != "" && !allowed[detected] {
		retry := "en"
		if strings.ContainsFunc(*out.Text, func(r rune) bool { return unicode.Is(unicode.Arabic, r) }) || (strings.HasPrefix(hints[0], "ar") && !strings.ContainsFunc(*out.Text, func(r rune) bool { return unicode.Is(unicode.Latin, r) })) {
			retry = "ar"
		}
		out, err = r.recognize(ctx, w.audio, w.rate, retry, "")
		if err != nil {
			return nil, err
		}
	}
	return w.results(out, ev, hints, bilingual), nil
}

func (w routerWindow) results(out *routerReply, ev SegEvent, hints []string, bilingual bool) []Result {
	words := out.Words
	if len(words) == 0 {
		for _, s := range out.Segments {
			words = append(words, routerWord{s.Text, s.Start, s.End})
		}
	}
	if len(words) == 0 {
		words = []routerWord{{*out.Text, 0, float64(len(w.index)) / 50}}
	}
	var results []Result
	var tokens []string
	var start, end int64
	flush := func() {
		if len(tokens) == 0 {
			return
		}
		text := strings.TrimSpace(strings.Join(tokens, " "))
		tokens = nil
		lower := strings.ToLower(strings.Trim(text, " ,.?!…"))
		if lower == "" || strings.HasPrefix(text, "*") || strings.HasPrefix(text, "[") || strings.HasPrefix(text, "(") {
			return
		}
		if bilingual && strings.ContainsFunc(text, func(r rune) bool {
			return unicode.IsLetter(r) && !unicode.Is(unicode.Arabic, r) && !unicode.Is(unicode.Latin, r)
		}) {
			return
		}
		if len(out.Words) > 0 {
			start, end = w.boundSpan(start, end, len(strings.Fields(text)))
		}
		a, b := max(0, int(start/20)-8), min(len(w.voiced), int(end/20)+9)
		for a < b && !w.voiced[a] {
			a++
		}
		for b > a && !w.voiced[b-1] {
			b--
		}
		if b <= a {
			return
		}
		from := ev.StartMS + max(start, int64(max(0, a-5)*20))
		to := min(ev.EndMS, ev.StartMS+min(end, int64((b+5)*20)))
		if to <= from {
			return
		}
		line := Result{Text: text, Lang: NormalizeLang(guessLang(text, hints)), Final: true, StartMS: from, EndMS: to}
		if n := len(results); n > 0 && overlappingAlternative(results[n-1], line) {
			if to-from > results[n-1].EndMS-results[n-1].StartMS {
				results[n-1] = line
			}
			return
		}
		results = append(results, line)
	}
	for _, word := range words {
		token := strings.TrimSpace(word.Word)
		if token == "" || word.Start < 0 || word.End < word.Start || word.Start >= float64(len(w.index))/50 {
			continue
		}
		a, b := w.position(word.Start), w.position(word.End)
		if strings.HasPrefix(token, "[") && strings.HasSuffix(token, "]") {
			flush()
			continue
		}
		if len(tokens) > 0 && (a-end >= 650 || a-start >= 12000) {
			flush()
		}
		if len(tokens) == 0 {
			start, end = a, a
		}
		end = max(end, b)
		if len(tokens) > 0 && strings.ContainsAny(token, ".,?!؟،") && utf8.RuneCountInString(token) == 1 {
			tokens[len(tokens)-1] += token
		} else {
			tokens = append(tokens, token)
		}
		if strings.ContainsAny(token, ".?!؟") {
			flush()
		}
	}
	flush()
	return results
}

// Some endpoints stretch a word across a removed pause. Anchor implausibly
// long spans to the strongest burst within the reported range on this leg.
func (w routerWindow) boundSpan(start, end int64, words int) (int64, int64) {
	if end-start <= max(1500, int64(words)*650) {
		return start, end
	}
	lo, hi := max(0, int(start/20)), min(len(w.voiced), int(end/20)+1)
	peak := -1
	for i := lo; i < hi; i++ {
		if w.voiced[i] && (peak < 0 || w.levels[i] > w.levels[peak]) {
			peak = i
		}
	}
	if peak < 0 {
		return start, end
	}
	a, b := peak, peak
	for i := peak - 1; i >= lo && a-i < 25; i-- {
		if w.voiced[i] {
			a = i
		}
	}
	for i := peak + 1; i < hi && i-b < 25; i++ {
		if w.voiced[i] {
			b = i
		}
	}
	return max(start, int64((a-5)*20)), min(end, int64((b+6)*20))
}

// Providers sometimes return overlapping alternate decodes of the same
// sentence. Do not collapse genuine repetitions at separate times.
func overlappingAlternative(a, b Result) bool {
	if a.EndMS <= b.StartMS || b.EndMS <= a.StartMS {
		return false
	}
	x, y := strings.Fields(strings.ToLower(a.Text)), strings.Fields(strings.ToLower(b.Text))
	if slices.Equal(x, y) {
		return true
	}
	if len(x) < 5 || len(x) != len(y) {
		return false
	}
	diff := 0
	for j := range x {
		if x[j] != y[j] {
			diff++
		}
	}
	return diff == 1
}
