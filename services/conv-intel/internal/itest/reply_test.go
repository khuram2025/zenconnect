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

// TestCopilotReply (build plan P2-09): after a customer sentence the copilot suggests a reply in the customer's
// language within 2.5 s: from the knowledge base with the offline mock, from the model (with an English line
// for Arabic) when one is configured. Detected chips, Rephrase, Use reply and company isolation.
func TestCopilotReply(t *testing.T) {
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

	type ev struct {
		subject string
		data    map[string]any
	}
	var seen []ev // events read while waiting for another one
	next := func(tid, typ string, match func(map[string]any) bool) (map[string]any, time.Duration) {
		t.Helper()
		t0 := time.Now()
		for i, x := range seen {
			if strings.HasPrefix(x.subject, "zc."+tid+".") && strings.HasSuffix(x.subject, ".insight."+typ) && (match == nil || match(x.data)) {
				seen = append(seen[:i], seen[i+1:]...)
				return x.data, 0
			}
		}
		deadline := time.After(5 * time.Second)
		for {
			select {
			case m := <-e.events:
				var env events.Envelope
				_ = json.Unmarshal(m.Data, &env)
				var d map[string]any
				_ = json.Unmarshal(env.Data, &d)
				if strings.HasPrefix(m.Subject, "zc."+tid+".") && env.Type == "zc.insight."+typ && (match == nil || match(d)) {
					return d, time.Since(t0)
				}
				seen = append(seen, ev{m.Subject, d})
			case <-deadline:
				t.Fatalf("no %s event for %s", typ, tid)
			}
		}
	}
	isReply := func(d map[string]any) bool { return d["kind"] == "reply" }

	for _, tn := range []tenant{a, b} {
		adm := e.token(tn.id, "admin-"+tn.domain, "tenant_admin")
		for _, art := range []map[string]any{
			{"title": "Internet keeps dropping", "lang": "en", "tags": []string{"internet"},
				"body": "If the internet keeps dropping, restart the router for thirty seconds. Then wait two minutes for the lights to settle. If the drops continue we book a technician visit. A visit is free within the warranty."},
			{"title": "انقطاع الانترنت", "lang": "ar", "tags": []string{"internet"},
				"body": "إذا كان الانترنت ينقطع باستمرار، أعد تشغيل الراوتر لمدة ثلاثين ثانية. انتظر دقيقتين حتى تستقر الأضواء. إذا استمر الانقطاع نحجز لك زيارة فني. الزيارة مجانية خلال فترة الضمان."},
		} {
			if code, out := e.do("POST", "/api/v1/tenants/"+tn.id+"/knowledge/articles", adm, art); code != 201 {
				t.Fatalf("article: %d %v", code, out)
			}
		}
	}
	segment := func(tn tenant, callID, text, lang string, start int) {
		t.Helper()
		body := map[string]any{"speaker": "customer", "text": text, "start_ms": start, "end_ms": start + 3000,
			"conversation": map[string]any{"channel": "voice", "agent_extension": "1001", "queue_id": "support"}}
		if lang != "" {
			body["lang"] = lang
		}
		feeder := e.token(tn.id, "service:pbx", "tenant_admin")
		if code, out := e.do("POST", "/api/v1/tenants/"+tn.id+"/conversations/"+callID+"/segments", feeder, body); code != 201 {
			t.Fatalf("segment: %d %v", code, out)
		}
	}

	t.Run("offline: the knowledge base answers in the customer's language", func(t *testing.T) {
		call := "p209-mock-1"
		segment(b, call, "الانترنت عندي ينقطع كل شوي من امس", "", 0)
		d, took := next(b.id, "suggestion_made", isReply)
		if d["language"] != "ar" || d["source"] != "knowledge" || !strings.Contains(d["text"].(string), "الراوتر") || d["english"] != nil {
			t.Fatalf("reply %v", d)
		}
		if cites := d["citations"].([]any); len(cites) != 1 || cites[0].(map[string]any)["title"] != "انقطاع الانترنت" {
			t.Fatalf("citations %v", d["citations"])
		}
		if took > 2500*time.Millisecond {
			t.Fatalf("reply after %v (target 2.5 s)", took)
		}
		t.Logf("Arabic knowledge reply after %v: %s", took, d["text"])
		chips, _ := next(b.id, "detected_updated", nil)
		if !strings.Contains(mustJSON(chips["chips"]), `"Arabic"`) {
			t.Fatalf("chips %v", chips)
		}

		agent := e.token(b.id, b.users["1001"], "agent")
		base := "/api/v1/tenants/" + b.id + "/conversations/" + call
		id := d["suggestion_id"].(string)
		code, re := e.do("POST", base+"/suggestions/"+id+"/rephrase", agent, nil)
		if code != 201 || re["text"] == d["text"] || re["rephrase_of"] != id || re["language"] != "ar" {
			t.Fatalf("rephrase: %d %v", code, re)
		}
		code, used := e.do("POST", base+"/suggestions/"+re["id"].(string)+"/use", agent, nil)
		if code != 200 || used["used_at"] == nil {
			t.Fatalf("use: %d %v", code, used)
		}
		next(b.id, "suggestion_used", nil)

		// A reference and a request for a person become chips.
		segment(b, call, "order ORD-12345 still has not arrived, I want to talk to an agent", "en", 4000)
		code, det := e.do("GET", base+"/detected", agent, nil)
		s := mustJSON(det)
		if code != 200 || !strings.Contains(s, "ORD-12345") || !strings.Contains(s, `"a person"`) {
			t.Fatalf("detected: %d %s", code, s)
		}
		// Another company cannot use or rephrase it.
		other := e.token(a.id, a.users["1001"], "agent")
		if code, _ := e.do("POST", "/api/v1/tenants/"+a.id+"/conversations/"+call+"/suggestions/"+id+"/use", other, nil); code != 404 {
			t.Fatalf("other company use: %d", code)
		}
	})

	t.Run("model: a reply with an English line beneath", func(t *testing.T) {
		call := "p209-model-1"
		segment(a, call, "الانترنت عندي ينقطع كل شوي من امس", "ar", 0)
		d, took := next(a.id, "suggestion_made", isReply)
		if d["source"] != "model" || d["language"] != "ar" || !strings.HasPrefix(d["text"].(string), "أعتذر") ||
			!strings.HasPrefix(fmtStr(d["english"]), "Sorry about the drops") {
			t.Fatalf("model reply %v", d)
		}
		for _, c := range d["citations"].([]any) {
			if c.(map[string]any)["article_id"] == "not-offered" {
				t.Fatalf("citation not offered kept: %v", d["citations"])
			}
		}
		t.Logf("model reply after %v", took)
		segment(a, "p209-model-2", "My internet keeps dropping since yesterday", "en", 0)
		d, _ = next(a.id, "suggestion_made", func(d map[string]any) bool { return d["kind"] == "reply" && d["language"] == "en" })
		if d["english"] != nil || !strings.HasPrefix(d["text"].(string), "Sorry about the drops") {
			t.Fatalf("English reply %v", d)
		}
	})
}

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func fmtStr(v any) string { s, _ := v.(string); return s }
