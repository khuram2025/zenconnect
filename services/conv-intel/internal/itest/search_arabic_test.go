package itest

import (
	"context"
	"net/url"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// Transcript search finds Arabic words whatever their spelling (build plan P5-10, migration 101): hamza
// forms, ta marbuta typed as ha, diacritics, tatweel, the article after a preposition, Arabic-Indic digits.
func TestTranscriptSearchArabic(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	e := start(t, a.id, db.AppURL, t.TempDir())
	sup := e.token(a.id, "sup-a", "supervisor")
	supB := e.token(b.id, "sup-b", "supervisor")
	lines := []string{
		"عندي مشكلة بالفاتوره من الشهر الماضي", // 1: article after ب, final ha
		"تأخّر التوصيل ثلاثة أيام",             // 2: shadda, hamza
		"الطلـــب رقم ٤٥٦ لم يصل",              // 3: tatweel, Arabic-Indic digits
		"I need a copy of my invoices please",  // 4: English plural
	}
	for i, l := range lines {
		if _, err := admin.Exec(ctx, `
			WITH c AS (INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, language)
			           VALUES ($1, 'ar-search-' || $2::int, 'ended', now() - interval '1 hour', now(), 'ar') RETURNING tenant_id, id)
			INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
			SELECT tenant_id, id, 1, 'customer', $3, 0, 3000 FROM c`, a.id, i+1, l); err != nil {
			t.Fatal(err)
		}
	}
	search := func(tok, tid, q string) []string {
		t.Helper()
		code, res := e.do("GET", "/api/v1/tenants/"+tid+"/transcripts/search?q="+url.QueryEscape(q), tok, nil)
		if code != 200 {
			t.Fatalf("%q: %d %v", q, code, res)
		}
		var ids []string
		for _, it := range res["items"].([]any) {
			ids = append(ids, it.(map[string]any)["call_id"].(string))
		}
		return ids
	}
	for _, c := range []struct{ q, want string }{
		{"الفاتورة", "ar-search-1"},
		{"فاتوره", "ar-search-1"},
		{"تاخر", "ar-search-2"},
		{"التوصيل", "ar-search-2"},
		{"الطلب 456", "ar-search-3"},
		{"طلب ٤٥٦", "ar-search-3"},
		{"invoice", "ar-search-4"},
	} {
		got := search(sup, a.id, c.q)
		if len(got) != 1 || got[0] != c.want {
			t.Errorf("%q: want [%s], got %v", c.q, c.want, got)
		}
	}
	// The highlighted line is the transcript as spoken, not the normalised text.
	_, res := e.do("GET", "/api/v1/tenants/"+a.id+"/transcripts/search?q="+url.QueryEscape("التوصيل"), sup, nil)
	sn := res["items"].([]any)[0].(map[string]any)["snippets"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(sn, "تأخّر") || !strings.Contains(sn, "«") {
		t.Errorf("snippet %q", sn)
	}
	if got := search(supB, b.id, "الفاتورة"); len(got) != 0 {
		t.Errorf("another company found %v", got)
	}
}
