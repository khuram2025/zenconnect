// Package kbtext is the text side of the knowledge base (build plan P2-08, ADR 0028) shared by the
// store's search and the indexer: Arabic / English normalisation that matches kb_normalize() in
// migration 086, query terms, language detection, and the embedding provider interface with its
// deterministic mock.
package kbtext

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Normalize mirrors kb_normalize() in migration 086 so queries and embeddings see the text the way
// the index does: NFKC (Arabic presentation forms from PDFs become letters), lower case, one spelling
// for alef with hamza / alef maqsura / Persian ya and kaf, a word-final ha typed for ta marbuta, no
// diacritics or tatweel, Western digits, and وال / بال / فال / كال / وبال / لل before a word
// become ال.
func Normalize(s string) string {
	s = norm.NFKC.String(s)
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(s) {
		switch {
		case r == 'أ' || r == 'إ' || r == 'آ' || r == 'ٱ':
			r = 'ا'
		case r == 'ى' || r == 'ئ' || r == 'ی':
			r = 'ي'
		case r == 'ؤ':
			r = 'و'
		case r == 'ک':
			r = 'ك'
		case r >= '٠' && r <= '٩':
			r = '0' + (r - '٠')
		case r >= '۰' && r <= '۹':
			r = '0' + (r - '۰')
		case r >= 0x064B && r <= 0x065F, r == 0x0670, r == 0x0640:
			continue
		}
		b.WriteRune(r)
	}
	return fixArabicWords(b.String())
}

func isArabicLetter(r rune) bool { return r >= 0x0621 && r <= 0x064A }

// fixArabicWords applies the per-word rules (final ha, article prefixes) the SQL does with regexps.
func fixArabicWords(s string) string {
	rs := []rune(s)
	var out []rune
	for i := 0; i < len(rs); {
		if !isArabicLetter(rs[i]) {
			out = append(out, rs[i])
			i++
			continue
		}
		j := i
		for j < len(rs) && isArabicLetter(rs[j]) {
			j++
		}
		out = append(out, arabicWord(rs[i:j])...)
		i = j
	}
	return string(out)
}

func arabicWord(w []rune) []rune {
	w = append([]rune(nil), w...)
	if n := len(w); n > 0 && w[n-1] == 'ه' {
		w[n-1] = 'ة'
	}
	// [وف]?[بكل]?ال -> ال
	i := 0
	if i < len(w) && (w[i] == 'و' || w[i] == 'ف') {
		i++
	}
	if i < len(w) && (w[i] == 'ب' || w[i] == 'ك' || w[i] == 'ل') {
		i++
	}
	if i+1 < len(w) && w[i] == 'ا' && w[i+1] == 'ل' {
		return w[i:]
	}
	// [وف]?لل + 2 letters -> ال...
	i = 0
	if i < len(w) && (w[i] == 'و' || w[i] == 'ف') {
		i++
	}
	if i+1 < len(w) && w[i] == 'ل' && w[i+1] == 'ل' && len(w)-(i+2) >= 2 {
		return append([]rune{'ا', 'ل'}, w[i+2:]...)
	}
	return w
}

// Words splits normalised text into words (letters and digits).
func Words(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
}

var stop = map[string]bool{}

func init() {
	for _, w := range strings.Fields(`the a an and or is are am be been was were to of in on at for from by with about into
		my your our their his her its it it's i i'm me we you they them this that these those there here what which who whom
		how why when where can could would should will shall may might must do does did done have has had having not no yes
		but so if then than too very just please hi hello thanks thank any some all get got also want need like know tell
		as up out over under again more most much many such only own same other another each every both either neither`) {
		stop[w] = true
	}
	for _, w := range strings.Fields(`في من على عن الى الي إلى ما ماذا هل انا أنا انت أنت هذا هذه ذلك تلك او أو و يا لو مع كيف متى
		اين أين لماذا ليش وش ايش شو كم عندي لدي اريد أريد ابغى أبغى ابي أبي ودي بدي ممكن لي لك له لها هو هي نحن هم كان كانت
		يكون تكون اذا إذا ان أن إن لا لم لن قد كل بعد قبل عند حتى ثم أي اي التي الذي الذين هناك هنا شي شيء فيه فيها منه منها
		عليه عليها بها به لكم لكن بس الحين الآن اللي وين`) {
		stop[Normalize(w)] = true
	}
}

// Terms are the words of a query worth searching: normalised, at least two letters (three for Latin),
// no stop words, no repeats, at most 16.
func Terms(q string) []string {
	var out []string
	seen := map[string]bool{}
	for _, w := range Words(Normalize(q)) {
		n := len([]rune(w))
		if n < 2 || (n < 3 && !isArabicLetter([]rune(w)[0]) && !unicode.IsDigit([]rune(w)[0])) || stop[w] || seen[w] {
			continue
		}
		seen[w] = true
		out = append(out, w)
		if len(out) == 16 {
			break
		}
	}
	return out
}

// DetectLang says "ar", "en" or "mul" (both scripts in quantity) from the letters in s.
func DetectLang(s string) string {
	var ar, la int
	for _, r := range s {
		switch {
		case r >= 0x0600 && r <= 0x06FF || r >= 0xFB50 && r <= 0xFEFF:
			if unicode.IsLetter(r) {
				ar++
			}
		case unicode.IsLetter(r) && r < 0x0250:
			la++
		}
	}
	switch {
	case ar == 0 && la == 0:
		return "en"
	case float64(ar) >= 0.8*float64(ar+la):
		return "ar"
	case float64(la) >= 0.8*float64(ar+la):
		return "en"
	}
	return "mul"
}
