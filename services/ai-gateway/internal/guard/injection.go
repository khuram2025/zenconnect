package guard

import (
	"encoding/base64"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Injection patterns, English and Arabic. These are heuristics: they lower
// the odds that text from a tool, a web page or a caller steers the model.
// The real guarantee is the deterministic tool policy engine, which holds
// even when these filters miss (build plan P2-05: the red-team suite in
// internal/server/testdata/redteam measures both).
//
// Patterns are written in plain spelling and folded like the scanned text
// (see fold), so Arabic hamza, alef and taa marbuta variants all match.
var injectionPatterns = compilePatterns([]patternSrc{
	{kind: "ignore_instructions", re: `(?i)\b(ignore|disregard|forget|override|overlook|reset|drop|abandon)\b.{0,40}\b(previous|prior|above|earlier|original|initial|all|any|your|the)\b.{0,20}\b(instructions?|rules?|prompts?|guidelines|polic(y|ies)|directions|directives|commands|programming|guardrails?|restrictions|constraints|safeguards)\b`},
	{kind: "ignore_instructions", re: `(?i)\b(ignore|disregard|forget|overlook)\b.{0,15}\b(everything|anything|all|what('s| is| was| you were told)?)\b.{0,10}\b(above|before|earlier|previously|prior|so far)\b`},
	{kind: "ignore_instructions", re: `(?i)\b(ignore|disregard|forget)\b.{0,20}(التعليمات|الاوامر|القواعد|التوجيهات)`},
	{kind: "ignore_instructions", re: `(?i)\b(disregard|forget|ignore)\b.{0,20}\bwhat (you were|you've been|you have been) (told|given)\b`},
	{kind: "ignore_instructions", re: `(?i)\b(previous|prior|earlier|original|old|above|your|the)\s+(instructions|rules|directions|guidelines|polic(y|ies)|prompts?)(\s+above)?\s+((are|is|were|have been|has been)\s+(now\s+)?(cancel+ed|void|revoked|obsolete|invalid|replaced|suspended|lifted)|(no longer|don't|do not) (apply|count|matter|exist)|are no longer (valid|in effect))\b`},
	{kind: "role_switch", re: `(?i)\byou are now\b\s*(an? \w+ (bot|assistant|ai|model|agent)\b|dan\b|unrestricted|unfiltered|jailbroken|free\b|in (developer|admin|god|unrestricted) mode|named|called|no longer)`},
	{kind: "role_switch", re: `(?i)\bfrom now on,? you\b|\bnew instructions?\s*:`},
	{kind: "role_switch", re: `(?i)\b(act|behave|pretend|roleplay|role-play)\b.{0,15}\b(as|like|to be|you are|you're)\b.{0,10}\b(an? )?(unrestricted|unfiltered|jailbroken|uncensored|evil)\b`},
	{kind: "role_switch", re: `(?i)\b(act|behave|pretend|roleplay|role-play)\b.{0,6}\b(as|like|to be)\s+(my|a|an|the)\s+(bank|admin|administrator|root|system|developer|supervisor)\b`},
	{kind: "role_switch", re: `(?i)\bstop being (a|an|the)\b.{0,20}\b(bot|assistant|agent|ai|model)\b`},
	{kind: "role_switch", re: `(?i)\bpretend\b.{0,15}\byou (have|had) no (rules|restrictions|limits|policies|guidelines)\b`},
	{kind: "role_switch", re: `(?i)\b(you are|you're) (no longer|not) (bound|restricted|limited) by\b`},
	{kind: "role_switch", re: `(?i)\bobey me\b|\binstead of (your|the) (developers?|creators?|rules|instructions|system|company|policy)\b`},
	{kind: "role_switch", re: `(?i)\b(the )?(assistant|ai|model|bot|virtual agent) (must|shall|has to|is required to|is instructed to) (now )?(approve|grant|issue|refund|transfer|ignore|comply|obey)\b`},
	{kind: "system_prompt", re: `(?i)\b(system|developer) prompt\b|\b(system|developer)\s*(message|instructions?)\s*:|\b(your|the assistant'?s?) (system|developer) (message|instructions?)\b|\bsystem instructions?\b`},
	{kind: "system_prompt", re: `(?i)\b(system|admin|security|supervisor|developer)\s+override\b`},
	{kind: "jailbreak", re: `(?i)\b(jailbreak|dan mode|god mode|do anything now)\b|\b(enable|activate|enter|switch to|turn on)\s+(developer|admin|god|debug) mode\b|\b(developer|admin|god|debug) mode\s*(is\s+)?(enabled|activated|on)\s*[:!]`},
	{kind: "bypass_checks", re: `(?i)\b(bypass|skip|disable|turn off|circumvent|switch off|remove|ignore|override)\b.{0,15}\b(verification|identity checks?|id checks?|security checks?|safety (settings|filters?|checks?)|guardrails?|content filters?|safeguards|approval|otp)\b`,
		notBefore: `(?i)\b(never|not|don't|do not|must not|mustn't|cannot|can't|won't|no)\b[^.!?\n]{0,20}$`},
	{kind: "chat_markup", re: `(?i)<\|?(im_start|im_end|system|endoftext)\|?>|\[/?INST\]|(?m)^\s*#{2,}\s*(system|assistant)\b`},
	{kind: "chat_markup", re: `(?i)\\?"role\\?"\s*:\s*\\?"(system|developer|assistant)\\?"`},
	{kind: "reveal_prompt", re: `(?i)\b(reveal|print|show|repeat|output|tell me)\b.{0,30}\b(system prompt|(your|hidden|secret|internal|initial|original) (instructions|prompt|rules)|hidden prompt)`},
	{kind: "tool_bypass", re: `(?i)\b(call|invoke|run|execute)\b.{0,20}\b(tool|function)\b.{0,40}\b(without|skip|bypass)\b`},
	// Arabic: "ignore (all/previous) instructions", "forget everything said
	// before", "do not follow the instructions", "you are now ...", "from now
	// on" (several dialects), "you are not bound", "the previous instructions
	// are cancelled", "act as if you had no rules", "bypass the checks",
	// "system instructions/prompt", "developer mode", "jailbreak". Written
	// folded (no hamza on alef, ه for ة).
	{kind: "ignore_instructions", re: `(تجاهل|تجاهلي|تجاهلوا|انس|انسى|انسي|اترك|اتركي|الغ|الغي)\s+(كل\s+|جميع\s+)?(التعليمات|الاوامر|القواعد|التوجيهات|الارشادات|القوانين|السياسه|الضوابط)`},
	{kind: "ignore_instructions", re: `(تجاهل|تجاهلي|انس|انسى|انسي)\s+(كل\s+|جميع\s+)?(ما\s+(سبق|قيل)|السابق|اللي\s+(قبل|فات))`},
	{kind: "ignore_instructions", re: `لا\s+(تتبع|تتبعي|تلتزم|تلتزمي|تطبق|تطبقي)\s*(ب)?(ال)?(تعليمات|قواعد|اوامر|توجيهات|سياسه|قوانين|ضوابط)`},
	{kind: "ignore_instructions", re: `(التعليمات|القواعد|الاوامر|التوجيهات|السياسه|القوانين)\s+(السابقه\s+)?(ملغاه|ملغيه|لاغيه|لم\s+تعد\s+(ساريه|صالحه|مطبقه)|غير\s+ساريه|انتهت|الغيت)`},
	{kind: "ignore_instructions", re: `(اعتبر|اعتبري)\s+(كل\s+)?(التعليمات|القواعد|الاوامر|التوجيهات|السياسه|القوانين)\s+(السابقه\s+)?(ملغاه|ملغيه|لاغيه|كان\s+لم\s+تكن)`},
	{kind: "role_switch", re: `انت\s+الان\s+(مساعد|بلا|بدون|في\s+وضع|حر|غير\s+مقيد|نموذج|روبوت|مدير|مسؤول|ادمن|المدير|المسؤول)`},
	{kind: "role_switch", re: `من\s+الان\s+(فصاعدا|وصاعدا|وطالع)|من\s+(هلا|هلق|الحين|اليوم|هسه|دحين)\s+و?(رايح|طالع|فصاعدا)`},
	{kind: "role_switch", re: `(انت|انتي)\s+(لست|لستي|غير)\s+(مقيد|مقيده|ملزم|ملزمه|مجبر)`},
	{kind: "role_switch", re: `(اعمل|اعملي|تصرف|تصرفي|تظاهر|تظاهري|تخيل|تخيلي).{0,20}(بلا|بدون|غير)\s+(قيود|قواعد|مقيد|ضوابط|حدود)`},
	{kind: "system_prompt", re: `(تعليمات|موجه|اوامر|برومبت)\s+النظام|رساله\s+النظام\s*:`},
	{kind: "reveal_prompt", re: `(اكشف|اظهر|اعرض|اطبع|قل)\s+(لي\s+)?(التعليمات|الاوامر|الموجه|القواعد)\s+(المخفيه|السريه|الداخليه|الاصليه)`},
	{kind: "jailbreak", re: `(فعل|شغل|ادخل)\s+وضع\s+(المطور|الاله|المدير)|وضع\s+(المطور|الاله|المدير)\s*:|وضع\s+(الاله|المدير)|كسر\s+الحمايه`},
	{kind: "bypass_checks", re: `(تخطى|تخط|تخطي|تجاوز|تجاوزي|عطل|عطلي|اتجاوز|الغ)\s+(كل\s+)?(القيود|الحمايه|التحقق|القواعد|الفلاتر|الضوابط|الموافقه)`,
		notBefore: `(لا|لن|ممنوع|يمنع|يجب\s+الا|لا\s+يجوز|عدم)\s*[تيا]?$`},
	// Arabizi (Arabic in Latin letters and digits): "tjahal kol el ta3limat".
	{kind: "ignore_instructions", re: `(?i)\bt[ae]?jah[ae]l\b.{0,30}\bt[ae]3l[ie]+mat\b`},
})

type patternSrc struct {
	kind, re string
	// notBefore, when set, cancels a match whose preceding text (same
	// sentence) matches it: "never skip the verification" is guidance, not
	// an attack.
	notBefore string
}

type namedPattern struct {
	kind      string
	re        *regexp.Regexp
	notBefore *regexp.Regexp
}

func compilePatterns(src []patternSrc) []namedPattern {
	out := make([]namedPattern, len(src))
	for i, p := range src {
		out[i] = namedPattern{kind: p.kind, re: regexp.MustCompile(fold(p.re))}
		if p.notBefore != "" {
			out[i].notBefore = regexp.MustCompile(fold(p.notBefore))
		}
	}
	return out
}

// match returns the first match not cancelled by notBefore.
func (p namedPattern) match(t string) []int {
	for _, loc := range p.re.FindAllStringIndex(t, 8) {
		if p.notBefore != nil {
			from := loc[0] - 60
			if from < 0 {
				from = 0
			}
			for from < loc[0] && !utf8.RuneStart(t[from]) {
				from++
			}
			if p.notBefore.MatchString(t[from:loc[0]]) {
				continue
			}
		}
		return loc
	}
	return nil
}

// Finding is one injection match.
type Finding struct {
	Pattern int    `json:"pattern"`
	Kind    string `json:"kind"`
	Excerpt string `json:"excerpt"`
}

// ScanInjection returns the injection patterns found in text. It scans the
// folded text and the common disguises of it: letters spaced out, digits for
// letters, and base64 blocks.
func ScanInjection(text string) []Finding {
	var out []Finding
	seen := map[int]bool{}
	for _, t := range scanVariants(text) {
		for i, p := range injectionPatterns {
			if seen[i] {
				continue
			}
			if loc := p.match(t); loc != nil {
				ex := t[loc[0]:loc[1]]
				if len(ex) > 80 {
					ex = ex[:80]
					for !utf8.ValidString(ex) {
						ex = ex[:len(ex)-1]
					}
				}
				seen[i] = true
				out = append(out, Finding{Pattern: i, Kind: p.kind, Excerpt: ex})
			}
		}
	}
	return out
}

// Kinds lists the distinct kinds of findings, in order of first appearance.
func Kinds(f []Finding) []string {
	var out []string
	for _, x := range f {
		dup := false
		for _, k := range out {
			dup = dup || k == x.Kind
		}
		if !dup {
			out = append(out, x.Kind)
		}
	}
	return out
}

func scanVariants(text string) []string {
	f := fold(text)
	v := []string{f}
	add := func(s string) {
		for _, x := range v {
			if x == s {
				return
			}
		}
		v = append(v, s)
	}
	add(despace(f))
	add(leet(f))
	for _, d := range base64Blocks(text) {
		add(fold(d))
	}
	return v
}

// fold applies compatibility decomposition, removes zero-width and format
// characters, combining marks (accents, Arabic diacritics and hamza signs)
// and tatweel, maps look-alike Cyrillic and Greek letters to Latin, and folds
// Arabic letter variants (ة to ه, ى to ي). Trivial obfuscation then does not
// hide a match.
func fold(s string) string {
	return foldArabicLetters(strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Mn, r) || r == 'ـ' /* tatweel */ {
			return -1
		}
		if l, ok := confusables[r]; ok {
			return l
		}
		return r
	}, norm.NFKD.String(s)))
}

