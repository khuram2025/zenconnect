package knowledge

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ledongthuc/pdf"
	"golang.org/x/net/html"
	"golang.org/x/text/unicode/norm"
)

// Block is one piece of extracted text: a heading (h1-h3) or a paragraph (p), with the PDF page.
// Documents keep their blocks (kb_documents.content), so a re-index needs no file.
type Block struct {
	Kind string `json:"k"`
	Text string `json:"t"`
	Page int    `json:"page,omitempty"`
}

// Formats the knowledge base reads.
const (
	FormatPDF      = "pdf"
	FormatDOCX     = "docx"
	FormatHTML     = "html"
	FormatText     = "text"
	FormatMarkdown = "markdown"
)

// ErrUnsupported means the file is not a format the knowledge base reads.
var ErrUnsupported = errors.New("unsupported file type: upload PDF, Word (.docx), HTML, Markdown or plain text")

// ErrNoText means the file holds no text to search (for example a scanned PDF without a text layer).
var ErrNoText = errors.New("no text found in the file (a scanned PDF needs a text layer)")

// DetectFormat picks the format from the bytes first, then the content type and the file name.
func DetectFormat(fileName, contentType string, data []byte) (string, error) {
	ext := strings.ToLower(path.Ext(fileName))
	ct, _, _ := mime.ParseMediaType(contentType)
	switch {
	case bytes.HasPrefix(data, []byte("%PDF-")):
		return FormatPDF, nil
	case bytes.HasPrefix(data, []byte("PK\x03\x04")):
		if ext == ".docx" || ct == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || isDocx(data) {
			return FormatDOCX, nil
		}
		return "", ErrUnsupported
	case bytes.HasPrefix(data, []byte{0xD0, 0xCF, 0x11, 0xE0}):
		return "", errors.New("old Word (.doc) files are not supported: save the file as .docx or PDF")
	case !utf8.Valid(data):
		return "", ErrUnsupported
	case ext == ".html" || ext == ".htm" || ct == "text/html" || ct == "application/xhtml+xml" || looksHTML(data):
		return FormatHTML, nil
	case ext == ".md" || ext == ".markdown" || ct == "text/markdown":
		return FormatMarkdown, nil
	case ext == ".txt" || ext == "" || strings.HasPrefix(ct, "text/") || ct == "application/octet-stream" || ct == "":
		return FormatText, nil
	}
	return "", ErrUnsupported
}

func isDocx(data []byte) bool {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return false
	}
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			return true
		}
	}
	return false
}

func looksHTML(data []byte) bool {
	head := strings.ToLower(string(data[:min(len(data), 512)]))
	return strings.Contains(head, "<!doctype html") || strings.Contains(head, "<html")
}

// Extract reads a document into blocks. title is the document's own title when it has one.
func Extract(format string, data []byte) (blocks []Block, title string, err error) {
	switch format {
	case FormatPDF:
		blocks, title, err = extractPDF(data)
	case FormatDOCX:
		blocks, title, err = extractDOCX(data)
	case FormatHTML:
		blocks, title, err = extractHTML(data)
	case FormatMarkdown:
		blocks, title = extractMarkdown(string(data))
	case FormatText:
		blocks = paragraphs(string(data), 0)
	default:
		return nil, "", ErrUnsupported
	}
	if err != nil {
		return nil, "", err
	}
	blocks = cleanBlocks(blocks)
	if len(blocks) == 0 {
		return nil, "", ErrNoText
	}
	return blocks, strings.TrimSpace(title), nil
}

var spaces = regexp.MustCompile(`[ \t\x{00A0}\x{200B}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]+`)

func cleanText(s string) string {
	s = norm.NFKC.String(strings.ReplaceAll(s, "\r", ""))
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r < 0x20 || r == 0xFFFD {
			return -1
		}
		return r
	}, s)
	return strings.TrimSpace(spaces.ReplaceAllString(s, " "))
}

