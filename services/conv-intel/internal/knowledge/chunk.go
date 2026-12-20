package knowledge

import (
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"

	"regexp"
	"strings"
	"unicode/utf8"
)

// Section is one searchable piece of a document (a kb_chunks row).
type Section struct {
	Ord     int
	Heading string // heading path inside the document, "Returns › Refund to card"
	Context string // document title and heading path: searched with the higher weight
	Content string
	Page    int
	Lang    string
}

// Splitting limits, in characters.
const (
	TargetChars = 900  // a section is closed once it would grow past this
	MaxChars    = 1600 // a paragraph longer than this is split at sentence ends
	MaxSections = 2000 // per document
	overlapMax  = 240  // the last sentence of a section opens the next one in the same part
)

var sentenceEnd = regexp.MustCompile(`([.!?؟。])\s+|\n`)

func sentences(s string) []string {
	var out []string
	idx := sentenceEnd.FindAllStringIndex(s, -1)
	start := 0
	for _, m := range idx {
		if p := strings.TrimSpace(s[start:m[1]]); p != "" {
			out = append(out, p)
		}
		start = m[1]
	}
	if p := strings.TrimSpace(s[start:]); p != "" {
		out = append(out, p)
	}
	return out
}

// pieces cuts a long paragraph at sentence ends (or, for a sentence that is itself too long, at a
// space) into parts of at most TargetChars.
func pieces(p string) []string {
	if utf8.RuneCountInString(p) <= MaxChars {
		return []string{p}
	}
	var out []string
	var cur strings.Builder
	for _, s := range sentences(p) {
		for utf8.RuneCountInString(s) > TargetChars {
			r := []rune(s)
			cut := TargetChars
			for cut > TargetChars/2 && r[cut] != ' ' {
				cut--
			}
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
			out = append(out, strings.TrimSpace(string(r[:cut])))
			s = strings.TrimSpace(string(r[cut:]))
		}
		if cur.Len() > 0 && utf8.RuneCountInString(cur.String())+utf8.RuneCountInString(s)+1 > TargetChars {
			out = append(out, cur.String())
			cur.Reset()
		}
		if cur.Len() > 0 {
			cur.WriteString(" ")
		}
		cur.WriteString(s)
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

// Split turns a document's blocks into sections: a new section at every heading, otherwise
// paragraphs are joined up to TargetChars; a section closed for size passes its last sentence on.
func Split(title string, blocks []Block) []Section {
	var out []Section
	var path [3]string
	var cur []string
	curLen, page := 0, 0
	heading := func() string {
		var parts []string
		for _, p := range path {
			if p != "" {
				parts = append(parts, p)
			}
		}
		return strings.Join(parts, " › ")
	}
	flush := func(overlap bool) {
		if len(cur) == 0 {
			return
		}
		content := strings.Join(cur, "\n")
		h := heading()
		ctx := title
		if h != "" && !strings.EqualFold(h, title) {
			ctx = title + " › " + h
		}
		out = append(out, Section{Ord: len(out), Heading: clip(h, 500), Context: clip(ctx, 800), Content: clip(content, 8000), Page: page,
			Lang: kbtext.DetectLang(content)})
		cur, curLen = nil, 0
		if overlap {
			ss := sentences(content)
			if last := ss[len(ss)-1]; len(ss) > 1 && utf8.RuneCountInString(last) <= overlapMax {
				cur, curLen = []string{last}, utf8.RuneCountInString(last)
			}
		}
	}
	for _, b := range blocks {
		switch b.Kind {
		case "h1", "h2", "h3":
			flush(false)
			lvl := int(b.Kind[1] - '1')
			path[lvl] = clip(b.Text, 200)
			for i := lvl + 1; i < 3; i++ {
				path[i] = ""
			}
			if lvl == 0 && strings.EqualFold(b.Text, title) {
				path[0] = ""
			}
			continue
		}
		for _, p := range pieces(b.Text) {
			n := utf8.RuneCountInString(p)
			if len(cur) > 0 && curLen+n > TargetChars {
				flush(true)
			}
			if len(cur) == 0 || curLen == 0 {
				page = b.Page
			}
			cur = append(cur, p)
			curLen += n + 1
		}
		if len(out) >= MaxSections {
			break
		}
	}
	flush(false)
	if len(out) > MaxSections {
		out = out[:MaxSections]
	}
	return out
}

func clip(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n-1])) + "…"
}
