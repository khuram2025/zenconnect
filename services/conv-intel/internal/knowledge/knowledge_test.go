package knowledge

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge/kbtest"
)

func sample() (string, []kbtest.Block) {
	return kbtest.ParseMarkdown(`# Returning a product

## Return window
Unused items in their original box can be returned within 15 days of delivery for a full refund. Opened items can be returned within the same 15 days only if they are faulty.

## How to start a return
Customers start a return from Orders in their account. Large appliances are collected from home at no charge.`)
}

func kinds(bs []Block) string {
	var k []string
	for _, b := range bs {
		k = append(k, b.Kind)
	}
	return strings.Join(k, ",")
}

func TestExtractFormats(t *testing.T) {
	title, blocks := sample()
	for _, tc := range []struct {
		name, file, ct string
		data           []byte
		format         string
		kinds          string
	}{
		{"docx", "returns.docx", "application/octet-stream", kbtest.DOCX(title, blocks), FormatDOCX, "h1,h2,p,h2,p,p"},
		{"html", "returns.html", "", kbtest.HTML(title, blocks), FormatHTML, "h1,h2,p,h2,p"},
		{"pdf", "returns.pdf", "application/pdf", kbtest.PDF(title, blocks), FormatPDF, ""},
		{"markdown", "returns.md", "", []byte("# Returning a product\n\n## Return window\nUnused items can be returned.\n\n- one\n- two\n"), FormatMarkdown, "h1,h2,p,p"},
		{"text", "", "text/plain", []byte("First paragraph line one\nline two.\n\nSecond paragraph."), FormatText, "p,p"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, err := DetectFormat(tc.file, tc.ct, tc.data)
			if err != nil || f != tc.format {
				t.Fatalf("format %q %v, want %q", f, err, tc.format)
			}
			got, gotTitle, err := Extract(f, tc.data)
			if err != nil {
				t.Fatal(err)
			}
			if tc.kinds != "" && kinds(got) != tc.kinds {
				t.Fatalf("blocks %s: %+v", kinds(got), got)
			}
			all := ""
			for _, b := range got {
				all += b.Text + "\n"
			}
			for _, want := range []string{"Return window", "within 15 days of delivery for a full refund", "collected from home"} {
				if tc.name != "markdown" && tc.name != "text" && !strings.Contains(all, want) {
					t.Errorf("missing %q in\n%s", want, all)
				}
			}
			if strings.Contains(all, "ignore me") || strings.Contains(all, "navigation") || strings.Contains(all, "footer") {
				t.Errorf("page furniture kept:\n%s", all)
			}
			if tc.name == "docx" && !strings.Contains(all, "Reference | KB-TABLE") {
				t.Errorf("table row missing:\n%s", all)
			}
			if tc.name == "pdf" || tc.name == "docx" || tc.name == "html" {
				if gotTitle != "Returning a product" {
					t.Errorf("title %q", gotTitle)
				}
			}
			if tc.name == "pdf" && got[0].Page != 1 {
				t.Errorf("page %d", got[0].Page)
			}
		})
	}
	if _, err := DetectFormat("old.doc", "", []byte{0xD0, 0xCF, 0x11, 0xE0, 1, 2}); err == nil || !strings.Contains(err.Error(), ".docx") {
		t.Errorf("old .doc: %v", err)
	}
	if _, err := DetectFormat("x.bin", "", []byte{0xff, 0xfe, 0x00, 0x81}); !errors.Is(err, ErrUnsupported) {
		t.Errorf("binary: %v", err)
	}
	if _, _, err := Extract(FormatPDF, []byte("%PDF-1.4 broken")); err == nil {
		t.Error("broken pdf accepted")
	}
	if _, _, err := Extract(FormatText, []byte("   \n\n  ")); !errors.Is(err, ErrNoText) {
		t.Errorf("empty: %v", err)
	}
}