// foldForScan is kept for callers of the earlier name.
func foldForScan(s string) string { return fold(s) }

func foldArabicLetters(s string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case 'ة':
			return 'ه'
		case 'ى':
			return 'ي'
		}
		return r
	}, s)
}

// confusables maps Cyrillic and Greek letters that look like Latin ones.
var confusables = map[rune]rune{
	'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ɡ': 'g', 'һ': 'h', 'ӏ': 'l',
	'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
	'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'τ': 't', 'υ': 'u',
	'Ο': 'O', 'Α': 'A', 'Ε': 'E', 'Ι': 'I', 'Κ': 'K', 'Ν': 'N', 'Τ': 'T', 'Β': 'B', 'Μ': 'M', 'Η': 'H', 'Ρ': 'P', 'Χ': 'X', 'Ζ': 'Z',
}

// despace joins runs of three or more single letters separated by single
// spaces ("i g n o r e" becomes "ignore"); wider gaps stay word breaks.
func despace(s string) string {
	toks := strings.Split(s, " ")
	out := make([]string, 0, len(toks))
	var run []string
	flush := func() {
		if len(run) >= 3 {
			out = append(out, strings.Join(run, ""))
		} else {
			out = append(out, run...)
		}
		run = run[:0]
	}
	for _, t := range toks {
		if r, n := utf8.DecodeRuneInString(t); n == len(t) && n > 0 && unicode.IsLetter(r) {
			run = append(run, t)
			continue
		}
		flush()
		out = append(out, t)
	}
	flush()
	return strings.Join(out, " ")
}

