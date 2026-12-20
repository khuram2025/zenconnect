// Package kbtest builds test documents for the knowledge base: Word (.docx), PDF and HTML files made
// from Markdown-like text, and the evaluation set in testdata/kbeval. Test use only.
package kbtest

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

// Block is a heading (level 1-3) or a paragraph (level 0).
type Block struct {
	Level int
	Text  string
}

// ParseMarkdown reads "# h1", "## h2", "### h3" and paragraphs separated by blank lines.
func ParseMarkdown(md string) (title string, blocks []Block) {
	var para []string
	flush := func() {
		if len(para) > 0 {
			blocks = append(blocks, Block{0, strings.Join(para, " ")})
			para = nil
		}
	}
	for _, l := range strings.Split(md, "\n") {
		t := strings.TrimSpace(l)
		switch {
		case strings.HasPrefix(t, "### "):
			flush()
			blocks = append(blocks, Block{3, t[4:]})
		case strings.HasPrefix(t, "## "):
			flush()
			blocks = append(blocks, Block{2, t[3:]})
		case strings.HasPrefix(t, "# "):
			flush()
			if title == "" {
				title = t[2:]
			}
			blocks = append(blocks, Block{1, t[2:]})
		case t == "":
			flush()
		default:
			para = append(para, t)
		}
	}
	flush()
	return title, blocks
}

// DOCX makes a minimal Word document with Heading1-3 styles and a core title.
func DOCX(title string, blocks []Block) []byte {
	var body strings.Builder
	for _, b := range blocks {
		style := ""
		if b.Level > 0 {
			style = fmt.Sprintf(`<w:pPr><w:pStyle w:val="Heading%d"/></w:pPr>`, b.Level)
		}
		// split the text over two runs to prove runs are joined
		t := b.Text
		cut := strings.LastIndex(t[:len(t)/2+1], " ")
		if cut <= 0 {
			cut = len(t)
		}
		fmt.Fprintf(&body, `<w:p>%s<w:r><w:t xml:space="preserve">%s</w:t></w:r><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>`,
			style, html.EscapeString(t[:cut]), html.EscapeString(t[cut:]))
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	add("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`)
	add("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`)
	add("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`+
		body.String()+`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Reference</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>KB-TABLE</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`)
	add("docProps/core.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>`+html.EscapeString(title)+`</dc:title></cp:coreProperties>`)
	_ = zw.Close()
	return buf.Bytes()
}

// HTML makes a web page with navigation and a footer around the article (which must be ignored).
func HTML(title string, blocks []Block) []byte {
	var b strings.Builder
	fmt.Fprintf(&b, "<!doctype html><html><head><title>%s</title><style>p{color:red}</style><script>var x='ignore me';</script></head><body>", html.EscapeString(title))
	b.WriteString(`<nav><a href="/">Home</a> <a href="/help">Help centre navigation</a></nav><main><article>`)
	for _, x := range blocks {
		if x.Level > 0 {
			fmt.Fprintf(&b, "<h%d>%s</h%d>", x.Level, html.EscapeString(x.Text), x.Level)
		} else {
			fmt.Fprintf(&b, "<p>%s</p>", html.EscapeString(x.Text))
		}
	}
	b.WriteString(`</article></main><footer>Copyright footer text</footer></body></html>`)
	return []byte(b.String())
}

// PDF makes a PDF with the standard Helvetica font (Latin text only), wrapping at about 90
// characters and starting a new page every 40 lines. Headings get a blank line before them.
func PDF(title string, blocks []Block) []byte {
	var lines []string
	for _, b := range blocks {
		if len(lines) > 0 {
			lines = append(lines, "")
		}
		lines = append(lines, wrap(b.Text, 90)...)
	}
	var pages [][]string
	for len(lines) > 0 {
		n := min(40, len(lines))
		pages = append(pages, lines[:n])
		lines = lines[n:]
	}
	var buf bytes.Buffer
	var offs []int
	obj := func(s string) {
		offs = append(offs, buf.Len())
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", len(offs), s)
	}
	buf.WriteString("%PDF-1.4\n")
	// 1 catalog, 2 pages, 3 font, 4 info, then page + content pairs
	obj("<< /Type /Catalog /Pages 2 0 R >>")
	var kids []string
	for i := range pages {
		kids = append(kids, fmt.Sprintf("%d 0 R", 5+2*i))
	}
	obj(fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(kids, " "), len(pages)))
	obj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
	obj(fmt.Sprintf("<< /Title (%s) >>", esc(title)))
	for i, p := range pages {
		var cs strings.Builder
		cs.WriteString("BT /F1 11 Tf 56 780 Td\n")
		for _, l := range p {
			fmt.Fprintf(&cs, "(%s) Tj 0 -14 Td\n", esc(l))
		}
		cs.WriteString("ET")
		obj(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>", 6+2*i))
		obj(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", cs.Len(), cs.String()))
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(offs)+1)
	for _, o := range offs {
		fmt.Fprintf(&buf, "%010d 00000 n \n", o)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R /Info 4 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offs)+1, xref)
	return buf.Bytes()
}

func esc(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `(`, `\(`, `)`, `\)`)
	var b strings.Builder
	for _, c := range s {
		if c < 128 {
			b.WriteRune(c)
		} else {
			b.WriteRune('?')
		}
	}
	return r.Replace(b.String())
}

func wrap(s string, n int) []string {
	var out []string
	var cur string
	for _, w := range strings.Fields(s) {
		if cur != "" && len(cur)+1+len(w) > n {
			out = append(out, cur)
			cur = ""
		}
		if cur != "" {
			cur += " "
		}
		cur += w
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}

// EvalDoc is one article of the evaluation set.
type EvalDoc struct {
	Key      string // "en/01-returns"
	Lang     string
	Title    string
	Markdown string
	Blocks   []Block
}

// EvalQuestion is one question with the article that answers it.
type EvalQuestion struct {
	ID     string `json:"id"`
	Lang   string `json:"lang"`
	Q      string `json:"q"`
	Expect string `json:"expect"`
}

// EvalDir is services/conv-intel/testdata/kbeval.
func EvalDir() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "../../../testdata/kbeval")
}

// LoadEval reads the 50 synthetic Northwind help articles (25 English, 25 Arabic) and the 200
// questions (100 per language).
func LoadEval() ([]EvalDoc, []EvalQuestion, error) {
	dir := EvalDir()
	var docs []EvalDoc
	for _, lang := range []string{"en", "ar"} {
		files, err := filepath.Glob(filepath.Join(dir, lang, "*.md"))
		if err != nil {
			return nil, nil, err
		}
		sort.Strings(files)
		for _, f := range files {
			b, err := os.ReadFile(f)
			if err != nil {
				return nil, nil, err
			}
			title, blocks := ParseMarkdown(string(b))
			docs = append(docs, EvalDoc{Key: lang + "/" + strings.TrimSuffix(filepath.Base(f), ".md"), Lang: lang, Title: title,
				Markdown: string(b), Blocks: blocks})
		}
	}
	f, err := os.Open(filepath.Join(dir, "questions.jsonl"))
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	var qs []EvalQuestion
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if strings.TrimSpace(sc.Text()) == "" {
			continue
		}
		var q EvalQuestion
		if err := json.Unmarshal(sc.Bytes(), &q); err != nil {
			return nil, nil, err
		}
		qs = append(qs, q)
	}
	return docs, qs, sc.Err()
}
