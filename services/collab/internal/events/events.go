// Package events carries ADR 0003 CloudEvents over NATS for collab: it
// publishes zc.<tid>.collab.* (core NATS: presence and chat notifications,
// ids only, never message text) and watches the call and agent facts that
// drive automatic presence (zc.*.call.*, zc.*.agent.state_changed,
// zc.*.pbx.extension.*).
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
)

// Source is this service's CloudEvents source.
const Source = "service/collab"

// Domain is the ADR 0003 domain collab publishes in.
const Domain = "collab"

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

// New builds an envelope of type zc.<typ> (typ like "collab.presence.changed").
func New(tenantID, typ, subject string, data any) (Envelope, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{
		SpecVersion: "1.0", ID: UUIDv7(), Type: "zc." + typ, Source: Source,
		Time: time.Now().UTC(), TenantID: tenantID, Subject: subject,
		DataContentType: "application/json", DataSchema: "zc." + typ + "/v1", Data: b,
	}, nil
}

// Watched are the subjects collab listens to.
var Watched = []string{"zc.*.call.*", "zc.*.agent.state_changed", "zc.*.pbx.extension.*", "zc.*.pbx.registration.changed"}

// Bus is what the service needs from the message bus.
type Bus interface {
	// Publish sends a collab event (typ without the "zc." prefix); failures are logged only.
	Publish(tenantID, typ, subject string, data any)
	// Watch calls fn for every watched event whose tenantid matches its subject.
	Watch(fn func(tenantID, typ string, env Envelope)) error
	// Request sends a command (typ like "pbx.cmd.registrations") and returns the reply body.
	Request(ctx context.Context, tenantID, typ string, data any) (json.RawMessage, error)
	Ready() error
	Close()
}

// parse splits zc.<tid>.<rest> and checks the envelope's tenant.
func parse(subject string, body []byte) (string, string, Envelope, bool) {
	parts := strings.SplitN(subject, ".", 3)
	if len(parts) != 3 || parts[0] != "zc" {
		return "", "", Envelope{}, false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != parts[1] {
		return "", "", Envelope{}, false
	}
	return parts[1], parts[2], env, true
}

// MemBus keeps events in memory (dev without NATS, and tests).
type MemBus struct {
	Log       *slog.Logger
	mu        sync.Mutex
	sent      []Envelope
	watchers  []func(string, string, Envelope)
	responder func(string, string) (any, error)
}

func (b *MemBus) Publish(tenantID, typ, subject string, data any) {
	env, err := New(tenantID, typ, subject, data)
	if err != nil {
		return
	}
	b.mu.Lock()
	b.sent = append(b.sent, env)
	if len(b.sent) > 2000 {
		b.sent = b.sent[len(b.sent)-2000:]
	}
	b.mu.Unlock()
}

// Inject delivers an event to watchers as if it came from NATS (tests, dev).
func (b *MemBus) Inject(tenantID, typ string, data any) {
	env, _ := New(tenantID, typ, "", data)
	env.Type = "zc." + typ
	b.mu.Lock()
	ws := append([]func(string, string, Envelope){}, b.watchers...)
	b.mu.Unlock()
	for _, w := range ws {
		w(tenantID, typ, env)
	}
}

func (b *MemBus) Watch(fn func(string, string, Envelope)) error {
	b.mu.Lock()
	b.watchers = append(b.watchers, fn)
	b.mu.Unlock()
	return nil
}

// Sent returns published events (tests).
func (b *MemBus) Sent() []Envelope {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]Envelope(nil), b.sent...)
}

// Responder answers Request in tests and dev; without one, Request fails like a missing responder.
func (b *MemBus) SetResponder(fn func(tenantID, typ string) (any, error)) {
	b.mu.Lock()
	b.responder = fn
	b.mu.Unlock()
}

func (b *MemBus) Request(_ context.Context, tenantID, typ string, _ any) (json.RawMessage, error) {
	b.mu.Lock()
	fn := b.responder
	b.mu.Unlock()
	if fn == nil {
		return nil, errors.New("no responders")
	}
	v, err := fn(tenantID, typ)
	if err != nil {
		return nil, err
	}
	return json.Marshal(v)
}

func (b *MemBus) Ready() error { return nil }
func (b *MemBus) Close()       {}

// NATSBus is the production bus.
type NATSBus struct {
	nc   *nats.Conn
	log  *slog.Logger
	subs []*nats.Subscription
}

// Connect dials NATS.
func Connect(url, user, pass string, log *slog.Logger) (*NATSBus, error) {
	opts := []nats.Option{nats.Name("collab"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second), nats.RetryOnFailedConnect(true)}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, fmt.Errorf("nats connect: %w", err)
	}
	return &NATSBus{nc: nc, log: log}, nil
}

func (b *NATSBus) Publish(tenantID, typ, subject string, data any) {
	env, err := New(tenantID, typ, subject, data)
	if err != nil {
		b.log.Error("encode event", "type", typ, "err", err)
		return
	}
	body, _ := json.Marshal(env)
	msg := &nats.Msg{Subject: "zc." + tenantID + "." + typ, Data: body, Header: nats.Header{}}
	msg.Header.Set(nats.MsgIdHdr, env.ID)
	if err := b.nc.PublishMsg(msg); err != nil {
		b.log.Warn("publish event", "subject", msg.Subject, "err", err)
	}
}

func (b *NATSBus) Watch(fn func(string, string, Envelope)) error {
	for _, s := range Watched {
		sub, err := b.nc.Subscribe(s, func(m *nats.Msg) {
			tid, typ, env, ok := parse(m.Subject, m.Data)
			if !ok {
				return
			}
			fn(tid, typ, env)
		})
		if err != nil {
			return err
		}
		b.subs = append(b.subs, sub)
	}
	return nil
}

func (b *NATSBus) Request(ctx context.Context, tenantID, typ string, data any) (json.RawMessage, error) {
	env, err := New(tenantID, typ, "", data)
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(env)
	m, err := b.nc.RequestWithContext(ctx, "zc."+tenantID+"."+typ, body)
	if err != nil {
		return nil, err
	}
	return m.Data, nil
}

func (b *NATSBus) Ready() error {
	if !b.nc.IsConnected() {
		return fmt.Errorf("nats not connected")
	}
	return nil
}

func (b *NATSBus) Close() {
	for _, s := range b.subs {
		_ = s.Unsubscribe()
	}
	b.nc.Close()
}

// UUIDv7 returns a time-ordered UUID (RFC 9562).
func UUIDv7() string {
	var u [16]byte
	_, _ = rand.Read(u[:])
	ms := uint64(time.Now().UnixMilli())
	binary.BigEndian.PutUint16(u[0:2], uint16(ms>>32))
	binary.BigEndian.PutUint32(u[2:6], uint32(ms))
	u[6] = (u[6] & 0x0f) | 0x70
	u[8] = (u[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", u[0:4], u[4:6], u[6:8], u[8:10], u[10:16])
}
