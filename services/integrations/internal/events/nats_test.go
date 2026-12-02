package events

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func startNATS(t *testing.T) *server.Server {
	t.Helper()
	s, err := server.NewServer(&server.Options{Host: "127.0.0.1", Port: -1, JetStream: true, StoreDir: t.TempDir(), NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go s.Start()
	if !s.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats not ready")
	}
	t.Cleanup(s.Shutdown)
	return s
}

// TestBusEndToEnd runs the service's bus against a real JetStream server:
// consuming telephony's ZC_CALL stream (created after the consumer starts
// waiting), publishing to ZC_INTEGRATION, and request/reply commands.
func TestBusEndToEnd(t *testing.T) {
	s := startNATS(t)
	streamRetry = 100 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	bus, err := Connect(ctx, s.ClientURL(), "", "", log)
	if err != nil {
		t.Fatal(err)
	}
	defer bus.Close()

	var mu sync.Mutex
	var got []Envelope
	var subjects []string
	go func() {
		_ = bus.ConsumeCalls(ctx, 4, func(_ context.Context, subject string, env Envelope) error {
			mu.Lock()
			defer mu.Unlock()
			got = append(got, env)
			subjects = append(subjects, subject)
			return nil
		})
	}()

	// Telephony creates its stream and publishes (as pbx-events will).
	nc, err := nats.Connect(s.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	js, _ := jetstream.New(nc)
	if _, err := js.CreateStream(ctx, jetstream.StreamConfig{Name: "ZC_CALL", Subjects: []string{"zc.*.call.*"}}); err != nil {
		t.Fatal(err)
	}
	// The consumer polls for the stream; wait until it is attached.
	deadline := time.Now().Add(15 * time.Second)
	for {
		if _, err := js.Consumer(ctx, "ZC_CALL", "integrations-calls"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("consumer never attached to ZC_CALL")
		}
		time.Sleep(100 * time.Millisecond)
	}
	env, _ := New(tid, "call.started", "call-1", "call/call-1", map[string]any{"call_id": "call-1", "direction": "inbound"})
	env.Source = "service/pbx-events"
	b, _ := json.Marshal(env)
	if _, err := js.Publish(ctx, "zc."+tid+".call.started", b); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { mu.Lock(); defer mu.Unlock(); return len(got) == 1 })
	if got[0].Type != "zc.call.started" || subjects[0] != "zc."+tid+".call.started" || TenantFromSubject(subjects[0]) != tid {
		t.Fatalf("consumed %+v %v", got, subjects)
	}

	// Publishing lands in ZC_INTEGRATION with the envelope id as Nats-Msg-Id.
	bus.Publish(ctx, tid, "integration.contact.matched", "call-1", "call/call-1", map[string]any{"call_id": "call-1"})
	st, err := js.Stream(ctx, "ZC_INTEGRATION")
	if err != nil {
		t.Fatal(err)
	}
	msg, err := st.GetLastMsgForSubject(ctx, "zc."+tid+".integration.contact.matched")
	if err != nil {
		t.Fatal(err)
	}
	var pub Envelope
	_ = json.Unmarshal(msg.Data, &pub)
	if pub.Type != "zc.integration.contact.matched" || pub.CorrelationID != "call-1" || pub.TenantID != tid ||
		msg.Header.Get(nats.MsgIdHdr) != pub.ID || pub.DataSchema != "zc.integration.contact.matched/v1" {
		t.Fatalf("published %+v", pub)
	}

	// Request/reply: no responder first, then a telephony stand-in.
	var reply struct {
		OK     bool   `json:"ok"`
		CallID string `json:"call_id"`
	}
	if err := bus.Request(ctx, tid, "call.cmd.originate", "corr", map[string]string{"from_extension": "1001"}, &reply); err != ErrNoResponders {
		t.Fatalf("no responder: %v", err)
	}
	sub, _ := nc.Subscribe("zc."+tid+".call.cmd.originate", func(m *nats.Msg) {
		var in Envelope
		_ = json.Unmarshal(m.Data, &in)
		if in.CorrelationID != "corr" || in.Type != "zc.call.cmd.originate" {
			_ = m.Respond([]byte(`{"ok":false,"code":"bad_request"}`))
			return
		}
		_ = m.Respond([]byte(`{"ok":true,"call_id":"new-1"}`))
	})
	defer sub.Unsubscribe()
	_ = nc.Flush()
	if err := bus.Request(ctx, tid, "call.cmd.originate", "corr", map[string]string{"from_extension": "1001"}, &reply); err != nil ||
		!reply.OK || reply.CallID != "new-1" {
		t.Fatalf("originate: %+v %v", reply, err)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("condition not met in time")
}
