package events

import (
	"encoding/json"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
)

func TestNATSBusWatchAndPublish(t *testing.T) {
	ns, err := server.NewServer(&server.Options{Host: "127.0.0.1", Port: -1, NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats not ready")
	}
	defer ns.Shutdown()

	bus, err := Connect(ns.ClientURL(), "", "", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer bus.Close()
	var mu sync.Mutex
	got := map[string]string{}
	if err := bus.Watch(func(tid, typ string, env Envelope) {
		mu.Lock()
		got[typ] = tid
		mu.Unlock()
	}); err != nil {
		t.Fatal(err)
	}

	nc, _ := nats.Connect(ns.ClientURL())
	defer nc.Close()
	sub, _ := nc.SubscribeSync("zc.t1.collab.>")
	tid := "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
	send := func(subject, tenant string) {
		env, _ := New(tenant, "x", "", map[string]any{"call_id": "c"})
		b, _ := json.Marshal(env)
		_ = nc.Publish(subject, b)
	}
	send("zc."+tid+".call.answered", tid)
	send("zc."+tid+".agent.state_changed", tid)
	send("zc."+tid+".call.started", "someone-else") // tenant mismatch: dropped
	send("zc."+tid+".queue.stats_updated", tid)     // not watched
	_ = nc.Flush()

	bus.Publish("t1", "collab.presence.changed", "user/u1", map[string]any{"user_id": "u1"})
	m, err := sub.NextMsg(2 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if m.Header.Get(nats.MsgIdHdr) == "" || m.Subject != "zc.t1.collab.presence.changed" {
		t.Fatalf("published %s %v", m.Subject, m.Header)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(got)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if got["call.answered"] != tid || got["agent.state_changed"] != tid || len(got) != 2 {
		t.Fatalf("watched: %v", got)
	}
	if err := bus.Ready(); err != nil {
		t.Fatal(err)
	}
}
