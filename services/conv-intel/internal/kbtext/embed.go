package kbtext

import (
	"context"
	"hash/fnv"
	"math"
	"strings"
)

// Purpose tells an embedding model whether it embeds a stored section or a question (models such as
// E5 or BGE-M3 want different prefixes for the two).
type Purpose int

const (
	ForDocument Purpose = iota
	ForQuery
)

// Embedder turns text into vectors. The real multilingual model (Arabic and English) is an open owner
// decision; when it is chosen it should be reached through services/ai-gateway (ADR 0003: model calls
// go through the gateway) behind this interface. Vectors are stored with Model(), and the indexer
// re-embeds every section when the model changes.
type Embedder interface {
	Model() string
	Embed(ctx context.Context, texts []string, p Purpose) ([][]float32, error)
}

// HashEmbedder is the deterministic mock: a hashed bag of light-stemmed words plus character
// trigrams, L2-normalised. It needs no model and no network, gives the same vector for the same text
// on every machine, and matches spelling variants and word forms. It does not understand meaning
// (synonyms or a question in one language against an article in the other); search quality figures
// measured with it are a floor for the real model, not a forecast.
type HashEmbedder struct{ Dims int }

// Model names the mock with its size, so a change of size re-embeds.
func (h HashEmbedder) Model() string { return "mock-hash-v1-" + itoa(h.dims()) }

func (h HashEmbedder) dims() int {
	if h.Dims < 8 {
		return 256
	}
	return h.Dims
}

// Embed implements Embedder.
func (h HashEmbedder) Embed(ctx context.Context, texts []string, _ Purpose) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i, t := range texts {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		out[i] = h.vector(t)
	}
	return out, nil
}

func (h HashEmbedder) vector(t string) []float32 {
	d := h.dims()
	v := make([]float64, d)
	tf := map[string]float64{}
	for _, w := range Words(Normalize(t)) {
		if stop[w] {
			continue
		}
		s := Stem(w)
		if s == "" {
			continue
		}
		tf["w:"+s]++
		if sk := skeleton(s); sk != "" && sk != s {
			tf["r:"+sk] += 0.7
		}
		g := []rune(" " + s + " ")
		for i := 0; i+3 <= len(g); i++ {
			tf["g:"+string(g[i:i+3])] += 0.35
		}
	}
	for f, n := range tf {
		hv := fnv.New64a()
		_, _ = hv.Write([]byte(f))
		x := hv.Sum64()
		sign := 1.0
		if x>>63 == 1 {
			sign = -1
		}
		v[int(x%uint64(d))] += sign * (1 + math.Log(1+n))
	}
	var norm float64
	for _, x := range v {
		norm += x * x
	}
	out := make([]float32, d)
	if norm == 0 {
		return out
	}
	norm = math.Sqrt(norm)
	for i, x := range v {
		out[i] = float32(x / norm)
	}
	return out
}

// Stem is a light stemmer for the mock embedder: common English suffixes, and the Arabic article
// and the commonest suffixes. (Full-text search uses PostgreSQL's Snowball stemmers instead.)
func Stem(w string) string {
	r := []rune(w)
	if len(r) == 0 {
		return ""
	}
	if isArabicLetter(r[0]) {
		if len(r) > 4 && r[0] == 'ا' && r[1] == 'ل' {
			r = r[2:]
		}
		for _, suf := range []string{"ات", "ون", "ين", "ها", "هم", "كم", "نا", "ة", "ي", "ه"} {
			sr := []rune(suf)
			if len(r)-len(sr) >= 3 && string(r[len(r)-len(sr):]) == suf {
				r = r[:len(r)-len(sr)]
				break
			}
		}
		return string(r)
	}
	s := w
	for _, suf := range []string{"ations", "ation", "ings", "ing", "ies", "ied", "edly", "ed", "es", "ly", "s"} {
		if len(s)-len(suf) >= 3 && strings.HasSuffix(s, suf) {
			s = s[:len(s)-len(suf)]
			if suf == "ies" || suf == "ied" {
				s += "y"
			}
			break
		}
	}
	return s
}

// skeleton reduces an Arabic word to its consonants after the common verb and noun prefixes
// (أ ي ت ن است م), so ارجع / يرجع / إرجاع / استرجاع / مرتجع meet. English words have none.
func skeleton(w string) string {
	r := []rune(w)
	if len(r) == 0 || !isArabicLetter(r[0]) {
		return ""
	}
	for _, p := range []string{"است", "ا", "ي", "ت", "ن", "م"} {
		pr := []rune(p)
		if len(r)-len(pr) >= 3 && string(r[:len(pr)]) == p {
			r = r[len(pr):]
			break
		}
	}
	var out []rune
	for i, c := range r {
		if i > 0 && (c == 'ا' || c == 'و' || c == 'ي' || c == 'ة') {
			continue
		}
		out = append(out, c)
	}
	if len(out) < 3 {
		return ""
	}
	return string(out)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
