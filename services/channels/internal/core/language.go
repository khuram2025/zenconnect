package core

import (
	"math"
	"regexp"
	"strings"
	"unicode"
)

// Language detection and switching (build plan P5-07): a port of services/voice-agent/voice_agent/language.py
// so a customer is answered in the same language whether they call or write. Both are checked against
// tests/data/language/calls.jsonl, and language_test.go checks that the word lists match the Python ones.
//
// The words decide when they are clear (Arabic letters; Arabizi such as "abi a3ref"; a sentence with common
// English words); a hint (a browser's language, a recognizer's label) counts next to them. Words both groups
// use ("ok", "thank you", "inshallah", "salam") never switch alone.

// Detection is what the words of one message say.
type Detection struct {
	Lang     string // "ar", "en" or ""
	Strength float64
	Words    int
	Kind     string // script, arabizi, words, mixed, shared, none
}

func wordSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(s) {
		m[w] = true
	}
	return m
}

var (
	langShared = wordSet(`
ok okay okey k yes yeah yep yup no nope hi hello hey bye goodbye thanks thank you thx sorry please alright right
fine sure mm mmm hmm uh um ah oh huh wow cool great good
yalla yallah inshallah insha'allah inshalla mashallah habibi habibti khalas khalaas wallah wallahi
salam salaam assalam assalamu alaikum alaykum aleikum shukran
اوكي اوك أوكي اوكيه باي هلو هاي سوري ثانكس ثانك يو نعم لا ايوه أيوه ايوا اي طيب تمام شكرا شكراً مرحبا أهلا اهلا
هلا يلا خلاص والله اوه امم`)
	langArabizi = wordSet(`
shokran alhamdulillah hamdullah
abi abgha abga abghy aby ana enta inta inti ente anta shlonak shlonik shlon kifak kifik keefak kif keef ezayak
izzayak zain zein zen tamam la2 aiwa aywa eywa na3am naam ahlan marhaba mar7aba ma3 mafi ba3d bukra bokra
ya3ni yaani yani 3ndi 3andi 3indi mumkin momkin mmkn lazim lazem wayed wajed kthir kteer ktir shwaya shway
leish laish lesh wesh waish shu shou eish esh 3shan 3ashan alshan ams lyom elyom el youm alyoum hal7in
7abibi 7abibti a3ref a3rf ba3rf bas fein wain wen weyn feen keda kida hada hatha hadha hathi hadhi
masa sabah sba7 el il fatoora fatura ghalya ghali ghalia marra mara hal wala 3la 3ala 7ag 7agi haqi hagi mal6i mali ga3ed akalim akallim akalem mowadhaf mowazaf muwazzaf maw3ed mow3ed a7jez ab7ath`)
	langEnglish = wordSet(`
the a an is are was were be been am i you he she it we they my your his her our their me him us them this that
these those to of in on at for with from by about as into over after before and or but not do does did have has
had will would can could should may might must what when where why how which who there here want need like
know get got make go going please help account order payment bill card number phone call problem issue`)
	langTextSpeak = wordSet(`2day 2morrow 2nite 2night b4 4u gr8 l8r m8`)

	latinWordRe    = regexp.MustCompile(`^[a-z0-9']+$`)
	arabiziDigitRe = regexp.MustCompile(`^[a-z]*[235679][a-z]+$|^[a-z]+[235679]$`)
)

func isArabicRune(r rune) bool {
	return (r >= 0x0600 && r <= 0x06ff) || (r >= 0x0750 && r <= 0x077f) || (r >= 0x08a0 && r <= 0x08ff) ||
		(r >= 0xfb50 && r <= 0xfdff) || (r >= 0xfe70 && r <= 0xfeff)
}

func hasArabic(w string) bool { return strings.IndexFunc(w, isArabicRune) >= 0 }

