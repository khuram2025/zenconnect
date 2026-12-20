// Package events carries ADR 0003 CloudEvents over NATS: it publishes the
// integration domain's events, consumes call events from the telephony
// stream, and sends request/reply commands (click-to-dial).
package events

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

// Source is this service's CloudEvents source.
const Source = "service/integrations"

// Domain is the ADR 0003 domain this service publishes in.
const Domain = "integration"

// Envelope is a CloudEvents 1.0 structured-mode event with the ZenConnect
// tenantid and correlationid extensions.
type Envelope struct {
	SpecVersion     string          `json:"specversion"`
	ID              string          `json:"id"`
	Type            string          `json:"type"`
	Source          string          `json:"source"`
	Time            time.Time       `json:"time"`
	TenantID        string          `json:"tenantid"`
	CorrelationID   string          `json:"correlationid,omitempty"`
	Subject         string          `json:"subject,omitempty"`
	DataContentType string          `json:"datacontenttype"`
	DataSchema      string          `json:"dataschema"`
	Data            json.RawMessage `json:"data"`
}

// New builds an envelope of type zc.<typ> (typ like "integration.contact.matched").
func New(tenantID, typ, correlationID, subject string, data any) (Envelope, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{
		SpecVersion: "1.0", ID: UUIDv7(), Type: "zc." + typ, Source: Source,
		Time: time.Now().UTC(), TenantID: tenantID, CorrelationID: correlationID, Subject: subject,
		DataContentType: "application/json", DataSchema: "zc." + typ + "/v1", Data: b,
	}, nil
}

// NATSSubject returns zc.<tenant>.<typ>.
func NATSSubject(tenantID, typ string) string { return "zc." + tenantID + "." + typ }

// TenantFromSubject returns the tenant token of zc.<tenant>.<...>.
func TenantFromSubject(subject string) string {
	parts := strings.SplitN(subject, ".", 3)
	if len(parts) < 3 || parts[0] != "zc" {
		return ""
	}
	return parts[1]
}

// StreamSubjects are the event families this service publishes.
var StreamSubjects = []string{
	"zc.*.integration.contact.>", "zc.*.integration.call_log.>",
	"zc.*.integration.connection.>", "zc.*.integration.presence.>",
	"zc.*.integration.action.>", "zc.*.integration.write.>", "zc.*.integration.config.>",
	"zc.*.integration.webhook.>",
}

// ErrNoResponders means nobody serves a command subject (e.g. telephony is down).
var ErrNoResponders = errors.New("no service is handling this command")

// Bus is what the engine and server need from the message bus.
type Bus interface {
	// Publish sends an event; failures are logged, never returned.
	Publish(ctx context.Context, tenantID, typ, correlationID, subject string, data any)
	// Request sends a command envelope and decodes the reply's data (or the
	// whole reply when it is not an envelope) into out.
	Request(ctx context.Context, tenantID, typ, correlationID string, data, out any) error
	Ready() error
	Close()
}

// LogBus logs events and keeps them in memory (dev and tests). Requests
// go to Responder when set, else fail with ErrNoResponders.
type LogBus struct {
	Log       *slog.Logger
	Responder func(tenantID, typ string, env Envelope) (any, error)
	mu        sync.Mutex
	sent      []Envelope
}

func (b *LogBus) Publish(_ context.Context, tenantID, typ, corr, subject string, data any) {
	env, err := New(tenantID, typ, corr, subject, data)
	if err != nil {
		return
	}
	b.mu.Lock()
	b.sent = append(b.sent, env)
	if len(b.sent) > 1000 {
		b.sent = b.sent[len(b.sent)-1000:]
	}
	b.mu.Unlock()
	if b.Log != nil {
		b.Log.Info("event", "subject", NATSSubject(tenantID, typ), "id", env.ID)
	}
}

// Sent returns published events (tests).
func (b *LogBus) Sent() []Envelope {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]Envelope(nil), b.sent...)
}

func (b *LogBus) Request(_ context.Context, tenantID, typ, corr string, data, out any) error {
	if b.Responder == nil {
		return ErrNoResponders
	}
	env, err := New(tenantID, typ, corr, "", data)
	if err != nil {
		return err
	}
	r, err := b.Responder(tenantID, typ, env)
	if err != nil {
		return err
	}
	rb, _ := json.Marshal(r)
	return json.Unmarshal(rb, out)
}

func (b *LogBus) Ready() error { return nil }
func (b *LogBus) Close()       {}

// NATSBus is the production bus.
type NATSBus struct {
	nc  *nats.Conn
	js  jetstream.JetStream
	log *slog.Logger
}

// Connect dials NATS and creates the ZC_INTEGRATION stream.
func Connect(ctx context.Context, url, user, pass string, log *slog.Logger) (*NATSBus, error) {
	opts := []nats.Option{nats.Name("integrations"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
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
		Name: "ZC_INTEGRATION",
		// Explicit event families, so a future zc.<tid>.integration.cmd.*
		// request is never captured (ADR 0003: streams never capture cmd).
		Subjects: StreamSubjects,
		Storage:  jetstream.FileStorage,
		// Screen-pop events carry caller numbers and contact names.
		MaxAge:     7 * 24 * time.Hour,
		Duplicates: 2 * time.Minute,
	})
	if err != nil {
		nc.Close()
		return nil, fmt.Errorf("create stream ZC_INTEGRATION: %w", err)
	}
	return &NATSBus{nc: nc, js: js, log: log}, nil
}

