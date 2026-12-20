package itest

import (
	"context"
	"fmt"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestQualityCoverage covers build plan P2-13 on the real schema: every ended conversation with a
// transcript is scored after the call (with the starter scorecard the company gets when it has none),
// coverage says how many and how fast and gives a reason for each one that was not, agreement compares
// the AI's score with the score after a person's review, and the customer's mood comes from the
// customer's words only.
func TestQualityCoverage(t *testing.T) {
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
	svc := e.token(a.id, "service:channels")
	supA := e.token(a.id, "sup-a", "supervisor")
	supB := e.token(b.id, "sup-b", "supervisor")
	agentA := e.token(a.id, a.users["1001"], "agent")
	base := "/api/v1/tenants/" + a.id

	// Three conversations with transcripts: two in English, one in Arabic. In the second, the agent uses
	// angry words while the customer is pleased: the mood must stay positive.
	type line struct{ speaker, text, lang string }
	convs := map[string][]line{
		"q-en-1": {{"agent", "Thanks for calling, my name is Sara. How can I help?", "en"},
			{"customer", "My delivery is late again and I'm annoyed", "en"},
			{"agent", "I'm sorry. I will book a new delivery for tomorrow morning between 9 and 11.", "en"},
			{"customer", "ok thank you", "en"}},
		"q-en-2": {{"agent", "This is terrible, awful, the worst system, I hate it. How can I help?", "en"},
			{"customer", "Thank you so much, the new router works great, I'm very happy", "en"},
			{"agent", "Awful paperwork, terrible. Anything else?", "en"},
			{"customer", "No, that's perfect, thanks a lot", "en"}},
		"q-ar-1": {{"agent", "السلام عليكم معك سارة كيف اقدر اساعدك", "ar"},
			{"customer", "ابغى نسخة من الفاتورة", "ar"},
			{"agent", "تم ارسال الفاتورة على بريدك الحين", "ar"},
			{"customer", "شكرا جزيلا", "ar"}},
	}
	for callID, lines := range convs {
		for i, l := range lines {
			body := map[string]any{"speaker": l.speaker, "text": l.text, "lang": l.lang, "start_ms": i * 3000, "end_ms": i*3000 + 2500}
			if i == 0 {
				body["conversation"] = map[string]any{"channel": "chat", "agent_extension": "1001", "queue_id": "support"}
			}
			if code, out := e.do("POST", base+"/conversations/"+callID+"/segments", svc, body); code != 201 {
				t.Fatalf("segment %s %d %+v", callID, code, out)
			}
		}
		if code, _ := e.do("POST", base+"/conversations/"+callID+"/end", svc, nil); code != 204 {
			t.Fatalf("end %s %d", callID, code)
		}
	}
	// Two that cannot be scored: one ended with nothing said, one whose post-call job failed after its retries.
	for _, c := range []struct{ id, status string }{{"q-silent", "none"}, {"q-failed", "failed"}} {
		if _, err := admin.Exec(ctx, `INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, post_call_status, language)
			VALUES ($1, $2, 'ended', now() - interval '3 minutes', now() - interval '1 minute', $3, 'en')`, a.id, c.id, c.status); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := admin.Exec(ctx, `INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
		SELECT tenant_id, id, 1, 'customer', 'hello', 0, 1000 FROM insight_conversations WHERE call_id = 'q-failed'`); err != nil {
		t.Fatal(err)
	}
	// Another company's conversation is never counted.
	if _, err := admin.Exec(ctx, `INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, post_call_status)
		VALUES ($1, 'q-beta', 'ended', now() - interval '3 minutes', now() - interval '1 minute', 'none')`, b.id); err != nil {
		t.Fatal(err)
	}

	evals := map[string]map[string]any{}
	e.waitFor("three evaluations", 30*time.Second, func() bool {
		for id := range convs {
			_, c := e.do("GET", base+"/conversations/"+id, supA, nil)
			if evs, _ := c["evaluations"].([]any); len(evs) > 0 {
				evals[id] = evs[0].(map[string]any)
				evals[id]["_conv"] = c["conversation"]
			}
		}
		return len(evals) == 3
	})
	if m := evals["q-en-2"]["_conv"].(map[string]any)["customer_sentiment"]; m == nil || m.(float64) <= 0 {
		t.Errorf("mood of a pleased customer with an angry agent = %v, want positive (customer's words only)", m)
	}
	if m := evals["q-en-1"]["_conv"].(map[string]any)["customer_sentiment"]; m == nil {
		t.Errorf("mood of q-en-1 missing")
	}

	q := "?from=" + url.QueryEscape(time.Now().Add(-time.Hour).Format(time.RFC3339)) + "&to=" + url.QueryEscape(time.Now().Add(time.Minute).Format(time.RFC3339))
	t.Run("coverage", func(t *testing.T) {
		code, body := e.do("GET", base+"/quality/coverage"+q, supA, nil)
		if code != 200 {
			t.Fatalf("coverage %d %v", code, body)
		}
		o := body["overall"].(map[string]any)
		want := map[string]float64{"ended": 5, "scorable": 4, "scored": 3, "within_target": 3, "scored_pct": 75, "within_target_pct": 100,
			"no_transcript": 1, "failed": 1, "waiting": 0, "no_scorecard": 0, "post_call_off": 0}
		for k, v := range want {
			if got, _ := o[k].(float64); got != v {
				t.Errorf("overall %s = %v, want %v (%v)", k, o[k], v, o)
			}
		}
		if p95, _ := o["p95_seconds"].(float64); o["p95_seconds"] == nil || p95 > 600 {
			t.Errorf("p95 = %v", o["p95_seconds"])
		}
		langs := map[string]map[string]any{}
		for _, l := range body["languages"].([]any) {
			m := l.(map[string]any)
			langs[m["language"].(string)] = m
		}
		if langs["ar"] == nil || langs["ar"]["scored"] != float64(1) || langs["en"] == nil || langs["en"]["ended"] != float64(4) || langs["en"]["scored"] != float64(2) {
			t.Errorf("languages %v", body["languages"])
		}
		if body["target_seconds"] != float64(600) {
			t.Errorf("target %v", body["target_seconds"])
		}
		// The language filter of the Call intelligence page.
		for lang, n := range map[string]float64{"ar": 1, "en": 2, "": 3} {
			_, ag := e.do("GET", base+"/quality/agents"+q+"&language="+lang, supA, nil)
			items, _ := ag["items"].([]any)
			if len(items) != 1 || items[0].(map[string]any)["evaluations"] != n {
				t.Errorf("agents language %q = %v, want %v evaluations", lang, ag, n)
			}
		}
		if code, _ := e.do("GET", base+"/quality/agents"+q+"&language="+url.QueryEscape("en drop"), supA, nil); code != 400 {
			t.Errorf("bad language: %d", code)
		}
		if _, m := e.do("GET", base+"/insights/mood"+q+"&language=ar", supA, nil); len(m["days"].([]any)) != 1 || m["days"].([]any)[0].(map[string]any)["conversations"] != float64(1) {
			t.Errorf("arabic mood %v", m)
		}
		if code, _ := e.do("GET", base+"/quality/coverage"+q, agentA, nil); code != 403 {
			t.Errorf("agent reads coverage: %d", code)
		}
		if code, _ := e.do("GET", base+"/quality/coverage"+q, supB, nil); code != 403 {
			t.Errorf("another company's supervisor: %d", code)
		}
		_, bb := e.do("GET", "/api/v1/tenants/"+b.id+"/quality/coverage"+q, supB, nil)
		if bo := bb["overall"].(map[string]any); bo["ended"] != float64(1) || bo["scored"] != float64(0) {
			t.Errorf("beta coverage %v", bo)
		}
	})

	t.Run("agreement with reviewed scores", func(t *testing.T) {
		_, body := e.do("GET", base+"/quality/agreement"+q, supA, nil)
		if o := body["overall"].(map[string]any); o["reviewed"] != float64(0) || o["within_points_pct"] != nil {
			t.Fatalf("agreement before reviews %v", body)
		}
		// A review that keeps the score, and one that moves it by more than 10 points.
		keep := evals["q-en-1"]["id"].(string)
		move := evals["q-ar-1"]["id"].(string)
		if code, out := e.do("POST", base+"/evaluations/"+keep+"/reviews", supA, map[string]any{"comment": "fine"}); code != 200 {
			t.Fatalf("review %d %v", code, out)
		}
		_, ev := e.do("GET", base+"/evaluations/"+move, supA, nil)
		var overrides []map[string]any
		for _, an := range ev["answers"].([]any) {
			m := an.(map[string]any)
			if m["criterion_id"] == "resolved_or_next_step" || m["criterion_id"] == "understood_need" || m["criterion_id"] == "greeting" {
				overrides = append(overrides, map[string]any{"criterion_id": m["criterion_id"], "value": "no", "reason": "listened to it"})
			}
		}
		code, out := e.do("POST", base+"/evaluations/"+move+"/reviews", supA, map[string]any{"overrides": overrides})
		if code != 200 {
			t.Fatalf("review with overrides %d %v", code, out)
		}
		aiScore, humanScore := ev["score_pct"].(float64), out["score_pct"].(float64)
		_, body = e.do("GET", base+"/quality/agreement"+q, supA, nil)
		o := body["overall"].(map[string]any)
		within := 1.0
		if d := aiScore - humanScore; d <= 10 && d >= -10 {
			within = 2
		}
		if o["reviewed"] != float64(2) || o["within_points"] != within {
			t.Fatalf("agreement %v (ai %v human %v)", body, aiScore, humanScore)
		}
		var ar map[string]any
		for _, l := range body["languages"].([]any) {
			if m := l.(map[string]any); m["language"] == "ar" {
				ar = m
			}
		}
		if ar == nil || ar["reviewed"] != float64(1) || fmt.Sprint(ar["mean_diff"]) != fmt.Sprint(roundTo1(aiScore-humanScore)) {
			t.Errorf("arabic agreement %v (ai %v human %v)", ar, aiScore, humanScore)
		}
		if code, _ := e.do("GET", base+"/quality/agreement"+q, agentA, nil); code != 403 {
			t.Errorf("agent reads agreement: %d", code)
		}
	})
}

func roundTo1(v float64) float64 {
	if v < 0 {
		return -roundTo1(-v)
	}
	return float64(int(v*10+0.5)) / 10
}
