package ingest_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

func startJetStream(t *testing.T) (*nats.Conn, jetstream.JetStream) {
	t.Helper()
	s, err := server.NewServer(&server.Options{Host: "127.0.0.1", Port: -1, JetStream: true, StoreDir: t.TempDir(), NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go s.Start()
	if !s.ReadyForConnections(10 * time.Second) {
		t.Fatal("nats-server not ready")
	}
	t.Cleanup(s.Shutdown)
	nc, err := nats.Connect(s.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(nc.Close)
	js, err := jetstream.New(nc)
	if err != nil {
		t.Fatal(err)
	}
	return nc, js
}

// Events delivered through JetStream (as the ACD, PBX, voice and QA services
// publish them) give the same report as the raw events. Streams that appear
// late are picked up, redelivered messages are not double counted, and a
// malformed event is set aside without blocking the feed.
func TestIngestFromJetStream(t *testing.T) {
	f := fixture.SeedWith(t, 2, false)
	_, js := startJetStream(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	subjects := map[string][]string{"ZC_QUEUE": {"zc.*.queue.contact.>"}, "ZC_AGENT": {"zc.*.agent.state_changed"},
		"ZC_CALL": {"zc.*.call.>"}, "ZC_VOICE": {"zc.*.voice.>"}, "ZC_INSIGHT": {"zc.*.insight.>"}}
	for _, name := range []string{"ZC_QUEUE", "ZC_AGENT", "ZC_CALL", "ZC_VOICE"} {
		if _, err := js.CreateStream(ctx, jetstream.StreamConfig{Name: name, Subjects: subjects[name]}); err != nil {
			t.Fatal(err)
		}
	}
	in := &ingest.Ingester{JS: js, DB: f.St, Log: f.Log, Feeds: ingest.Feeds, RetryEvery: 100 * time.Millisecond}
	in.Start(ctx)

	// Publish everything, each event twice (a publisher retry with the same
	// body), plus one malformed event.
	for _, ev := range f.Res.Events {
		if ev.Env.Type == "zc.insight.evaluation_completed" {
			continue // its stream does not exist yet
		}
		for i := 0; i < 2; i++ {
			if _, err := js.Publish(ctx, ev.Subject, ev.Body()); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := js.Publish(ctx, "zc."+f.Tenant+".queue.contact.enqueued", []byte(`{"specversion":"1.0","type":"zc.queue.contact.enqueued"}`)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "ZC_INSIGHT waiting", func() bool { return state(in, "reporting-insight") == "waiting_for_stream" })
	if _, err := js.CreateStream(ctx, jetstream.StreamConfig{Name: "ZC_INSIGHT", Subjects: subjects["ZC_INSIGHT"]}); err != nil {
		t.Fatal(err)
	}
	for _, ev := range f.Res.Events {
		if ev.Env.Type == "zc.insight.evaluation_completed" {
			if _, err := js.Publish(ctx, ev.Subject, ev.Body()); err != nil {
				t.Fatal(err)
			}
		}
	}

	qa := len(f.Res.Truth.QA)
	var applied, rejected int64
	waitFor(t, "all events applied", func() bool {
		applied, rejected = 0, 0
		for _, s := range in.Status() {
			applied += s.Applied
			rejected += s.Rejected
		}
		return applied >= int64(2*len(f.Res.Events)-qa) && rejected == 1
	})

	// Same numbers as applying the events directly.
	period := semantic.Period{From: "2026-11-02", To: "2026-11-03"}
	got := f.Run(t, f.Tenant, semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "service_level_pct", "aht_seconds",
		"on_call_seconds", "ai_sessions", "evaluations"}, Period: period})
	offered := len(f.Res.Truth.Legs)
	tot := got.Totals
	if v := *(tot["offered"].(*float64)); int(v) != offered {
		t.Fatalf("offered %v, events %d", v, offered)
	}
	var ended int
	if err := f.DB.Admin.QueryRow(ctx, `SELECT count(*) FROM rpt_calls WHERE tenant_id = $1 AND ended_at IS NOT NULL`, f.Tenant).Scan(&ended); err != nil {
		t.Fatal(err)
	}
	if ended != f.Res.Truth.Calls {
		t.Fatalf("ended calls %d, events %d", ended, f.Res.Truth.Calls)
	}
	if v := *(tot["evaluations"].(*float64)); int(v) != len(f.Res.Truth.QA) {
		t.Fatalf("evaluations %v, events %d", v, len(f.Res.Truth.QA))
	}
	b, _ := json.Marshal(in.Status())
	t.Logf("feeds: %s", b)
}

func state(in *ingest.Ingester, durable string) string {
	for _, s := range in.Status() {
		if s.Durable == durable {
			return s.State
		}
	}
	return ""
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
