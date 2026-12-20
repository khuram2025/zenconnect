// Package events carries ADR 0003 CloudEvents over NATS: it publishes the
// conversation domain's events, serves the ACD's conversation commands
// (zc.<tid>.conversation.cmd.*) and sends queue.cmd.enqueue to the ACD.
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
const Source = "service/channels"

// Domain is the ADR 0003 domain this service publishes in.
const Domain = "conversation"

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

// New builds an envelope of type zc.<typ> (typ like "conversation.created").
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

// StreamEvents are the conversation events kept in JetStream (ZC_CONVERSATION).
// typing and channel_health are core NATS only; cmd subjects are never captured.
var StreamEvents = []string{
	"created", "status_changed", "offered", "accepted", "offer_declined", "ended",
	"message_received", "message_sent", "message_status",
	"reminder.*", // reminder.scheduled|sent|skipped|failed|cancelled (P4-06)
}

// CoreOnly reports whether an event type is published on core NATS only.
// The AI agent's live hints (ai_state, ai_step, ai_draft) are core-only: their durable
// record is the audit log and chn_ai_steps / chn_ai_drafts (088, 089).
func CoreOnly(typ string) bool {
	switch typ {
	case "conversation.typing", "conversation.channel_health",
		"conversation.ai_state", "conversation.ai_step", "conversation.ai_draft":
		return true
	}
	return false
}

// StreamSubjects returns the ZC_CONVERSATION stream subjects.
func StreamSubjects() []string {
	out := make([]string, len(StreamEvents))
	for i, e := range StreamEvents {
		out[i] = "zc.*.conversation." + e
	}
	return out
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
	// Serve handles conversation commands from the ACD.
	Serve(ctx context.Context, h CommandHandler) error
	// Watch calls fn for every conversation event of every tenant (live widget feeds).
	Watch(ctx context.Context, fn func(Envelope)) error
	Ready() error
	Close()
}

// CommandHandler handles zc.<tid>.conversation.cmd.<action> and returns the reply.
type CommandHandler func(ctx context.Context, tenantID, action string, env Envelope) any

// LogBus logs events and keeps them in memory (dev and tests). Requests
// go to Responder when set, else fail with ErrNoResponders.
type LogBus struct {
	Log       *slog.Logger
	Responder func(tenantID, typ string, env Envelope) (any, error)
	mu        sync.Mutex
	sent      []Envelope
	watchers  []func(Envelope)
	handler   CommandHandler
}

func (b *LogBus) Publish(_ context.Context, tenantID, typ, corr, subject string, data any) {
	env, err := New(tenantID, typ, corr, subject, data)
	if err != nil {
		return
	}
	b.mu.Lock()
	b.sent = append(b.sent, env)
	if len(b.sent) > 5000 {
		b.sent = b.sent[len(b.sent)-5000:]
	}
	ws := append([]func(Envelope){}, b.watchers...)
	b.mu.Unlock()
	if b.Log != nil {
		b.Log.Debug("event", "subject", NATSSubject(tenantID, typ), "id", env.ID)
	}
	for _, w := range ws {
		w(env)
	}
}

// Serve registers the command handler; Command calls it (dev and tests).
func (b *LogBus) Serve(ctx context.Context, h CommandHandler) error {
	b.mu.Lock()
	b.handler = h
	b.mu.Unlock()
	<-ctx.Done()
	return nil
}

// SetHandler registers the command handler without blocking (tests).
func (b *LogBus) SetHandler(h CommandHandler) {
	b.mu.Lock()
	b.handler = h
	b.mu.Unlock()
}

// Command delivers a command as if the ACD sent it (tests).
func (b *LogBus) Command(ctx context.Context, tenantID, action string, data any) any {
	b.mu.Lock()
	h := b.handler
	b.mu.Unlock()
	if h == nil {
		return map[string]any{"ok": false, "code": "internal", "message": "no handler"}
	}
	env, _ := New(tenantID, "conversation.cmd."+action, "", "", data)
	return h(ctx, tenantID, action, env)
}

