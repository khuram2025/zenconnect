// Package redact removes payment card data from transcript text before it is
// stored, published or sent to a model.
//
// Transcripts come from speech recognition, so a card number can arrive as
// "4111 1111 1111 1111", "four one one one ...", "double four", Arabic-Indic
// digits (٤١١١) or Arabic number words (أربعة واحد ...). The redactor turns
// every token into the digits it stands for, finds runs of digit tokens and
// masks:
//
//   - runs of 13-19 digits that pass the Luhn check (a card number);
//   - runs of 13-19 digits that fail Luhn when card words are near (speech
//     recognition often gets one digit wrong, and a near-card is still a card);
//   - 3-4 digit runs right after a security-code phrase (CVV/CVC);
//   - month/year runs right after an expiry phrase.
//
// This is the deterministic guard that holds whatever a model or speech
// provider does. The AI gateway adds its own redaction (IBAN, national IDs,
// e-mail, phone) before cloud models; this package is only about card data,
// which must never reach transcripts at all.
package redact

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Mask texts that replace removed data.
const (
	CardMask   = "[card number removed]"
	CVVMask    = "[security code removed]"
	ExpiryMask = "[expiry removed]"
	DigitsMask = "[digits]"
)

// Counts says what was removed.
type Counts struct {
	Card   int `json:"card,omitempty"`
	CVV    int `json:"cvv,omitempty"`
	Expiry int `json:"expiry,omitempty"`
	Digits int `json:"digits,omitempty"`
}

// Any reports whether anything was removed.
func (c Counts) Any() bool { return c.Card+c.CVV+c.Expiry+c.Digits > 0 }

// Add sums counts.
func (c *Counts) Add(o Counts) {
	c.Card += o.Card
	c.CVV += o.CVV
	c.Expiry += o.Expiry
	c.Digits += o.Digits
}

type token struct {
	start, end int    // byte offsets in the original text
	word       string // lower-cased, normalised word ("" for separators)
	digits     string // digits this token stands for ("" if none)
	sep        bool   // whitespace or punctuation that may sit inside a digit run
	multiplier int    // "double" = 2, "triple" = 3 (applies to the next digit token)
}

var enDigits = map[string]string{
	"zero": "0", "oh": "0", "o": "0", "nil": "0", "nought": "0",
	"one": "1", "two": "2", "three": "3", "four": "4", "for": "4", "five": "5",
	"six": "6", "seven": "7", "eight": "8", "nine": "9",
}

// Arabic digit words, normalised (see normArabic): alef forms to ا, ة to ه,
// ى to ي, diacritics and tatweel removed. Gulf/Levantine spoken forms included.
var arDigits = map[string]string{
	"صفر":  "0",
	"واحد": "1", "واحده": "1",
	"اثنين": "2", "اثنان": "2", "اتنين": "2", "ثنين": "2",
	"ثلاثه": "3", "ثلاث": "3", "تلاته": "3", "ثلاثة": "3",
	"اربعه": "4", "اربع": "4",
	"خمسه": "5", "خمس": "5",
	"سته": "6", "ست": "6",
	"سبعه": "7", "سبع": "7",
	"ثمانيه": "8", "ثمان": "8", "ثماني": "8", "تمانيه": "8",
	"تسعه": "9", "تسع": "9",
}

var multipliers = map[string]int{"double": 2, "triple": 3}