// langWords splits like Python's [\w']+ and drops words that are only digits.
func langWords(text string) []string {
	var out []string
	var b strings.Builder
	flush := func() {
		if b.Len() == 0 {
			return
		}
		w := b.String()
		b.Reset()
		if strings.IndexFunc(w, func(r rune) bool { return !unicode.IsDigit(r) }) < 0 {
			return
		}
		out = append(out, strings.ToLower(w))
	}
	for _, r := range text {
		if unicode.IsLetter(r) || unicode.IsNumber(r) || r == '_' || r == '\'' {
			b.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return out
}

func round2(x float64) float64 { return math.Round(x*100) / 100 }

// Detect says which language one message is written in, from its words alone.
func Detect(text string) Detection {
	words := langWords(text)
	n := len(words)
	if n == 0 {
		return Detection{Kind: "none"}
	}
	allShared, anyArabic := true, false
	var arWords, latWords, arReal, latReal []string
	for _, w := range words {
		if !langShared[w] {
			allShared = false
		}
		if hasArabic(w) {
			anyArabic = true
			arWords = append(arWords, w)
			if !langShared[w] {
				arReal = append(arReal, w)
			}
		} else {
			latWords = append(latWords, w)
			if !langShared[w] {
				latReal = append(latReal, w)
			}
		}
	}
	if allShared {
		if anyArabic {
			return Detection{"ar", 0.5, n, "script"}
		}
		return Detection{"", 0, n, "shared"}
	}
	nAr, nLat := len(arWords), len(latWords)
	if nAr > 0 && nLat == 0 {
		s := 0.7
		if len(arReal) >= 2 {
			s = 1.0
		}
		return Detection{"ar", s, n, "script"}
	}
	if nLat > 0 && nAr == 0 {
		arabizi, english := 0, 0
		for _, w := range latWords {
			if latinWordRe.MatchString(w) && !langTextSpeak[w] && (langArabizi[w] || arabiziDigitRe.MatchString(w)) {
				arabizi++
			}
		}
		for _, w := range latReal {
			if langEnglish[w] {
				english++
			}
		}
		if arabizi >= 2 && arabizi > english && arabizi*10 >= nLat*4 {
			s := 0.6
			if arabizi >= 3 {
				s = 0.9
			}
			return Detection{"ar", s, n, "arabizi"}
		}
		if arabizi == 1 && english == 0 && len(latReal) <= 2 {
			return Detection{"ar", 0.4, n, "arabizi"}
		}
		s := 0.6
		if english > 0 || len(latReal) < 3 {
			s = 0.7
			if len(latReal) >= 2 {
				s = 1.0
			}
		}
		return Detection{"en", s, n, "words"}
	}
	a, b := len(arReal), len(latReal)
	if a == b {
		l := "en"
		if nAr >= nLat {
			l = "ar"
		}
		return Detection{l, 0.4, n, "mixed"}
	}
	l, hi := "en", b
	if a > b {
		l, hi = "ar", a
	}
	share := float64(hi) / float64(a+b)
	s := 0.4 + 0.6*(share-0.5)*2
	if hi >= 3 {
		s += 0.2
	}
	return Detection{l, round2(math.Min(s, 1.0)), n, "mixed"}
}

const (
	langLabelWeight = 0.6
	langSharedLabel = 0.2
	langStrong      = 0.9
	langOpening     = 0.5
	langWeak        = 0.25
)

// fuseLanguage: one message's language and the evidence for it, from the words and a hint (may be "").
func fuseLanguage(d Detection, hint string, languages []string) (string, float64) {
	type kv struct {
		k string
		v float64
	}
	var score []kv
	add := func(k string, v float64) {
		for i := range score {
			if score[i].k == k {
				score[i].v += v
				return
			}
		}
		score = append(score, kv{k, v})
	}
	in := func(l string) bool {
		for _, x := range languages {
			if x == l {
				return true
			}
		}
		return false
	}
	if d.Lang != "" {
		add(d.Lang, d.Strength)
	}
	base := strings.ToLower(strings.SplitN(hint, "-", 2)[0])
	if base != "" && in(base) {
		slip := d.Lang != "" && base != d.Lang && (d.Kind == "script" || (d.Kind == "mixed" && d.Lang == "ar") ||
			(d.Strength >= 0.8 && d.Words >= 4))
		if !slip {
			w := langLabelWeight
			if d.Kind == "shared" {
				w = langSharedLabel
			}
			add(base, w)
		}
	}
	var kept []kv
	for _, s := range score {
		if in(s.k) {
			kept = append(kept, s)
		}
	}
	if len(kept) == 0 {
		return "", 0
	}
	best := 0
	for i := range kept {
		if kept[i].v > kept[best].v {
			best = i
		}
	}
	other := 0.0
	for i := range kept {
		if i != best {
			other += kept[i].v
		}
	}
	return kept[best].k, round2(kept[best].v - other)
}

// LanguageTracker follows a customer's language across a conversation (see language.py).
type LanguageTracker struct {
	Languages []string
	Lang      string
	settled   bool
	pending   string
}

// NewLanguageTracker starts in initial; known means the language came from somewhere reliable (a choice the
// customer made), so the first message needs clear evidence like any other.
func NewLanguageTracker(languages []string, initial string, known bool) *LanguageTracker {
	ls := make([]string, 0, len(languages))
	for _, l := range languages {
		ls = append(ls, strings.ToLower(strings.SplitN(l, "-", 2)[0]))
	}
	if len(ls) == 0 {
		ls = []string{initial}
	}
	return &LanguageTracker{Languages: ls, Lang: initial, settled: known}
}

// Observe takes one message from the customer and returns the new language when the conversation switches.
func (t *LanguageTracker) Observe(text, hint string) string {
	d := Detect(text)
	l, ev := fuseLanguage(d, hint, t.Languages)
	opening := !t.settled
	if l != "" && ev >= langOpening {
		t.settled = true
	}
	if l == "" || l == t.Lang {
		t.pending = ""
		return ""
	}
	clear := ev >= langStrong && d.Kind != "shared" && d.Words >= 2
	if clear || (opening && ev >= langOpening) || (t.pending == l && ev >= langWeak) {
		t.pending, t.Lang = "", l
		return l
	}
	t.pending = ""
	if ev >= langWeak {
		t.pending = l
	}
	return ""
}
