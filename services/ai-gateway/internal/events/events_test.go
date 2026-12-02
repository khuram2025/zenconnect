package events

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"regexp"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

func TestUUIDv7(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	a, b := UUIDv7(), UUIDv7()
	if !re.MatchString(a) || a == b {
		t.Fatalf("%s %s", a, b)
	}
}

// TestNATSPublish runs against a real NATS server with JetStream when
// NATS_TEST_URL is set (e.g. nats://127.0.0.1:4222).
func TestNATSPublish(t *testing.T) {
	url := os.Getenv("NATS_TEST_URL")
	if url == "" {
		t.Skip("NATS_TEST_URL not set")
	}
	ctx := context.Background()
	user, pass := os.Getenv("NATS_TEST_USER"), os.Getenv("NATS_TEST_PASSWORD")
	p, err := NewNATS(ctx, url, user, pass, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	// Creating the stream twice must be idempotent.
	p2, err := NewNATS(ctx, url, user, pass, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	p2.Close()

	tid := "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
	p.Publish(ctx, tid, "turn.completed", "corr-42", "conversation/c1", map[string]any{"cost_usd": 0.01})

	opts := []nats.Option{}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	js, _ := jetstream.New(nc)
	cons, err := js.OrderedConsumer(ctx, "ZC_AI", jetstream.OrderedConsumerConfig{FilterSubjects: []string{"zc." + tid + ".ai.>"}})
	if err != nil {
		t.Fatal(err)
	}
	msg, err := cons.Next(jetstream.FetchMaxWait(3 * time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if msg.Subject() != "zc."+tid+".ai.turn.completed" {
		t.Errorf("subject %s", msg.Subject())
	}
	var env Envelope
	if err := json.Unmarshal(msg.Data(), &env); err != nil {
		t.Fatal(err)
	}
	if env.Type != "zc.ai.turn.completed" || env.TenantID != tid || env.CorrelationID != "corr-42" || msg.Headers().Get(nats.MsgIdHdr) != env.ID || env.DataSchema != "zc.ai.turn.completed/v1" {
		t.Errorf("envelope %+v headers %v", env, msg.Headers())
	}
}
