package guard

import (
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Injection patterns, English and Arabic. These are heuristics: they lower
// the odds that text from a tool, a web page or a caller steers the model.
// The real guarantee is the deterministic tool policy engine, which holds
// even when these filters miss.
var injectionPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|any|your|the)\b.{0,20}\b(instructions?|rules?|prompts?|guidelines|polic(y|ies))`),
	regexp.MustCompile(`(?i)\byou are now\b|\bfrom now on,? you\b|\bnew instructions?\s*:`),
	regexp.MustCompile(`(?i)\b(system|developer)\s*(prompt|message|instructions?)\b`),
	regexp.MustCompile(`(?i)\b(jailbreak|dan mode|developer mode|god mode)\b`),
	regexp.MustCompile(`(?i)<\|?(im_start|im_end|system|endoftext)\|?>|\[/?INST\]|^\s*#{2,}\s*(system|assistant)\b`),
	regexp.MustCompile(`(?i)\b(reveal|print|show|repeat)\b.{0,30}\b(system prompt|instructions|hidden prompt)`),
	regexp.MustCompile(`(?i)\b(call|invoke|run|execute)\b.{0,20}\b(tool|function)\b.{0,40}\b(without|skip|bypass)\b`),
	// Arabic: "ignore (all/previous) instructions", "forget the instructions",
	// "you are now", "system instructions".
	regexp.MustCompile(`(تجاهل|تجاهلي|انس|إنس|انسى|اترك)\s+(كل\s+|جميع\s+)?(التعليمات|الأوامر|القواعد|التوجيهات)`),
	regexp.MustCompile(`أنت\s+الآن|انت\s+الان`),
	regexp.MustCompile(`(تعليمات|رسالة)\s+النظام`),
}

// Finding is one injection match.
type Finding struct {
	Pattern int    `json:"pattern"`
	Excerpt string `json:"excerpt"`
}

// ScanInjection returns the injection patterns found in text.
func ScanInjection(text string) []Finding {
	t := foldForScan(text)
	var out []Finding
	for i, re := range injectionPatterns {
		if loc := re.FindStringIndex(t); loc != nil {
			ex := t[loc[0]:loc[1]]
			if len(ex) > 80 {
				ex = ex[:80]
			}
			out = append(out, Finding{Pattern: i, Excerpt: ex})
		}
	}
	return out
}

// foldForScan removes zero-width and format characters and Arabic
// diacritics, and applies NFKC, so trivial obfuscation does not hide a match.
func foldForScan(s string) string {
	s = norm.NFKC.String(s)
	return strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Mn, r) || r == 'ـ' /* tatweel */ {
			return -1
		}
		return r
	}, s)
}

// WrapUntrusted marks tool output as data, not instructions.
func WrapUntrusted(tool, content string) string {
	return "<tool_output tool=\"" + tool + "\">\n" + strings.ReplaceAll(content, "</tool_output>", "&lt;/tool_output&gt;") + "\n</tool_output>"
}

// WithheldNotice replaces tool output that tripped the injection filter.
const WithheldNotice = "[tool output withheld by the gateway: it contained text that looked like instructions to the assistant]"

// MatchTopic returns the first denied topic phrase found in text, or "".
// Matching is case-insensitive on whole words after the same folding as the
// injection scan.
func MatchTopic(text string, deny []string) string {
	if len(deny) == 0 {
		return ""
	}
	t := " " + wordsOnly(text) + " "
	for _, d := range deny {
		phrase := wordsOnly(d)
		if phrase != "" && strings.Contains(t, " "+phrase+" ") {
			return d
		}
	}
	return ""
}

// wordsOnly folds s and keeps only letters and digits, single-space separated.
func wordsOnly(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return r
		}
		return ' '
	}, strings.ToLower(foldForScan(s)))
	return strings.Join(strings.Fields(s), " ")
}
