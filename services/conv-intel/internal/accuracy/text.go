// Package accuracy measures how well speech recognition, suggested answers and call summaries work on Arabic
// dialects and English. It scores what the product's own code returns; cmd/accuracy runs it.
package accuracy

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Normalize makes two spellings of the same words equal, the way Arabic speech recognition is usually scored:
// compatibility forms, no diacritics or tatweel, alef forms as ا, ة as ه, ى as ي, Western digits, lower case,
// no punctuation. It does not turn number words into digits: "fifteen" and "15" stay different words.
func Normalize(s string) string {
	var b strings.Builder
	rs := []rune(norm.NFKD.String(s))
	digit := func(i int) bool { return i >= 0 && i < len(rs) && unicode.IsDigit(rs[i]) }
	for i, r := range rs {
		switch {
		case r == 'ـ' || unicode.Is(unicode.Mn, r) || r == '\'' || r == '’' || r == '\u200f' || r == '\u200e':
			// "don't" and "dont" are one word; marks and tatweel disappear.
		case (r == ',' || r == '٬' || r == '،') && digit(i-1) && digit(i+1): // 1,000
		case r == 'ٱ' || r == 'أ' || r == 'إ' || r == 'آ':
			b.WriteRune('ا')
		case r == 'ة':
			b.WriteRune('ه')
		case r == 'ى':
			b.WriteRune('ي')
		case r >= '٠' && r <= '٩':
			b.WriteRune('0' + r - '٠')
		case r >= '۰' && r <= '۹':
			b.WriteRune('0' + r - '۰')
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			b.WriteRune(unicode.ToLower(r))
		default:
			b.WriteRune(' ')
		}
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

// distance is the least number of changed, missing and extra items that turn a into b.
func distance[T comparable](a, b []T) int {
	row := make([]int, len(b)+1)
	for j := range row {
		row[j] = j
	}
	for i := range a {
		prev := row[0]
		row[0] = i + 1
		for j := range b {
			cost := prev
			if a[i] != b[j] {
				cost++
			}
			prev = row[j+1]
			row[j+1] = min(cost, row[j+1]+1, row[j]+1)
		}
	}
	return row[len(b)]
}

// Errors counts word and character errors of a hypothesis against the reference, both normalised first.
type Errors struct {
	WordErrors, Words int
	CharErrors, Chars int
}

// Compare scores one utterance.
func Compare(reference, hypothesis string) Errors {
	r, h := Normalize(reference), Normalize(hypothesis)
	rw, hw := strings.Fields(r), strings.Fields(h)
	rc, hc := []rune(strings.ReplaceAll(r, " ", "")), []rune(strings.ReplaceAll(h, " ", ""))
	return Errors{WordErrors: distance(rw, hw), Words: len(rw), CharErrors: distance(rc, hc), Chars: len(rc)}
}
