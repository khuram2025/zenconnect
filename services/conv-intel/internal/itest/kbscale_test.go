package itest

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestKnowledgeAtScale times knowledge search over a large synthetic knowledge base (KB_SCALE sections,
// KB_SCALE_DIMS embedding size, default 1536 like common hosted models) next to a small second company.
// It is skipped unless KB_SCALE is set (make test-kb-scale); CI runs the search tests at normal size.
// Limits: the slowest of six runs of every search under KB_SCALE_LIMIT_MS (default 500 ms), and the
// embedding shortlist (migration 119) keeps at least 80% of the top 5 of a search that scores every section.
func TestKnowledgeAtScale(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("KB_SCALE"))
	if n <= 0 {
		t.Skip("KB_SCALE not set")
	}
	dims, _ := strconv.Atoi(os.Getenv("KB_SCALE_DIMS"))
	if dims <= 0 {
		dims = 1536
	}
	limitMs := 500.0
	if v, err := strconv.ParseFloat(os.Getenv("KB_SCALE_LIMIT_MS"), 64); err == nil && v > 0 {
		limitMs = v
	}
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	big := seedTenant(t, ctx, admin, "kbscale-big")
	small := seedTenant(t, ctx, admin, "kbscale-small")
	emb := kbtext.HashEmbedder{Dims: dims}

	// Vocabulary: made-up words with a Zipf-like spread (a few very common, most rare), plus real
	// support words so questions read naturally.
	rng := rand.New(rand.NewSource(7))
	syl := []string{"ka", "lo", "mi", "ne", "ra", "su", "ti", "vo", "ze", "pa", "do", "gu", "re", "sa", "mo", "li"}
	var vocab []string
	for len(vocab) < 20000 {
		w := ""
		for k := 2 + rng.Intn(3); k > 0; k-- {
			w += syl[rng.Intn(len(syl))]
		}
		vocab = append(vocab, w)
	}
	// real words at ranks from fairly common (in about one section in five) to rare
	for i, w := range []string{"account", "payment", "refund", "invoice", "password", "delivery", "billing", "upgrade",
		"cancel", "address", "router", "transfer", "warranty", "contract", "roaming", "voicemail"} {
		vocab[60+i*i*40] = w
	}
	zipf := rand.NewZipf(rng, 1.1, 2, uint64(len(vocab)-1))
	sentence := func(words int) string {
		var b strings.Builder
		for i := 0; i < words; i++ {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(vocab[zipf.Uint64()])
		}
		return b.String()
	}

	seed := func(tid string, sections int) time.Duration {
		started := time.Now()
		var coll string
		if err := admin.QueryRow(ctx, `INSERT INTO kb_collections (tenant_id, name, is_default) VALUES ($1, 'Help centre', true) RETURNING id::text`,
			tid).Scan(&coll); err != nil {
			t.Fatal(err)
		}
		perDoc := 20
		docs := (sections + perDoc - 1) / perDoc
		var docIDs []string
		rows, err := admin.Query(ctx, `INSERT INTO kb_documents (tenant_id, collection_id, title, source_kind, format, status, index_status,
		      chunk_count, embedding_model, published_at, published_by)
		    SELECT $1, $2, 'Article ' || g, 'text', 'text', 'published', 'ready', $3, $4, now(), 'kbscale'
		      FROM generate_series(1, $5) g RETURNING id::text`, tid, coll, perDoc, emb.Model(), docs)
		if err != nil {
			t.Fatal(err)
		}
		if docIDs, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			t.Fatal(err)
		}
		const batch = 500
		for from := 0; from < sections; from += batch {
			var texts, heads []string
			for i := from; i < from+batch && i < sections; i++ {
				heads = append(heads, sentence(3))
				texts = append(texts, sentence(120+rng.Intn(80)))
			}
			vecs, err := emb.Embed(ctx, texts, kbtext.ForDocument)
			if err != nil {
				t.Fatal(err)
			}
			src := make([][]any, len(texts))
			for k := range texts {
				i := from + k
				d := docIDs[i/perDoc]
				src[k] = []any{tid, d, i % perDoc, heads[k], "Article " + strconv.Itoa(i/perDoc+1) + " > " + heads[k], texts[k], "en", vecs[k], emb.Model()}
			}
			if _, err := admin.CopyFrom(ctx, pgx.Identifier{"kb_chunks"},
				[]string{"tenant_id", "document_id", "ord", "heading", "context", "content", "lang", "embedding", "embedding_model"},
				pgx.CopyFromRows(src)); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := admin.Exec(ctx, `ANALYZE kb_chunks; ANALYZE kb_documents`); err != nil {
			t.Fatal(err)
		}
		return time.Since(started)
	}
	took := seed(big.id, n)
	seed(small.id, 200)
	t.Logf("seeded %d sections (%d dims) in %s", n, dims, took.Round(time.Second))

	st, err := store.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Pool.Close()
	st.Embedder = emb

	questions := []struct{ name, text string }{
		{"common words", "how do I get a refund for my account payment"},
		{"rare word", "voicemail roaming contract"},
		{"misspelt", "pasword reeset invoce"},
		{"made-up terms", vocab[5000] + " " + vocab[12000] + " " + vocab[300]},
		{"one word", "warranty"},
	}
	worst := 0.0
	var same, compared int
	for _, q := range questions {
		// the shortlisted embedding search against the exact one (every section scored)
		ids := func(hs []store.SearchHit) []string {
			var out []string
			for _, h := range hs {
				out = append(out, h.DocumentID)
			}
			return out
		}
		short, err := st.KBSearch(ctx, big.id, store.KBQuery{Text: q.text, Limit: 5, Audience: "copilot"})
		if err != nil {
			t.Fatal(err)
		}
		keep := store.MeaningShortlist
		store.MeaningShortlist = n + 1000
		exact, err := st.KBSearch(ctx, big.id, store.KBQuery{Text: q.text, Limit: 5, Audience: "copilot"})
		store.MeaningShortlist = keep
		if err != nil {
			t.Fatal(err)
		}
		in := map[string]bool{}
		for _, id := range ids(exact) {
			in[id] = true
		}
		for _, id := range ids(short) {
			if in[id] {
				same++
			}
		}
		compared += len(exact)

		var lat []float64
		var hits int
		for i := 0; i < 7; i++ {
			s := time.Now()
			res, err := st.KBSearch(ctx, big.id, store.KBQuery{Text: q.text, Limit: 5, Audience: "copilot"})
			if err != nil {
				t.Fatal(err)
			}
			lat = append(lat, float64(time.Since(s).Microseconds())/1000)
			hits = len(res)
		}
		lat = lat[1:] // first run warms the cache
		sort.Float64s(lat)
		p50, p95 := lat[len(lat)/2], lat[len(lat)-1]
		if p95 > worst {
			worst = p95
		}
		t.Logf("%-14s %d hits  p50 %6.1f ms  max %6.1f ms", q.name, hits, p50, p95)
	}
	// the small company is not slowed down by the big one
	s := time.Now()
	if _, err := st.KBSearch(ctx, small.id, store.KBQuery{Text: "refund invoice", Limit: 5, Audience: "copilot"}); err != nil {
		t.Fatal(err)
	}
	smallMs := float64(time.Since(s).Microseconds()) / 1000
	t.Logf("small company  %6.1f ms", smallMs)
	overlap := 1.0
	if compared > 0 {
		overlap = float64(same) / float64(compared)
	}
	t.Logf("top 5 with the embedding shortlist (%d) vs every section scored: %.0f%% the same", store.MeaningShortlist, overlap*100)
	if overlap < 0.8 {
		t.Errorf("shortlist changes too many results: %.0f%% the same", overlap*100)
	}
	if out := os.Getenv("KB_SCALE_OUT"); out != "" {
		_ = os.WriteFile(out, []byte(fmt.Sprintf("sections=%d dims=%d worst_ms=%.1f small_ms=%.1f same_top5=%.2f\n", n, dims, worst, smallMs, overlap)), 0o644)
	}
	if worst > limitMs {
		t.Errorf("slowest search %.0f ms over the %.0f ms limit", worst, limitMs)
	}
}