func cleanBlocks(in []Block) []Block {
	var out []Block
	for _, b := range in {
		b.Text = cleanText(b.Text)
		if b.Text == "" {
			continue
		}
		if b.Kind != "h1" && b.Kind != "h2" && b.Kind != "h3" {
			b.Kind = "p"
		}
		out = append(out, b)
	}
	return out
}

// paragraphs splits plain text on blank lines; single line breaks inside a paragraph become spaces
// unless the line looks like a list item.
func paragraphs(s string, page int) []Block {
	var out []Block
	for _, para := range regexp.MustCompile(`\n\s*\n`).Split(strings.ReplaceAll(s, "\r", ""), -1) {
		lines := strings.Split(strings.TrimSpace(para), "\n")
		var b strings.Builder
		for i, l := range lines {
			l = strings.TrimSpace(l)
			if i > 0 {
				if listItem.MatchString(l) {
					b.WriteString("\n")
				} else {
					b.WriteString(" ")
				}
			}
			b.WriteString(l)
		}
		if t := strings.TrimSpace(b.String()); t != "" {
			out = append(out, Block{Kind: "p", Text: t, Page: page})
		}
	}
	return out
}

var listItem = regexp.MustCompile(`^([-*•▪–]|\d{1,2}[.)]|[a-z][.)])\s`)

func extractMarkdown(s string) ([]Block, string) {
	var out []Block
	var title string
	var para []string
	flush := func() {
		if len(para) > 0 {
			out = append(out, paragraphs(strings.Join(para, "\n"), 0)...)
			para = nil
		}
	}
	for _, l := range strings.Split(strings.ReplaceAll(s, "\r", ""), "\n") {
		t := strings.TrimSpace(l)
		level := 0
		for level < len(t) && t[level] == '#' {
			level++
		}
		if level > 0 && level <= 6 && len(t) > level && t[level] == ' ' {
			flush()
			h := strings.TrimSpace(t[level:])
			if level == 1 && title == "" {
				title = h
			}
			out = append(out, Block{Kind: "h" + string(rune('0'+min(level, 3))), Text: h})
			continue
		}
		if t == "" {
			flush()
			continue
		}
		para = append(para, t)
	}
	flush()
	return out, title
}

// ---------- PDF ----------

func extractPDF(data []byte) (blocks []Block, title string, err error) {
	defer func() {
		if r := recover(); r != nil {
			blocks, title, err = nil, "", fmt.Errorf("the PDF could not be read: %v", r)
		}
	}()
	r, err := pdf.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "encrypt") || strings.Contains(err.Error(), "password") {
			return nil, "", errors.New("the PDF is password-protected: upload a copy without a password")
		}
		return nil, "", fmt.Errorf("the PDF could not be read: %w", err)
	}
	if t := r.Trailer().Key("Info").Key("Title"); t.Kind() == pdf.String {
		title = t.Text()
	}
	n := r.NumPage()
	if n > 2000 {
		return nil, "", errors.New("the PDF has more than 2,000 pages")
	}
	for i := 1; i <= n; i++ {
		p := r.Page(i)
		if p.V.IsNull() {
			continue
		}
		blocks = append(blocks, paragraphs(pageText(p.Content().Text), i)...)
	}
	return blocks, title, nil
}