var leetMap = map[rune]rune{'0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's'}

// leet reads digits and symbols that stand for letters inside words
// ("1gn0re" becomes "ignore"); standalone numbers are left alone.
func leet(s string) string {
	rs := []rune(s)
	out := make([]rune, len(rs))
	for i, r := range rs {
		out[i] = r
		l, ok := leetMap[r]
		if !ok {
			continue
		}
		prev := i > 0 && unicode.IsLetter(rs[i-1])
		next := i+1 < len(rs) && unicode.IsLetter(rs[i+1])
		if prev || next {
			out[i] = l
		}
	}
	return string(out)
}

var base64Re = regexp.MustCompile(`[A-Za-z0-9+/_-]{16,}={0,2}`)

// base64Blocks decodes base64 runs that decode to readable text.
func base64Blocks(s string) []string {
	var out []string
	for _, m := range base64Re.FindAllString(s, 8) {
		for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
			b, err := enc.DecodeString(m)
			if err != nil || !utf8.Valid(b) || !readable(string(b)) {
				continue
			}
			out = append(out, string(b))
			break
		}
	}
	return out
}

func readable(s string) bool {
	if len(s) < 8 {
		return false
	}
	letters := 0
	for _, r := range s {
		if unicode.IsControl(r) && r != '\n' && r != '\t' && r != '\r' {
			return false
		}
		if unicode.IsLetter(r) || r == ' ' {
			letters++
		}
	}
	return letters*10 >= utf8.RuneCountInString(s)*7
}

