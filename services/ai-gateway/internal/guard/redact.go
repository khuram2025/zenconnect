// Package guard holds the text guardrails that run outside the model:
// PII/PCI redaction, a prompt-injection filter and topic limits.
package guard

import (
	"math/big"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Redaction categories.
const (
	Card       = "card"
	IBAN       = "iban"
	NationalID = "national_id"
	Email      = "email"
	Phone      = "phone"
)

// AllCategories lists every category the redactor knows, in match order.
var AllCategories = []string{Card, IBAN, NationalID, Email, Phone}

// Result reports what Redact replaced.
type Result struct {
	Text   string         `json:"text"`
	Counts map[string]int `json:"counts,omitempty"`
}

var (
	// 13-19 digits, optionally grouped by up to two spaces, dots or dashes.
	cardRe = regexp.MustCompile(`\b\d(?:[ .\-]{0,2}\d){12,18}\b`)
	// Country code, check digits, then 11-30 alphanumerics, optionally
	// grouped by spaces, in either case.
	ibanRe = regexp.MustCompile(`(?i)\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b`)
	// Emirates ID (784-YYYY-NNNNNNN-N), Pakistani CNIC (NNNNN-NNNNNNN-N),
	// Saudi national/iqama ID (10 digits starting 1 or 2, Luhn-checked).
	emiratesRe = regexp.MustCompile(`\b784-?\d{4}-?\d{7}-?\d\b`)
	cnicRe     = regexp.MustCompile(`\b\d{5}-\d{7}-\d\b`)
	saudiRe    = regexp.MustCompile(`\b[12](?:[ \-]?\d){9}\b`)
	emailRe    = regexp.MustCompile(`(?i)\b[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}\b`)
	// International or local numbers with 8-15 digits.
	phoneRe = regexp.MustCompile(`(?:\+|\b)\d(?:[ \-().]{0,2}\d){7,14}\b`)
)

type span struct {
	start, end int // byte offsets in the normalised string
	cat        string
}

// Redact replaces sensitive values in text with [CATEGORY] markers.
// Arabic-Indic and Extended Arabic-Indic digits are recognised as digits,
// so "٤١١١ ١١١١ ١١١١ ١١١١" is caught like its ASCII form.
func Redact(text string, categories []string) Result {
	if text == "" || len(categories) == 0 {
		return Result{Text: text}
	}
	enabled := map[string]bool{}
	for _, c := range categories {
		enabled[c] = true
	}
	norm, toOrig := normaliseDigits(text)

	var spans []span
	taken := func(s, e int) bool {
		for _, sp := range spans {
			if s < sp.end && e > sp.start {
				return true
			}
		}
		return false
	}
	// addAll adds every match that passes valid. A match that fails is
	// tried again without its trailing groups, because a greedy match can run
	// on into the next word or number ("4111 1111 1111 1111. 12") and fail
	// its checksum although its start is a real number. Unbroken digit runs
	// are not shortened, so an order number does not lose its tail to a
	// lucky checksum.
	addAll := func(re *regexp.Regexp, cat string, valid func(string) bool) {
		for _, loc := range re.FindAllStringIndex(norm, -1) {
			if taken(loc[0], loc[1]) {
				continue
			}
			if valid == nil {
				spans = append(spans, span{loc[0], loc[1], cat})
				continue
			}
			for end := loc[1]; end > loc[0]; end-- {
				if end < loc[1] && !(isSep(norm[end]) && !isSep(norm[end-1])) {
					continue
				}
				if valid(norm[loc[0]:end]) {
					spans = append(spans, span{loc[0], end, cat})
					break
				}
			}
		}
	}
	for _, cat := range AllCategories {
		if !enabled[cat] {
			continue
		}
		switch cat {
		case Card:
			addAll(cardRe, Card, func(s string) bool { d := digitsOnly(s); return len(d) >= 13 && luhn(d) })
		case IBAN:
			addAll(ibanRe, IBAN, func(s string) bool { return ibanValid(strings.ToUpper(strings.ReplaceAll(s, " ", ""))) })
		case NationalID:
			addAll(emiratesRe, NationalID, nil)
			addAll(cnicRe, NationalID, nil)
			addAll(saudiRe, NationalID, func(s string) bool { d := digitsOnly(s); return len(d) == 10 && luhn(d) })
		case Email:
			addAll(emailRe, Email, nil)
		case Phone:
			addAll(phoneRe, Phone, func(s string) bool { n := len(digitsOnly(s)); return n >= 8 && n <= 15 })
		}
	}
	if len(spans) == 0 {
		return Result{Text: text}
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	var b strings.Builder
	counts := map[string]int{}
	prev := 0
	for _, sp := range spans {
		os, oe := toOrig[sp.start], toOrig[sp.end]
		b.WriteString(text[prev:os])
		b.WriteString("[" + strings.ToUpper(sp.cat) + "]")
		prev = oe
		counts[sp.cat]++
	}
	b.WriteString(text[prev:])
	return Result{Text: b.String(), Counts: counts}
}

// normaliseDigits maps Arabic-Indic, Extended Arabic-Indic and full-width
// digits to ASCII. toOrig maps every byte
// offset of the result (including len) to the matching offset in s.
func normaliseDigits(s string) (string, []int) {
	var b strings.Builder
	toOrig := make([]int, 0, len(s)+1)
	for i, r := range s {
		switch {
		case r >= '٠' && r <= '٩':
			r = '0' + (r - '٠')
		case r >= '۰' && r <= '۹':
			r = '0' + (r - '۰')
		case r >= '０' && r <= '９':
			r = '0' + (r - '０')
		}
		n := utf8.RuneLen(r)
		if n < 0 {
			n = 1
		}
		for k := 0; k < n; k++ {
			toOrig = append(toOrig, i)
		}
		b.WriteRune(r)
	}
	// Matches start and end on rune boundaries, so mapping every byte of a
	// rune to the rune's original start gives correct start and end offsets.
	toOrig = append(toOrig, len(s))
	return b.String(), toOrig
}

func isSep(c byte) bool { return c == ' ' || c == '.' || c == '-' || c == '(' || c == ')' }

func digitsOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func luhn(d string) bool {
	if len(d) < 2 {
		return false
	}
	sum, alt := 0, false
	for i := len(d) - 1; i >= 0; i-- {
		n := int(d[i] - '0')
		if n < 0 || n > 9 {
			return false
		}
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

func ibanValid(s string) bool {
	if len(s) < 15 || len(s) > 34 {
		return false
	}
	re := s[4:] + s[:4]
	var num strings.Builder
	for _, r := range re {
		switch {
		case r >= '0' && r <= '9':
			num.WriteRune(r)
		case r >= 'A' && r <= 'Z':
			num.WriteString(big.NewInt(int64(r - 'A' + 10)).String())
		default:
			return false
		}
	}
	n, ok := new(big.Int).SetString(num.String(), 10)
	return ok && new(big.Int).Mod(n, big.NewInt(97)).Int64() == 1
}