// pageText rebuilds a page's lines from positioned glyphs: grouped by baseline (top of the page
// first), left to right (right to left for Arabic lines), with a blank line where the gap between
// lines is clearly larger than usual (a new paragraph).
func pageText(texts []pdf.Text) string {
	type line struct {
		y     float64
		items []pdf.Text
	}
	var lines []*line
	for _, t := range texts {
		var l *line
		for _, c := range lines {
			if math.Abs(c.y-t.Y) <= max(1.5, t.FontSize*0.25) {
				l = c
				break
			}
		}
		if l == nil {
			l = &line{y: t.Y}
			lines = append(lines, l)
		}
		l.items = append(l.items, t)
	}
	sort.SliceStable(lines, func(a, b int) bool { return lines[a].y > lines[b].y })
	var gaps []float64
	for k := 1; k < len(lines); k++ {
		gaps = append(gaps, lines[k-1].y-lines[k].y)
	}
	typical := 0.0
	if len(gaps) > 0 {
		g := append([]float64(nil), gaps...)
		sort.Float64s(g)
		typical = g[len(g)/2]
	}
	var b strings.Builder
	for k, l := range lines {
		ar, la := 0, 0
		for _, t := range l.items {
			for _, r := range t.S {
				if r >= 0x0600 && r <= 0x06FF || r >= 0xFB50 && r <= 0xFEFF {
					ar++
				} else if unicode.IsLetter(r) {
					la++
				}
			}
		}
		rtl := ar > la
		sort.SliceStable(l.items, func(a, c int) bool {
			if rtl {
				return l.items[a].X > l.items[c].X
			}
			return l.items[a].X < l.items[c].X
		})
		if k > 0 {
			b.WriteString("\n")
			if typical > 0 && gaps[k-1] > typical*1.5 {
				b.WriteString("\n")
			}
		}
		for m, t := range l.items {
			if m > 0 && t.W > 0 {
				prev := l.items[m-1]
				gap := t.X - (prev.X + prev.W)
				if rtl {
					gap = prev.X - (t.X + t.W)
				}
				if gap > t.FontSize*0.15 && !strings.HasSuffix(b.String(), " ") && !strings.HasPrefix(t.S, " ") {
					b.WriteString(" ")
				}
			}
			b.WriteString(t.S)
		}
	}
	return b.String()
}

// ---------- Word (.docx) ----------

func extractDOCX(data []byte) ([]Block, string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, "", fmt.Errorf("the Word file could not be read: %w", err)
	}
	var doc, core *zip.File
	for _, f := range zr.File {
		switch f.Name {
		case "word/document.xml":
			doc = f
		case "docProps/core.xml":
			core = f
		}
	}
	if doc == nil {
		return nil, "", ErrUnsupported
	}
	if doc.UncompressedSize64 > 50<<20 {
		return nil, "", errors.New("the Word file is too large")
	}
	rc, err := doc.Open()
	if err != nil {
		return nil, "", err
	}
	defer rc.Close()
	blocks, err := docxBlocks(io.LimitReader(rc, 50<<20))
	if err != nil {
		return nil, "", fmt.Errorf("the Word file could not be read: %w", err)
	}
	title := ""
	if core != nil {
		if c, err := core.Open(); err == nil {
			title = docxTitle(io.LimitReader(c, 1<<20))
			c.Close()
		}
	}
	return blocks, title, nil
}

func docxTitle(r io.Reader) string {
	dec := xml.NewDecoder(r)
	in := false
	for {
		tok, err := dec.Token()
		if err != nil {
			return ""
		}
		switch t := tok.(type) {
		case xml.StartElement:
			in = t.Name.Local == "title"
		case xml.CharData:
			if in {
				return strings.TrimSpace(string(t))
			}
		case xml.EndElement:
			in = false
		}
	}
}

var headingStyle = regexp.MustCompile(`(?i)^(heading|titre|überschrift|berschrift)\s*([1-9])$|^(title)$`)

