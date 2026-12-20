package itest

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestLiveTranslation (build plan P2-10): each Arabic customer line gets its English translation and each English
// agent line its Arabic one, within 1.5 s, stored on the segment and published as segment_translated; lines
// already in the reader's language are left alone; a translation later than the budget is dropped; the offline
// mock and the company switch say why there is none.
func TestLiveTranslation(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme") // the "real" model
	b := seedTenant(t, ctx, admin, "beta") // the offline mock
	e := start(t, a.id, db.AppURL, t.TempDir())

	translated := func(tid string, wait time.Duration) []map[string]any {
		var out []map[string]any
		deadline := time.After(wait)
		for {
			select {
			case m := <-e.events:
				var env events.Envelope
				_ = json.Unmarshal(m.Data, &env)
				if strings.HasPrefix(m.Subject, "zc."+tid+".") && env.Type == "zc.insight.segment_translated" {
					var d map[string]any
					_ = json.Unmarshal(env.Data, &d)
					out = append(out, d)
				}
			case <-deadline:
				return out
			}
		}
	}
	say := func(tid, callID, speaker, text, lang string, i int) {
		t.Helper()
		body := map[string]any{"speaker": speaker, "text": text, "start_ms": i * 4000, "end_ms": i*4000 + 3000,
			"conversation": map[string]any{"channel": "voice", "agent_extension": "1001", "queue_id": "support"}}
		if lang != "" {
			body["lang"] = lang
		}
		if code, out := e.do("POST", "/api/v1/tenants/"+tid+"/conversations/"+callID+"/segments", e.token(tid, "service:pbx", "tenant_admin"), body); code != 201 {
			t.Fatalf("segment: %d %v", code, out)
		}
	}
	state := func(tid, callID string) string {
		_, d := e.do("GET", "/api/v1/tenants/"+tid+"/conversations/"+callID+"/detected", e.token(tid, "sup-"+tid[:4], "supervisor"), nil)
		s, _ := d["translation"].(string)
		return s
	}

	t.Run("Arabic customer to English, English agent to Arabic, within 1.5 s", func(t *testing.T) {
		call := "tr-a-1"
		t0 := time.Now()
		say(a.id, call, "customer", "الانترنت عندي يقطع من الصبح، رقم الطلب ORD-12345", "ar", 0)
		got := translated(a.id, 1500*time.Millisecond)
		if len(got) != 1 || got[0]["target_lang"] != "en" || got[0]["lang"] != "ar" ||
			got[0]["translation"] != "My internet has been dropping since the morning, order number ORD-12345" {
			t.Fatalf("customer line: %v", got)
		}
		t.Logf("customer translation %v ms after the segment (wall %v)", got[0]["translation_ms"], time.Since(t0))
		say(a.id, call, "agent", "I'm sorry about that, let me check your line now.", "en", 1)
		say(a.id, call, "customer", "Okay thank you so much", "en", 2) // the customer switched to English: nothing to translate
		got = translated(a.id, 1500*time.Millisecond)
		if len(got) != 1 || got[0]["speaker"] != "agent" || got[0]["target_lang"] != "ar" || got[0]["translation"] != "أنا آسف على ذلك، دعني أفحص خطك الآن." {
			t.Fatalf("agent line: %v", got)
		}
		if ms, _ := got[0]["translation_ms"].(float64); ms > 1500 {
			t.Fatalf("too slow: %v ms", ms)
		}
		code, conv := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+call, e.token(a.id, "sup", "supervisor"), nil)
		segs, _ := conv["segments"].([]any)
		if code != 200 || len(segs) != 3 {
			t.Fatalf("conversation: %d %v", code, conv)
		}
		s1, s2, s3 := segs[0].(map[string]any), segs[1].(map[string]any), segs[2].(map[string]any)
		if s1["translation_lang"] != "en" || !strings.HasPrefix(s1["translation"].(string), "My internet") || s2["translation_lang"] != "ar" || s3["translation"] != nil {
			t.Fatalf("stored: %v | %v | %v", s1, s2, s3)
		}
		if st := state(a.id, call); st != "on" {
			t.Fatalf("state %q", st)
		}
	})

	t.Run("a translation later than the budget is dropped", func(t *testing.T) {
		say(a.id, "tr-a-2", "customer", "مرحبا SLOW", "ar", 0)
		if got := translated(a.id, 2500*time.Millisecond); len(got) != 0 {
			t.Fatalf("late translation published: %v", got)
		}
		var n int
		_ = admin.QueryRow(ctx, `SELECT count(*) FROM insight_segments s JOIN insight_conversations c ON c.id = s.conversation_id
			WHERE c.call_id = 'tr-a-2' AND s.translation IS NOT NULL`).Scan(&n)
		if n != 0 {
			t.Fatalf("late translation stored")
		}
	})

	t.Run("offline mock: no translation, the agent is told why", func(t *testing.T) {
		say(b.id, "tr-b-1", "customer", "الانترنت عندي يقطع من الصبح", "ar", 0)
		if got := translated(b.id, 1200*time.Millisecond); len(got) != 0 {
			t.Fatalf("mock translated: %v", got)
		}
		if st := state(b.id, "tr-b-1"); st != "no_model" {
			t.Fatalf("state %q", st)
		}
	})

	t.Run("the company switch turns it off", func(t *testing.T) {
		adm := e.token(a.id, "admin-acme", "tenant_admin")
		_, cur := e.do("GET", "/api/v1/tenants/"+a.id+"/settings", adm, nil)
		cur["live_translation"] = false
		if code, out := e.do("PUT", "/api/v1/tenants/"+a.id+"/settings", adm, cur); code != 200 {
			t.Fatalf("settings: %d %v", code, out)
		}
		say(a.id, "tr-a-3", "customer", "الانترنت عندي يقطع من الصبح، رقم الطلب ORD-12345", "ar", 0)
		if got := translated(a.id, 1200*time.Millisecond); len(got) != 0 {
			t.Fatalf("translated while off: %v", got)
		}
		if st := state(a.id, "tr-a-3"); st != "off" {
			t.Fatalf("state %q", st)
		}
		cur["translate_to"] = "english"
		if code, _ := e.do("PUT", "/api/v1/tenants/"+a.id+"/settings", adm, cur); code != 422 {
			t.Fatalf("bad translate_to accepted: %d", code)
		}
	})
}
