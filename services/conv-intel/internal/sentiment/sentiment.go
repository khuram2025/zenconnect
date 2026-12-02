// Package sentiment scores the customer's side of a conversation from text.
//
// Only customer text is scored. ZenConnect never infers agents' emotions,
// and never reads emotion from voice: the EU AI Act (Article 5(1)(f))
// prohibits emotion recognition of workers, and text sentiment of the
// customer is the line the plan draws. Score refuses any other speaker.
//
// The scorer is a small English and Arabic (MSA and Gulf) lexicon with
// negation and intensifiers: deterministic, free and offline. It is a
// baseline for alerts, not a measured model; a model-based scorer through the
// AI gateway can replace it per tenant later.
package sentiment

import (
	"errors"
	"math"
	"strings"
	"unicode"
)

// ErrNotCustomer is returned for any speaker other than the customer.
var ErrNotCustomer = errors.New("sentiment is only computed for the customer")

var lexicon = map[string]float64{
	// English negative
	"angry": -0.8, "furious": -1, "annoyed": -0.6, "frustrated": -0.7, "frustrating": -0.7, "upset": -0.6,
	"terrible": -0.9, "awful": -0.9, "horrible": -0.9, "worst": -1, "bad": -0.5, "poor": -0.5, "useless": -0.8,
	"ridiculous": -0.8, "unacceptable": -0.9, "disappointed": -0.7, "disappointing": -0.7, "tired": -0.4,
	"sick": -0.5, "fed": -0.3, "hate": -0.9, "never": -0.2, "problem": -0.3, "issue": -0.2, "broken": -0.5,
	"wrong": -0.4, "again": -0.2, "cancel": -0.6, "complaint": -0.6, "complain": -0.6, "lawyer": -0.8,
	"scam": -1, "waste": -0.7, "waiting": -0.3, "slow": -0.4, "rude": -0.8, "nobody": -0.4, "ignored": -0.7,
	"overcharged": -0.8, "refund": -0.3, "fault": -0.4, "late": -0.4, "mess": -0.6, "disgusting": -1,
	// English positive
	"thanks": 0.5, "thank": 0.5, "great": 0.7, "excellent": 0.9, "perfect": 0.8, "good": 0.5, "happy": 0.7,
	"appreciate": 0.7, "helpful": 0.7, "wonderful": 0.9, "amazing": 0.9, "love": 0.7, "pleased": 0.6,
	"resolved": 0.5, "fixed": 0.5, "brilliant": 0.8, "awesome": 0.8, "fine": 0.2, "glad": 0.6, "satisfied": 0.6,
	"lovely": 0.7, "fantastic": 0.9, "sorted": 0.5,
	// Arabic negative (normalised: alef forms -> ا, ة -> ه, ى -> ي)
	"زعلان": -0.7, "غاضب": -0.8, "معصب": -0.8, "متضايق": -0.6, "سيء": -0.6, "سيئه": -0.6, "زفت": -0.9,
	"مشكله": -0.3, "مشاكل": -0.4, "خربان": -0.5, "خراب": -0.6, "تعبت": -0.5, "طفشت": -0.7, "مل": -0.4,
	"شكوي": -0.6, "اشتكي": -0.6, "الغاء": -0.6, "الغي": -0.6, "محامي": -0.8, "نصب": -1, "حراميه": -1,
	"متاخر": -0.4, "تاخير": -0.4, "غلط": -0.4, "مو": -0.1, "اسوا": -1, "مزعج": -0.6, "قرفت": -0.9,
	"كذب": -0.8, "حرام": -0.5,
	// Arabic positive
	"شكرا": 0.5, "مشكور": 0.6, "يعطيك": 0.5, "العافيه": 0.4, "ممتاز": 0.8, "ممتازه": 0.8, "زين": 0.5,
	"حلو": 0.5, "جميل": 0.6, "رائع": 0.9, "مبسوط": 0.7, "سعيد": 0.7, "تمام": 0.4, "الحمدلله": 0.3,
	"احسنت": 0.7, "انحلت": 0.5, "مشكورين": 0.6,
}

