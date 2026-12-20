package kbtext

import (
	"context"
	"math"
	"slices"
	"testing"
)

func TestNormalize(t *testing.T) {
	cases := map[string]string{
		"Refund POLICY":       "refund policy",
		"أريد إرجاع":          "اريد ارجاع",
		"مستشفى":              "مستشفي",
		"مؤسسة":               "موسسة",
		"الفاتوره":            "الفاتورة",
		"وبالفاتورة":          "الفاتورة",
		"والطلب":              "الطلب",
		"للطلب":               "الطلب",
		"مَرْحَبًا":           "مرحبا",
		"شـــكرا":             "شكرا",
		"٤٠٠٠ درهم":           "4000 درهم",
		"۱۲":                  "12",
		"ﻻ":                   "لا", // presentation form from a PDF
		"plain words, kept 1": "plain words, kept 1",
	}
	for in, want := range cases {
		if got := Normalize(in); got != want {
			t.Errorf("Normalize(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestTerms(t *testing.T) {
	got := Terms("How do I return the TV I bought?")
	if !slices.Equal(got, []string{"return", "bought"}) {
		t.Errorf("english terms %q", got)
	}
	ar := Terms("كيف أرجع التلفزيون اللي اشتريته؟")
	if len(ar) == 0 || slices.Contains(ar, "كيف") || slices.Contains(ar, "اللي") {
		t.Errorf("arabic terms %q", ar)
	}
	if len(Terms(" ? the a ")) != 0 {
		t.Error("only stop words should give no terms")
	}
	long := ""
	for range 40 {
		long += "word" + string(rune('a'+len(long)%26)) + " "
	}
	if n := len(Terms(long)); n > 16 {
		t.Errorf("terms not capped: %d", n)
	}
}

func TestDetectLang(t *testing.T) {
	for in, want := range map[string]string{
		"Where is my order?":               "en",
		"وين طلبي؟":                        "ar",
		"طلبي رقم NW-1234 ما وصل to Dubai": "mul",
		"": "en",
	} {
		if got := DetectLang(in); got != want {
			t.Errorf("DetectLang(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHashEmbedder(t *testing.T) {
	h := HashEmbedder{}
	if h.Model() != "mock-hash-v1-256" {
		t.Fatalf("model %q", h.Model())
	}
	texts := []string{"refund to my card", "refund to my card", "استرجاع المبلغ", "opening hours of the store", ""}
	a, err := h.Embed(context.Background(), texts, ForDocument)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := h.Embed(context.Background(), texts, ForQuery)
	if len(a) != len(texts) {
		t.Fatalf("%d vectors", len(a))
	}
	for i, v := range a {
		if len(v) != 256 {
			t.Fatalf("vector %d has %d dims", i, len(v))
		}
		if !slices.Equal(v, b[i]) {
			t.Errorf("vector %d is not deterministic", i)
		}
		if texts[i] != "" {
			if n := vlen(v); math.Abs(n-1) > 1e-4 {
				t.Errorf("vector %d length %f", i, n)
			}
		}
	}
	if cos(a[0], a[1]) < 0.999 {
		t.Error("same text, different vectors")
	}
	refunds, _ := h.Embed(context.Background(), []string{"refunds to cards"}, ForQuery)
	if cos(a[0], refunds[0]) <= cos(a[0], a[3]) {
		t.Error("related text should be closer than unrelated text")
	}
	small := HashEmbedder{Dims: 64}
	v, _ := small.Embed(context.Background(), []string{"x y z"}, ForQuery)
	if small.Model() != "mock-hash-v1-64" || len(v[0]) != 64 {
		t.Errorf("dims option: %s %d", small.Model(), len(v[0]))
	}
}

func vlen(v []float32) float64 {
	var s float64
	for _, x := range v {
		s += float64(x) * float64(x)
	}
	return math.Sqrt(s)
}

func cos(a, b []float32) float64 {
	var s float64
	for i := range a {
		s += float64(a[i]) * float64(b[i])
	}
	return s
}