// Watch registers fn for every published event.
func (b *LogBus) Watch(_ context.Context, fn func(Envelope)) error {
	b.mu.Lock()
	b.watchers = append(b.watchers, fn)
	b.mu.Unlock()
	return nil
}

// Reset forgets published events (tests).
func (b *LogBus) Reset() {
	b.mu.Lock()
	b.sent = nil
	b.mu.Unlock()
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

// Connect dials NATS and creates the ZC_CONVERSATION stream.
func Connect(ctx context.Context, url, user, pass string, log *slog.Logger) (*NATSBus, error) {
	opts := []nats.Option{nats.Name("channels"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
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
		Name: "ZC_CONVERSATION",
		// Explicit event subjects: never the cmd subjects (ADR 0003), and not
		// the core-only typing and health events.
		Subjects: StreamSubjects(),
		Storage:  jetstream.FileStorage,
		// Message events carry message text (personal data): keep them briefly;
		// the database is the record.
		MaxAge:     7 * 24 * time.Hour,
		Duplicates: 2 * time.Minute,
	})
	if err != nil {
		nc.Close()
		return nil, fmt.Errorf("create stream ZC_CONVERSATION: %w", err)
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
	if corr != "" {
		msg.Header.Set("X-Correlation-Id", corr)
	}
	if CoreOnly(typ) {
		if err := b.nc.PublishMsg(msg); err != nil {
			b.log.Error("publish event", "subject", msg.Subject, "err", err)
		}
		return
	}
	pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if _, err := b.js.PublishMsg(pctx, msg); err != nil {
		b.log.Error("publish event", "subject", msg.Subject, "err", err)
	}
}

// Serve answers zc.*.conversation.cmd.* in queue group "channels" until ctx ends.
func (b *NATSBus) Serve(ctx context.Context, h CommandHandler) error {
	sub, err := b.nc.QueueSubscribe("zc.*.conversation.cmd.*", "channels", func(m *nats.Msg) {
		parts := strings.Split(m.Subject, ".")
		if len(parts) != 5 {
			return
		}
		tid, action := parts[1], parts[4]
		var reply any
		var env Envelope
		if err := json.Unmarshal(m.Data, &env); err != nil || env.SpecVersion == "" {
			reply = map[string]any{"ok": false, "code": "invalid", "message": "body must be a CloudEvents envelope"}
		} else if env.TenantID != tid {
			reply = map[string]any{"ok": false, "code": "tenant_mismatch", "message": "tenantid differs from the subject"}
		} else {
			hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			reply = h(hctx, tid, action, env)
			cancel()
		}
		if m.Reply != "" {
			body, _ := json.Marshal(reply)
			_ = m.Respond(body)
		}
	})
	if err != nil {
		return err
	}
	<-ctx.Done()
	return sub.Unsubscribe()
}

// Watch subscribes to every tenant's conversation events on core NATS, so each
// replica sees replies produced by the others.
func (b *NATSBus) Watch(ctx context.Context, fn func(Envelope)) error {
	sub, err := b.nc.Subscribe("zc.*.conversation.*", func(m *nats.Msg) {
		var env Envelope
		if json.Unmarshal(m.Data, &env) == nil && env.TenantID == TenantFromSubject(m.Subject) {
			fn(env)
		}
	})
	if err != nil {
		return err
	}
	go func() {
		<-ctx.Done()
		_ = sub.Unsubscribe()
	}()
	return nil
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

// JetStream is the bus's JetStream context (the AI agent registry's key-value bucket).
func (b *NATSBus) JetStream() jetstream.JetStream { return b.js }

func (b *NATSBus) Ready() error {
	if !b.nc.IsConnected() {
		return errors.New("nats disconnected")
	}
	return nil
}

func (b *NATSBus) Close() { _ = b.nc.Drain() }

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