var negators = map[string]bool{
	"not": true, "no": true, "never": true, "don't": true, "dont": true, "isn't": true, "isnt": true,
	"wasn't": true, "wasnt": true, "doesn't": true, "doesnt": true, "didn't": true, "didnt": true,
	"can't": true, "cant": true, "won't": true, "wont": true, "nothing": true,
	"ما": true, "مش": true, "مو": true, "لا": true, "ليس": true, "مب": true, "مافي": true,
}

var intensifiers = map[string]float64{
	"very": 1.5, "really": 1.4, "so": 1.3, "extremely": 1.8, "absolutely": 1.6, "totally": 1.5, "completely": 1.5,
	"جدا": 1.5, "مره": 1.4, "كثير": 1.3, "وايد": 1.4, "بالمره": 1.6,
}

func norm(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r == 'أ' || r == 'إ' || r == 'آ':
			b.WriteRune('ا')
		case r == 'ة':
			b.WriteRune('ه')
		case r == 'ى':
			b.WriteRune('ي')
		case r == 'ـ' || (r >= 0x064B && r <= 0x065F):
		case r == '’':
			b.WriteRune('\'')
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func words(s string) []string {
	return strings.FieldsFunc(norm(s), func(r rune) bool {
		return !(unicode.IsLetter(r) || unicode.Is(unicode.Mn, r) || r == '\'')
	})
}

// Text scores one piece of customer text in [-1, 1]; ok is false when it
// carries no sentiment words.
func Text(s string) (score float64, ok bool) {
	ws := words(s)
	var sum float64
	hits := 0
	for i, w := range ws {
		v, found := lexicon[w]
		if !found && strings.HasPrefix(w, "ال") {
			v, found = lexicon[strings.TrimPrefix(w, "ال")]
		}
		if !found && strings.HasPrefix(w, "و") && len(w) > 2 {
			v, found = lexicon[strings.TrimPrefix(w, "و")]
		}
		if !found {
			continue
		}
		mult := 1.0
		for j := i - 1; j >= 0 && j >= i-3; j-- {
			if negators[ws[j]] && ws[j] != w {
				mult *= -0.7
				break
			}
			if f, ok := intensifiers[ws[j]]; ok {
				mult *= f
			}
		}
		sum += v * mult
		hits++
	}
	if hits == 0 {
		return 0, false
	}
	// Squash so that several strong words saturate near +/-1.
	return math.Tanh(sum / math.Sqrt(float64(hits)) * 1.2), true
}

// Score scores text for a speaker, refusing anyone but the customer.
func Score(speaker, text string) (float64, bool, error) {
	if speaker != "customer" {
		return 0, false, ErrNotCustomer
	}
	s, ok := Text(text)
	return s, ok, nil
}

// Label turns a score into negative / neutral / positive.
func Label(score float64) string {
	switch {
	case score <= -0.25:
		return "negative"
	case score >= 0.25:
		return "positive"
	}
	return "neutral"
}

// Tracker follows the customer's sentiment over a call.
type Tracker struct {
	Value   float64 // exponential moving average
	Count   int
	Min     float64
	history []float64
}

// Add folds in a scored segment and returns the new value and trend.
func (t *Tracker) Add(score float64) (value float64, trend string) {
	if t.Count == 0 {
		t.Value, t.Min = score, score
	} else {
		t.Value = 0.6*t.Value + 0.4*score
	}
	t.Count++
	if t.Value < t.Min {
		t.Min = t.Value
	}
	t.history = append(t.history, t.Value)
	if len(t.history) > 4 {
		t.history = t.history[len(t.history)-4:]
	}
	return t.Value, t.Trend()
}

// Trend compares the latest value with a few segments ago.
func (t *Tracker) Trend() string {
	if len(t.history) < 2 {
		return "steady"
	}
	d := t.history[len(t.history)-1] - t.history[0]
	switch {
	case d >= 0.15:
		return "rising"
	case d <= -0.15:
		return "falling"
	}
	return "steady"
}