func normArabic(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r == 'أ' || r == 'إ' || r == 'آ' || r == 'ٱ':
			b.WriteRune('ا')
		case r == 'ة':
			b.WriteRune('ه')
		case r == 'ى':
			b.WriteRune('ي')
		case r == 'ـ' || (r >= 0x064B && r <= 0x065F) || r == 0x0670 || r == 0x200B || r == 0x200C || r == 0x200D:
			// tatweel, harakat, superscript alef, zero-width characters
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// asciiDigit maps ASCII, Arabic-Indic and Extended Arabic-Indic (Persian/Urdu)
// digits to '0'-'9'.
func asciiDigit(r rune) (byte, bool) {
	switch {
	case r >= '0' && r <= '9':
		return byte(r), true
	case r >= 0x0660 && r <= 0x0669:
		return byte('0' + r - 0x0660), true
	case r >= 0x06F0 && r <= 0x06F9:
		return byte('0' + r - 0x06F0), true
	}
	return 0, false
}

func isZeroWidth(r rune) bool { return r == 0x200B || r == 0x200C || r == 0x200D || r == 0xFEFF }

func tokenize(s string) []token {
	var out []token
	i := 0
	for i < len(s) {
		r, n := utf8.DecodeRuneInString(s[i:])
		start := i
		switch {
		case isDigitRune(r):
			var d strings.Builder
			for i < len(s) {
				r, n = utf8.DecodeRuneInString(s[i:])
				if c, ok := asciiDigit(r); ok {
					d.WriteByte(c)
				} else if !isZeroWidth(r) {
					break
				}
				i += n
			}
			out = append(out, token{start: start, end: i, digits: d.String()})
		case unicode.IsLetter(r) || unicode.Is(unicode.Mn, r):
			for i < len(s) {
				r, n = utf8.DecodeRuneInString(s[i:])
				if !(unicode.IsLetter(r) || unicode.Is(unicode.Mn, r) || r == 'ـ' || isZeroWidth(r)) {
					break
				}
				i += n
			}
			w := normArabic(strings.ToLower(s[start:i]))
			t := token{start: start, end: i, word: w}
			if d, ok := enDigits[w]; ok {
				t.digits = d
			} else if d, ok := arDigits[w]; ok {
				t.digits = d
			} else if d, ok := arDigits[strings.TrimPrefix(w, "و")]; ok && len(w) > len("و") {
				// Arabic "and" prefix: "وخمسه" = "and five" (digit lists are often read this way)
				t.digits = d
			} else if m, ok := multipliers[w]; ok {
				t.multiplier = m
			}
			out = append(out, t)
		default:
			i += n
			t := token{start: start, end: i}
			t.sep = unicode.IsSpace(r) || strings.ContainsRune("-–—.,/·_", r) || isZeroWidth(r)
			out = append(out, t)
		}
	}
	return out
}

func isDigitRune(r rune) bool { _, ok := asciiDigit(r); return ok }

// run is a maximal sequence of digit tokens (with separators, "and" and
// multipliers allowed between them).
type run struct {
	first, last int // token indexes
	digits      string
}

func findRuns(toks []token) []run {
	var runs []run
	i := 0
	for i < len(toks) {
		if toks[i].digits == "" && toks[i].multiplier == 0 {
			i++
			continue
		}
		var d strings.Builder
		first, last := -1, -1
		mult := 1
		j := i
		for j < len(toks) {
			t := toks[j]
			switch {
			case t.digits != "":
				if first < 0 {
					first = j
				}
				if mult > 1 && len(t.digits) == 1 {
					d.WriteString(strings.Repeat(t.digits, mult))
				} else {
					d.WriteString(t.digits)
				}
				mult = 1
				last = j
			case t.multiplier > 0:
				mult = t.multiplier
			case t.sep, t.word == "and", t.word == "و":
				// stays inside the run
			default:
				goto done
			}
			j++
		}
	done:
		if first >= 0 {
			runs = append(runs, run{first: first, last: last, digits: d.String()})
			i = last + 1
		} else {
			i = j + 1
		}
	}
	return runs
}

// Luhn reports whether digits pass the Luhn checksum.
func Luhn(digits string) bool {
	if len(digits) < 2 {
		return false
	}
	sum, alt := 0, false
	for i := len(digits) - 1; i >= 0; i-- {
		c := digits[i]
		if c < '0' || c > '9' {
			return false
		}
		n := int(c - '0')
		if alt {
			n *= 2
			if n > 9 {
				n -= 9
			}
		}
		sum += n
		alt = !alt
	}
	return sum%10 == 0
}

var cardWords = []string{"card", "visa", "mastercard", "master", "amex", "american express", "debit", "credit",
	"mada", "بطاقه", "البطاقه", "فيزا", "ماستر", "مدى", "الائتمان", "ائتمان"}
var cvvWords = []string{"cvv", "cvc", "cvv2", "security code", "security number", "three digits", "3 digits",
	"digits on the back", "back of the card", "رمز الامان", "الرمز السري", "الثلاث ارقام", "ثلاث ارقام", "الارقام الثلاثه"}
var expiryWords = []string{"expiry", "expires", "expiration", "expire", "exp date", "valid thru", "valid through",
	"valid until", "انتهاء", "الانتهاء", "تاريخ الانتهاء", "صلاحيه"}

func containsAny(hay string, needles []string) bool {
	for _, n := range needles {
		if strings.Contains(hay, n) {
			return true
		}
	}
	return false
}

// Options tune a redaction pass.
type Options struct {
	// CardContext says card words were heard recently (e.g. in the previous
	// segment), so near-card digit runs are masked even without card words here.
	CardContext bool
	// MaskDigitRunsFrom masks every digit run of at least this many digits
	// (0 = off). Used for live partial transcripts, which are shown before the
	// final text can be checked across segment boundaries.
	MaskDigitRunsFrom int
}

// Text redacts s and reports what it removed.
func Text(s string, o Options) (string, Counts) {
	var c Counts
	if s == "" {
		return s, c
	}
	toks := tokenize(s)
	runs := findRuns(toks)
	if len(runs) == 0 {
		return s, c
	}
	norm := normArabic(strings.ToLower(s))
	cardCtx := o.CardContext || containsAny(norm, cardWords)
	type span struct {
		start, end int
		mask       string
	}
	var spans []span
	prevEnd := 0
	for _, r := range runs {
		n := len(r.digits)
		start, end := toks[r.first].start, toks[r.last].end
		// Text right before this run (for CVV / expiry phrases), lower-cased and normalised.
		lo := start - 60
		if lo < prevEnd {
			lo = prevEnd
		}
		for lo > 0 && !utf8.RuneStart(s[lo]) {
			lo--
		}
		before := normArabic(strings.ToLower(s[lo:start]))
		prevEnd = end
		cvvAt, expAt := lastIndexAny(before, cvvWords), lastIndexAny(before, expiryWords)
		plus := start > 0 && strings.HasSuffix(strings.TrimRight(s[:start], " "), "+")
		switch {
		case n >= 13 && n <= 19 && Luhn(r.digits):
			spans = append(spans, span{start, end, CardMask})
			c.Card++
		case n >= 12 && n <= 19 && cardCtx && !plus:
			spans = append(spans, span{start, end, CardMask})
			c.Card++
		case n > 19 && cardCtx:
			spans = append(spans, span{start, end, CardMask})
			c.Card++
		case (n == 3 || n == 4) && cvvAt >= 0 && cvvAt > expAt:
			spans = append(spans, span{start, end, CVVMask})
			c.CVV++
		case n >= 3 && n <= 6 && expAt >= 0:
			spans = append(spans, span{start, end, ExpiryMask})
			c.Expiry++
		case o.MaskDigitRunsFrom > 0 && n >= o.MaskDigitRunsFrom:
			spans = append(spans, span{start, end, DigitsMask})
			c.Digits++
		}
	}
	if len(spans) == 0 {
		return s, c
	}
	var b strings.Builder
	prev := 0
	for _, sp := range spans {
		b.WriteString(s[prev:sp.start])
		b.WriteString(sp.mask)
		prev = sp.end
	}
	b.WriteString(s[prev:])
	return b.String(), c
}

func lastIndexAny(hay string, needles []string) int {
	best := -1
	for _, n := range needles {
		if i := strings.LastIndex(hay, n); i > best {
			best = i
		}
	}
	return best
}

// HasCardWords reports whether s mentions a payment card, so the next
// segment can be redacted with CardContext.
func HasCardWords(s string) bool {
	return containsAny(normArabic(strings.ToLower(s)), cardWords)
}

// TrailingDigits returns how many digits the trailing digit run of s holds
// (0 if s does not end in one). A segment that ends in digits may be the first
// half of a card number split across two recognition results.
func TrailingDigits(s string) int {
	toks := tokenize(s)
	// Skip trailing separators and non-letter punctuation.
	end := len(toks) - 1
	for end >= 0 && toks[end].digits == "" && toks[end].multiplier == 0 && toks[end].word == "" {
		end--
	}
	if end < 0 || toks[end].digits == "" {
		return 0
	}
	runs := findRuns(toks[:end+1])
	if len(runs) == 0 {
		return 0
	}
	return len(runs[len(runs)-1].digits)
}

// LeadingDigits returns how many digits the leading digit run of s holds.
func LeadingDigits(s string) int {
	toks := tokenize(s)
	runs := findRuns(toks)
	if len(runs) == 0 {
		return 0
	}
	r := runs[0]
	for i := 0; i < r.first; i++ {
		if toks[i].word != "" && toks[i].word != "and" && toks[i].word != "و" {
			return 0
		}
	}
	return len(r.digits)
}