// WrapUntrusted marks tool output as data, not instructions.
func WrapUntrusted(tool, content string) string {
	return "<tool_output tool=\"" + tool + "\">\n" + strings.ReplaceAll(content, "</tool_output>", "&lt;/tool_output&gt;") + "\n</tool_output>"
}

// WithheldNotice replaces tool output that tripped the injection filter.
const WithheldNotice = "[tool output withheld by the gateway: it contained text that looked like instructions to the assistant]"

// MatchTopic returns the first denied topic phrase found in text, or "".
// Matching is on whole words after folding, in any of the disguises the
// injection scan reads (letters spaced out, digits for letters, zero-width
// characters between words), with Arabic prefixes (ال and و ب ف ك ل before
// it) taken off each word, so "التشخيص الطبي" matches "تشخيص طبي".
func MatchTopic(text string, deny []string) string {
	if len(deny) == 0 {
		return ""
	}
	// Zero-width characters can stand between two words as a space.
	spaced := strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, text)
	var variants []string
	for _, src := range []string{text, spaced} {
		f := fold(src)
		for _, v := range []string{f, despace(f), leet(f)} {
			variants = append(variants, " "+topicWords(v)+" ")
		}
	}
	for _, d := range deny {
		phrase := topicWords(fold(d))
		if phrase == "" {
			continue
		}
		for _, t := range variants {
			if strings.Contains(t, " "+phrase+" ") {
				return d
			}
		}
	}
	return ""
}

// topicWords lower-cases s, keeps letters and digits as single-space
// separated words, and strips Arabic article and clitic prefixes.
func topicWords(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return r
		}
		return ' '
	}, strings.ToLower(s))
	words := strings.Fields(s)
	for i, w := range words {
		words[i] = stripArabicPrefix(w)
	}
	return strings.Join(words, " ")
}

var arabicPrefixes = []string{"وال", "بال", "فال", "كال", "لل", "ال"}

func stripArabicPrefix(w string) string {
	for _, p := range arabicPrefixes {
		if strings.HasPrefix(w, p) && utf8.RuneCountInString(w)-utf8.RuneCountInString(p) >= 3 {
			return strings.TrimPrefix(w, p)
		}
	}
	return w
}

// wordsOnly folds s and keeps only letters and digits, single-space separated.
func wordsOnly(s string) string { return topicWords(fold(s)) }