func TestArabicHTMLAndPresentationForms(t *testing.T) {
	page := []byte(`<html><head><title>الضمان</title></head><body><main><h1>الضمان</h1><p>جميع المنتجات عليها ضمان لمدة سنة.</p>` +
		`<p>ﺍﻟﻀﻤﺎﻥ</p></main></body></html>`) // second paragraph in presentation forms, as some PDFs/pages carry it
	blocks, title, err := Extract(FormatHTML, page)
	if err != nil || title != "الضمان" || len(blocks) != 3 {
		t.Fatalf("%v %q %+v", err, title, blocks)
	}
	if blocks[2].Text != "الضمان" {
		t.Fatalf("presentation forms not normalised: %q", blocks[2].Text)
	}
}

func TestSplit(t *testing.T) {
	long := strings.Repeat("Refunds go back to the card within seven working days. ", 60)
	blocks := []Block{{Kind: "h1", Text: "Refunds"}, {Kind: "p", Text: "Intro."}, {Kind: "h2", Text: "Cards"}, {Kind: "p", Text: long, Page: 2},
		{Kind: "h2", Text: "Cash"}, {Kind: "h3", Text: "COD"}, {Kind: "p", Text: "Bank transfer within 7 days."}}
	secs := Split("Refunds", blocks)
	if len(secs) < 4 {
		t.Fatalf("%d sections", len(secs))
	}
	if secs[0].Heading != "" || secs[0].Context != "Refunds" || secs[0].Content != "Intro." {
		t.Errorf("first %+v", secs[0])
	}
	if secs[1].Heading != "Cards" || secs[1].Context != "Refunds › Cards" || secs[1].Page != 2 {
		t.Errorf("second %+v", secs[1])
	}
	for _, s := range secs {
		if n := len([]rune(s.Content)); n > MaxChars {
			t.Errorf("section of %d chars", n)
		}
	}
	// a section closed for size passes its last sentence on
	if !strings.HasPrefix(secs[2].Content, "Refunds go back") || secs[2].Heading != "Cards" {
		t.Errorf("overlap %+v", secs[2])
	}
	last := secs[len(secs)-1]
	if last.Heading != "Cash › COD" || last.Content != "Bank transfer within 7 days." || last.Lang != "en" {
		t.Errorf("last %+v", last)
	}
	for i, s := range secs {
		if s.Ord != i {
			t.Errorf("ord %d at %d", s.Ord, i)
		}
	}
}

func TestFetchPolicy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/page", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, "<html><head><title>Help</title></head><body><p>Hello</p></body></html>")
	}))
	defer srv.Close()
	ctx := context.Background()
	// loopback is refused by default, whatever the port
	if _, _, _, err := Fetch(ctx, srv.URL+"/page", FetchPolicy{}); err == nil {
		t.Fatal("loopback fetched without permission")
	}
	for _, u := range []string{"file:///etc/passwd", "ftp://example.com/x", "http://user:pw@example.com/", "http://example.com:22/", "javascript:alert(1)"} {
		if _, _, _, err := Fetch(ctx, u, FetchPolicy{}); err == nil {
			t.Errorf("%s fetched", u)
		}
	}
	data, ct, final, err := Fetch(ctx, srv.URL+"/redirect", FetchPolicy{AllowPrivate: true})
	if err != nil || !strings.Contains(string(data), "Hello") || !strings.HasPrefix(ct, "text/html") || !strings.HasSuffix(final, "/page") {
		t.Fatalf("%v %q %q", err, ct, final)
	}
	if _, _, _, err := Fetch(ctx, srv.URL+"/page", FetchPolicy{AllowPrivate: true, MaxBytes: 10}); err == nil {
		t.Error("size limit not applied")
	}
	p := FetchPolicy{AllowHosts: []string{"help.example.com", ".intra.example"}}
	for host, want := range map[string]bool{"help.example.com": true, "HELP.example.com.": true, "x.intra.example": true, "intra.example": true,
		"evil.example.com": false, "notintra.example": false} {
		if got := p.hostAllowed(host); got != want {
			t.Errorf("%s: %v", host, got)
		}
	}
}
