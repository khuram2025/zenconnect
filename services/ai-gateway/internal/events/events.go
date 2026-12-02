// Package events publishes CloudEvents (ADR 0003) for audit and metering.
package events

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// Envelope is a CloudEvents 1.0 structured-mode event with the ZenConnect
// tenantid and correlationid extensions.
type Envelope struct {
	SpecVersion     string    `json:"specversion"`
	ID              string    `json:"id"`
	Type            string    `json:"type"`
	Source          string    `json:"source"`
	Time            time.Time `json:"time"`
	TenantID        string    `json:"tenantid"`
	CorrelationID   string    `json:"correlationid,omitempty"`
	Subject         string    `json:"subject,omitempty"`
	DataContentType string    `json:"datacontenttype"`
	DataSchema      string    `json:"dataschema"`
	Data            any       `json:"data"`
}

// Publisher sends events. Implementations must not block the request path
// for long; failures are logged, never returned to callers.
type Publisher interface {
	Publish(ctx context.Context, tenantID, event, correlationID, subject string, data any)
	Close()
}

const source = "service/ai-gateway"

// NewEnvelope builds an envelope for zc.<tenant>.ai.<event>.
func NewEnvelope(tenantID, event, correlationID, subject string, data any) Envelope {
	return Envelope{
		SpecVersion: "1.0", ID: UUIDv7(), Type: "zc.ai." + event, Source: source,
		Time: time.Now().UTC(), TenantID: tenantID, CorrelationID: correlationID, Subject: subject,
		DataContentType: "application/json", DataSchema: "zc.ai." + event + "/v1", Data: data,
	}
}

// Subject returns the NATS subject for an event.
func Subject(tenantID, event string) string { return "zc." + tenantID + ".ai." + event }

// LogPublisher writes events to the structured log (dev and tests).
type LogPublisher struct {
	Log *slog.Logger
	mu  sync.Mutex
	// Sent keeps the last events for tests.
	Sent []Envelope
}

func (p *LogPublisher) Publish(_ context.Context, tenantID, event, corr, subject string, data any) {
	env := NewEnvelope(tenantID, event, corr, subject, data)
	p.mu.Lock()
	p.Sent = append(p.Sent, env)
	if len(p.Sent) > 1000 {
		p.Sent = p.Sent[len(p.Sent)-1000:]
	}
	p.mu.Unlock()
	if p.Log != nil {
		b, _ := json.Marshal(env)
		p.Log.Info("event", "subject", Subject(tenantID, event), "envelope", json.RawMessage(b))
	}
}

func (p *LogPublisher) Events() []Envelope {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]Envelope(nil), p.Sent...)
}

func (p *LogPublisher) Close() {}

// NATSPublisher publishes to JetStream stream ZC_AI (subjects zc.*.ai.>),
// creating the stream if needed. Each event's id is its Nats-Msg-Id.
type NATSPublisher struct {
	nc  *nats.Conn
	js  jetstream.JetStream
	log *slog.Logger
}

// NewNATS connects and ensures the stream exists.
func NewNATS(ctx context.Context, url, user, pass string, log *slog.Logger) (*NATSPublisher, error) {
	opts := []nats.Option{nats.Name("ai-gateway"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, fmt.Errorf("nats connect: %w", err)
	}
	js, err := jetstream.New(nc)
	if err != nil {
		nc.Close()
		return nil, err
	}
	_, err = js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{
		Name:       "ZC_AI",
		Subjects:   []string{"zc.*.ai.>"},
		Storage:    jetstream.FileStorage,
		MaxAge:     30 * 24 * time.Hour, // AI events hold personal data; keep them for a bounded time
		Duplicates: 2 * time.Minute,
	})
	if err != nil {
		nc.Close()
		return nil, fmt.Errorf("create stream ZC_AI: %w", err)
	}
	return &NATSPublisher{nc: nc, js: js, log: log}, nil
}

func (p *NATSPublisher) Publish(ctx context.Context, tenantID, event, corr, subject string, data any) {
	env := NewEnvelope(tenantID, event, corr, subject, data)
	b, err := json.Marshal(env)
	if err != nil {
		p.log.Error("marshal event", "err", err)
		return
	}
	msg := &nats.Msg{Subject: Subject(tenantID, event), Data: b, Header: nats.Header{}}
	msg.Header.Set(nats.MsgIdHdr, env.ID)
	pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if _, err := p.js.PublishMsg(pctx, msg); err != nil {
		p.log.Error("publish event", "subject", msg.Subject, "err", err)
	}
}

// Ready reports whether the NATS connection is up.
func (p *NATSPublisher) Ready() bool { return p.nc.IsConnected() }

func (p *NATSPublisher) Close() { p.nc.Drain() }

// UUIDv7 returns a time-ordered UUID (RFC 9562).
func UUIDv7() string {
	var b [16]byte
	ms := uint64(time.Now().UnixMilli())
	binary.BigEndian.PutUint64(b[0:8], ms<<16)
	_, _ = rand.Read(b[6:])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
