package itest

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestCoachingMoments covers ADR 0060 on the real schema: a finished call is read for coaching moments only
// when the company switched that on and a person took it; a moment whose words are not in the transcript, or
// that speaks of how somebody sounded, is not stored; each call is read once; scoring works either way.
func TestCoachingMoments(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	e := start(t, a.id, db.AppURL, t.TempDir())
	svc := e.token(a.id, "service:channels")
	sup := e.token(a.id, "sup-a", "supervisor")
	base := "/api/v1/tenants/" + a.id
	lines := []struct{ speaker, text string }{{"agent", "Thanks for calling, how can I help?"}, {"customer", "This is the third time I call about invoice 77"},
		{"agent", "You have to write an e-mail for that."}, {"customer", "I already did"}, {"agent", "Then please wait for the answer."}}
	call := func(id string, conv map[string]any) {
		t.Helper()
		for i, l := range lines {
			body := map[string]any{"speaker": l.speaker, "text": l.text, "lang": "en", "start_ms": i * 3000, "end_ms": i*3000 + 2500}
			if i == 0 {
				body["conversation"] = conv
			}
			if code, out := e.do("POST", base+"/conversations/"+id+"/segments", svc, body); code != 201 {
				t.Fatalf("segment %d %+v", code, out)
			}
		}
		if code, _ := e.do("POST", base+"/conversations/"+id+"/end", svc, nil); code != 204 {
			t.Fatalf("end %d", code)
		}
		e.waitFor("scored "+id, 30*time.Second, func() bool {
			_, c := e.do("GET", base+"/conversations/"+id, sup, nil)
			evs, _ := c["evaluations"].([]any)
			return len(evs) > 0 && c["conversation"].(map[string]any)["post_call_status"] == "done"
		})
	}
	stored := func() (n int, moments string) {
		t.Helper()
		if err := admin.QueryRow(ctx, `SELECT count(*), coalesce(max(moments::text), '') FROM insight_coaching`).Scan(&n, &moments); err != nil {
			t.Fatal(err)
		}
		return
	}
	coachRequests := func() (n int) {
		for {
			select {
			case b := <-e.gwBodies:
				if strings.Contains(b, "supervisor coach an agent") {
					n++
				}
			default:
				return
			}
		}
	}
	person := map[string]any{"channel": "voice", "agent_extension": "1001"}

	call("c-off", person)
	if n, _ := stored(); n != 0 || coachRequests() != 0 {
		t.Fatalf("switched off by default, but %d calls were read", n)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO coach_settings (tenant_id, ai_moments) VALUES ($1, true)`, a.id); err != nil {
		t.Fatal(err)
	}
	call("c-nobody", map[string]any{"channel": "voice"}) // no agent known: nobody to coach
	call("c-on", person)
	n, raw := stored()
	if n != 1 || coachRequests() != 1 {
		t.Fatalf("%d calls stored, want the one a person took", n)
	}
	var ms []map[string]any
	if err := json.Unmarshal([]byte(raw), &ms); err != nil || len(ms) != 1 || ms[0]["title"] != "Sent the customer elsewhere" || ms[0]["at_ms"] != float64(6000) {
		t.Fatalf("%v %s", err, raw)
	}
	var id string
	if err := admin.QueryRow(ctx, `SELECT id::text FROM insight_conversations WHERE call_id = 'c-on'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := e.eng.PostCall(ctx, a.id, id); err != nil || coachRequests() != 0 {
		t.Fatalf("a call is read once: %v", err)
	}
	// The conversation's retention and erasure take what the AI said about it along.
	if _, err := admin.Exec(ctx, `DELETE FROM insight_conversations WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if n, _ := stored(); n != 0 {
		t.Fatal("moments outlived their conversation")
	}
}