func (b *NATSBus) Publish(ctx context.Context, tenantID, typ, corr, subject string, data any) {
	env, err := New(tenantID, typ, corr, subject, data)
	if err != nil {
		b.log.Error("encode event", "type", typ, "err", err)
		return
	}
	body, _ := json.Marshal(env)
	msg := &nats.Msg{Subject: NATSSubject(tenantID, typ), Data: body, Header: nats.Header{}}
	msg.Header.Set(nats.MsgIdHdr, env.ID)
	pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if _, err := b.js.PublishMsg(pctx, msg); err != nil {
		b.log.Error("publish event", "subject", msg.Subject, "err", err)
	}
}

func (b *NATSBus) Request(ctx context.Context, tenantID, typ, corr string, data, out any) error {
	env, err := New(tenantID, typ, corr, "", data)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(env)
	msg := &nats.Msg{Subject: NATSSubject(tenantID, typ), Data: body, Header: nats.Header{}}
	if corr != "" {
		msg.Header.Set("X-Correlation-Id", corr)
	}
	resp, err := b.nc.RequestMsgWithContext(ctx, msg)
	if errors.Is(err, nats.ErrNoResponders) {
		return ErrNoResponders
	}
	if err != nil {
		return err
	}
	if isPubAck(resp.Data) {
		// A JetStream stream captured the command subject and answered
		// with its publish ack instead of the command handler.
		return fmt.Errorf("command %s was captured by JetStream stream (ADR 0003: streams must not capture cmd subjects)", msg.Subject)
	}
	return DecodeReply(resp.Data, out)
}

func isPubAck(b []byte) bool {
	var a struct {
		Stream string `json:"stream"`
		Seq    uint64 `json:"seq"`
	}
	return json.Unmarshal(b, &a) == nil && a.Stream != "" && a.Seq > 0
}

// DecodeReply accepts a bare JSON reply or one wrapped in an envelope.
func DecodeReply(b []byte, out any) error {
	var probe struct {
		SpecVersion string          `json:"specversion"`
		Data        json.RawMessage `json:"data"`
	}
	if json.Unmarshal(b, &probe) == nil && probe.SpecVersion != "" && len(probe.Data) > 0 {
		b = probe.Data
	}
	return json.Unmarshal(b, out)
}

func (b *NATSBus) Ready() error {
	if !b.nc.IsConnected() {
		return errors.New("nats disconnected")
	}
	return nil
}

func (b *NATSBus) Close() { _ = b.nc.Drain() }

// streamRetry is how often ConsumeCalls looks for the ZC_CALL stream.
var streamRetry = 10 * time.Second

// Handler processes one consumed event. Returning an error redelivers it.
type Handler func(ctx context.Context, subject string, env Envelope) error

// ConsumeCalls attaches a durable consumer to the telephony stream ZC_CALL
// and calls h for every call event, up to `parallel` at a time. The stream
// is created by telephony; until it exists this waits and retries, so the
// service starts cleanly before (or without) the phone system.
func (b *NATSBus) ConsumeCalls(ctx context.Context, parallel int, h Handler) error {
	return b.ConsumeStream(ctx, "ZC_CALL", "integrations-calls", []string{"zc.*.call.*"}, parallel, h)
}

// ConsumeStream attaches a durable consumer to stream for the given event subjects and calls h for
// every event, up to `parallel` at a time; a handler error redelivers after 5 s. It waits for the
// stream to exist (its owner creates it). New events only: history is not replayed on first start.
func (b *NATSBus) ConsumeStream(ctx context.Context, stream, durable string, subjects []string, parallel int, h Handler) error {
	var cons jetstream.Consumer
	for {
		s, err := b.js.Stream(ctx, stream)
		if err == nil {
			cfg := jetstream.ConsumerConfig{
				Durable: durable,
				// Events only: commands (zc.<tid>.<domain>.cmd.<action>) are request/reply and never in
				// a stream (ADR 0003).
				AckPolicy:     jetstream.AckExplicitPolicy,
				AckWait:       30 * time.Second,
				MaxDeliver:    8,
				DeliverPolicy: jetstream.DeliverNewPolicy,
				MaxAckPending: 1000,
			}
			if len(subjects) == 1 {
				cfg.FilterSubject = subjects[0]
			} else {
				cfg.FilterSubjects = subjects
			}
			cons, err = s.CreateOrUpdateConsumer(ctx, cfg)
		}
		if err == nil {
			break
		}
		b.log.Warn("waiting for event stream", "stream", stream, "err", err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(streamRetry):
		}
	}
	sem := make(chan struct{}, max(parallel, 1))
	cc, err := cons.Consume(func(m jetstream.Msg) {
		sem <- struct{}{}
		go func() {
			defer func() { <-sem }()
			var env Envelope
			if err := json.Unmarshal(m.Data(), &env); err != nil {
				b.log.Warn("dropping undecodable event", "subject", m.Subject(), "err", err)
				_ = m.Term()
				return
			}
			hctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			if err := h(hctx, m.Subject(), env); err != nil {
				b.log.Warn("event failed; will redeliver", "subject", m.Subject(), "id", env.ID, "err", err)
				_ = m.NakWithDelay(5 * time.Second)
				return
			}
			_ = m.Ack()
		}()
	})
	if err != nil {
		return err
	}
	<-ctx.Done()
	cc.Stop()
	return nil
}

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