func docxBlocks(r io.Reader) ([]Block, error) {
	dec := xml.NewDecoder(r)
	var out []Block
	var cur strings.Builder
	style, inText, inPara := "", false, false
	cell := 0 // depth inside table cells
	var row []string
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "p":
				inPara, style = true, ""
				cur.Reset()
			case "pStyle":
				for _, a := range t.Attr {
					if a.Name.Local == "val" {
						style = a.Value
					}
				}
			case "numPr":
				if cur.Len() == 0 {
					cur.WriteString("- ")
				}
			case "t":
				inText = true
			case "tab":
				cur.WriteString(" ")
			case "br", "cr":
				cur.WriteString("\n")
			case "tc":
				cell++
			case "tr":
				row = nil
			}
		case xml.CharData:
			if inText && inPara {
				cur.Write(t)
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				inPara = false
				text := strings.TrimSpace(cur.String())
				if text == "" || text == "-" {
					continue
				}
				if cell > 0 {
					row = append(row, text)
					continue
				}
				kind := "p"
				if m := headingStyle.FindStringSubmatch(strings.ReplaceAll(style, " ", "")); m != nil {
					switch {
					case m[3] != "" || m[2] == "1":
						kind = "h1"
					case m[2] == "2":
						kind = "h2"
					default:
						kind = "h3"
					}
				}
				out = append(out, Block{Kind: kind, Text: text})
			case "tc":
				cell--
			case "tr":
				if len(row) > 0 && cell == 0 {
					out = append(out, Block{Kind: "p", Text: strings.Join(row, " | ")})
				}
				row = nil
			}
		}
	}
	return out, nil
}

// ---------- HTML ----------

var skipTags = map[string]bool{"script": true, "style": true, "noscript": true, "nav": true, "header": true, "footer": true,
	"aside": true, "form": true, "svg": true, "template": true, "iframe": true, "button": true, "select": true}
var blockTags = map[string]bool{"p": true, "div": true, "li": true, "tr": true, "section": true, "article": true, "main": true,
	"pre": true, "blockquote": true, "dd": true, "dt": true, "figcaption": true, "table": true, "ul": true, "ol": true, "br": true,
	"h4": true, "h5": true, "h6": true, "summary": true, "details": true, "caption": true}

func extractHTML(data []byte) ([]Block, string, error) {
	root, err := html.Parse(bytes.NewReader(data))
	if err != nil {
		return nil, "", fmt.Errorf("the web page could not be read: %w", err)
	}
	var title string
	var find func(n *html.Node, tag string) *html.Node
	find = func(n *html.Node, tag string) *html.Node {
		if n.Type == html.ElementNode && n.Data == tag {
			return n
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if f := find(c, tag); f != nil {
				return f
			}
		}
		return nil
	}
	if t := find(root, "title"); t != nil && t.FirstChild != nil {
		title = t.FirstChild.Data
	}
	body := root
	for _, tag := range []string{"main", "article", "body"} {
		if n := find(root, tag); n != nil {
			body = n
			break
		}
	}
	var out []Block
	var cur strings.Builder
	flush := func() {
		if t := strings.TrimSpace(cur.String()); t != "" {
			out = append(out, Block{Kind: "p", Text: t})
		}
		cur.Reset()
	}
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		switch n.Type {
		case html.TextNode:
			cur.WriteString(n.Data)
			return
		case html.ElementNode:
			if skipTags[n.Data] {
				return
			}
			for _, a := range n.Attr {
				if (a.Key == "hidden") || (a.Key == "aria-hidden" && a.Val == "true") {
					return
				}
			}
			switch n.Data {
			case "h1", "h2", "h3":
				flush()
				var hb strings.Builder
				var text func(*html.Node)
				text = func(m *html.Node) {
					if m.Type == html.TextNode {
						hb.WriteString(m.Data)
					}
					for c := m.FirstChild; c != nil; c = c.NextSibling {
						text(c)
					}
				}
				text(n)
				if h := strings.TrimSpace(hb.String()); h != "" {
					out = append(out, Block{Kind: n.Data, Text: h})
				}
				return
			case "td", "th":
				cur.WriteString(" | ")
			case "li":
				flush()
				cur.WriteString("- ")
			}
			if blockTags[n.Data] {
				flush()
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if n.Type == html.ElementNode && blockTags[n.Data] {
			flush()
		}
	}
	walk(body)
	flush()
	for i := range out {
		out[i].Text = strings.TrimSpace(strings.Trim(strings.TrimSpace(out[i].Text), "|"))
	}
	if title == "" {
		for _, b := range out {
			if b.Kind == "h1" {
				title = b.Text
				break
			}
		}
	}
	return out, title, nil
}
