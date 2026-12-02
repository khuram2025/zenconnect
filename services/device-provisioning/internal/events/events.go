// Package events publishes the service's CloudEvents (ADR 0003) on NATS and
// tracks active calls so phone resyncs wait until a phone is idle.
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

const source = "service/device-provisioning"

// Envelope is a CloudEvents 1.0 structured-mode event.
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

// Publisher sends pbx-domain events and commands. Failures are logged, not
// returned: provisioning a phone never fails because NATS is down.
type Publisher interface {
	// Publish sends zc.<tenant>.pbx.<event>, e.g. event "device.bound" or
	// "cmd.device_check_sync".
	Publish(ctx context.Context, tenantID, event, correlationID, subject string, data any)
	Close()
}

// NewEnvelope builds the envelope for zc.<tenant>.pbx.<event>.
func NewEnvelope(tenantID, event, corr, subject string, data any) (Envelope, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{
		SpecVersion: "1.0", ID: UUIDv7(), Type: "zc.pbx." + event, Source: source,
		Time: time.Now().UTC(), TenantID: tenantID, CorrelationID: corr, Subject: subject,
		DataContentType: "application/json", DataSchema: "zc.pbx." + event + "/v1", Data: b,
	}, nil
}

// Subject is the NATS subject of a pbx event.
func Subject(tenantID, event string) string { return "zc." + tenantID + ".pbx." + event }

// Memory keeps events in memory (dev without NATS, and tests).
type Memory struct {
	Log *slog.Logger
	mu  sync.Mutex
	evs []Envelope
}

func (m *Memory) Publish(_ context.Context, tenantID, event, corr, subject string, data any) {
	env, err := NewEnvelope(tenantID, event, corr, subject, data)
	if err != nil {
		return
	}
	m.mu.Lock()
	m.evs = append(m.evs, env)
	if len(m.evs) > 1000 {
		m.evs = m.evs[len(m.evs)-1000:]
	}
	m.mu.Unlock()
	if m.Log != nil {
		m.Log.Info("event", "subject", Subject(tenantID, event), "subject_id", subject)
	}
}

// Events returns a copy of what was published.
func (m *Memory) Events() []Envelope {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]Envelope(nil), m.evs...)
}

func (m *Memory) Close() {}

// NATS publishes through JetStream so commands survive a consumer restart.
type NATS struct {
	nc  *nats.Conn
	js  jetstream.JetStream
	log *slog.Logger
}

// Connect opens a NATS connection for this service.
func Connect(url, user, pass string) (*nats.Conn, error) {
	opts := []nats.Option{nats.Name("device-provisioning"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	return nats.Connect(url, opts...)
}

// NewNATS ensures stream ZC_PBX exists (created if missing, never modified:
// other pbx-domain publishers may own its settings).
func NewNATS(ctx context.Context, nc *nats.Conn, log *slog.Logger) (*NATS, error) {
	js, err := jetstream.New(nc)
	if err != nil {
		return nil, err
	}
	if _, err := js.Stream(ctx, "ZC_PBX"); errors.Is(err, jetstream.ErrStreamNotFound) {
		_, err = js.CreateStream(ctx, jetstream.StreamConfig{
			Name: "ZC_PBX", Subjects: []string{"zc.*.pbx.>"}, Storage: jetstream.FileStorage,
			MaxAge: 7 * 24 * time.Hour, Duplicates: 2 * time.Minute,
		})
		if err != nil && !errors.Is(err, jetstream.ErrStreamNameAlreadyInUse) {
			return nil, fmt.Errorf("create stream ZC_PBX: %w", err)
		}
	} else if err != nil {
		return nil, fmt.Errorf("stream ZC_PBX: %w", err)
	}
	return &NATS{nc: nc, js: js, log: log}, nil
}

func (p *NATS) Publish(ctx context.Context, tenantID, event, corr, subject string, data any) {
	env, err := NewEnvelope(tenantID, event, corr, subject, data)
	if err != nil {
		p.log.Error("marshal event", "err", err)
		return
	}
	b, _ := json.Marshal(env)
	msg := &nats.Msg{Subject: Subject(tenantID, event), Data: b, Header: nats.Header{}}
	msg.Header.Set(nats.MsgIdHdr, env.ID)
	pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if _, err := p.js.PublishMsg(pctx, msg); err != nil {
		p.log.Error("publish event", "subject", msg.Subject, "err", err)
	}
}

func (p *NATS) Close() {}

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

// ---- Resync after config changes, held while a phone is in a call ----

// CheckSync is the data of zc.<tid>.pbx.cmd.device_check_sync. pbx-control
// turns it into a SIP NOTIFY (Event: check-sync or resync) to the phone's
// registered contact for Extension, matched by MAC where it can.
type CheckSync struct {
	DeviceID  string `json:"device_id"`
	MAC       string `json:"mac"`
	Vendor    string `json:"vendor"`
	Extension string `json:"extension"`
	SIPDomain string `json:"sip_domain"`
	Event     string `json:"event"` // value of the NOTIFY Event header
	// Extensions are all lines of the phone; used here to hold the command
	// while any of them is in a call. Not needed by the consumer.
	Extensions []string `json:"-"`
}

// NotifyEvent is the SIP event each vendor understands for "re-read config".
func NotifyEvent(vendor string) string {
	if vendor == "cisco" {
		return "resync"
	}
	return "check-sync;reboot=false"
}

type pendingSync struct {
	cmd    CheckSync
	tenant string
	corr   string
	since  time.Time
}

// Resyncer sends check-sync commands, deferring them while any line of the
// phone is in a call (from zc.<tid>.call.started/ended).
type Resyncer struct {
	Pub      Publisher
	MaxDefer time.Duration // send anyway after this long (missed call.ended)
	Now      func() time.Time

	mu      sync.Mutex
	busy    map[string]map[string]time.Time // tenant|ext -> call id -> start
	pending map[string]pendingSync          // tenant|device -> command
}

func (r *Resyncer) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Resyncer) init() {
	if r.busy == nil {
		r.busy = map[string]map[string]time.Time{}
		r.pending = map[string]pendingSync{}
	}
}

func (r *Resyncer) isBusy(tenant string, exts []string) bool {
	for _, e := range exts {
		if len(r.busy[tenant+"|"+e]) > 0 {
			return true
		}
	}
	return false
}

// Request sends the command now, or holds it until the phone is idle. It
// reports whether it was sent immediately.
func (r *Resyncer) Request(ctx context.Context, tenant, corr string, cmd CheckSync) bool {
	r.mu.Lock()
	r.init()
	if r.isBusy(tenant, cmd.Extensions) {
		key := tenant + "|" + cmd.DeviceID
		p, ok := r.pending[key]
		if !ok {
			p.since = r.now()
		}
		p.cmd, p.tenant, p.corr = cmd, tenant, corr
		r.pending[key] = p
		r.mu.Unlock()
		return false
	}
	r.mu.Unlock()
	r.Pub.Publish(ctx, tenant, "cmd.device_check_sync", corr, "device/"+cmd.DeviceID, cmd)
	return true
}

// Pending reports whether a device has a held command.
func (r *Resyncer) Pending(tenant, deviceID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.pending[tenant+"|"+deviceID]
	return ok
}

// CallStarted marks extensions busy.
func (r *Resyncer) CallStarted(tenant, callID string, exts []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	for _, e := range exts {
		k := tenant + "|" + e
		if r.busy[k] == nil {
			r.busy[k] = map[string]time.Time{}
		}
		r.busy[k][callID] = r.now()
	}
}

// CallEnded clears extensions and sends commands that were waiting on them.
func (r *Resyncer) CallEnded(ctx context.Context, tenant, callID string, exts []string) {
	r.mu.Lock()
	r.init()
	for _, e := range exts {
		k := tenant + "|" + e
		delete(r.busy[k], callID)
		if len(r.busy[k]) == 0 {
			delete(r.busy, k)
		}
	}
	ready := r.takeReady(false)
	r.mu.Unlock()
	r.send(ctx, ready)
}

// Sweep forgets calls older than 12 hours and sends commands held longer
// than MaxDefer. Run it every minute.
func (r *Resyncer) Sweep(ctx context.Context) {
	r.mu.Lock()
	r.init()
	now := r.now()
	for k, calls := range r.busy {
		for id, t := range calls {
			if now.Sub(t) > 12*time.Hour {
				delete(calls, id)
			}
		}
		if len(calls) == 0 {
			delete(r.busy, k)
		}
	}
	ready := r.takeReady(true)
	r.mu.Unlock()
	r.send(ctx, ready)
}

func (r *Resyncer) takeReady(sweep bool) []pendingSync {
	max := r.MaxDefer
	if max == 0 {
		max = 2 * time.Hour
	}
	var ready []pendingSync
	for k, p := range r.pending {
		if !r.isBusy(p.tenant, p.cmd.Extensions) || (sweep && r.now().Sub(p.since) > max) {
			ready = append(ready, p)
			delete(r.pending, k)
		}
	}
	return ready
}

func (r *Resyncer) send(ctx context.Context, ready []pendingSync) {
	for _, p := range ready {
		r.Pub.Publish(ctx, p.tenant, "cmd.device_check_sync", p.corr, "device/"+p.cmd.DeviceID, p.cmd)
	}
}

// callData is the part of call.started/ended this service reads (ADR 0004).
type callData struct {
	CallID     string   `json:"call_id"`
	Extensions []string `json:"extensions"`
}

// HandleCallEvent applies one call event message to the resyncer. The
// envelope's tenantid must match the subject's tenant.
func (r *Resyncer) HandleCallEvent(ctx context.Context, subject string, body []byte) error {
	// zc.<tid>.call.started (ADR 0004); zc.<tid>.call.call.started is accepted too.
	parts := strings.Split(subject, ".")
	if len(parts) < 4 || len(parts) > 5 || parts[0] != "zc" || parts[2] != "call" {
		return fmt.Errorf("unexpected subject %q", subject)
	}
	tenant, ev := parts[1], parts[len(parts)-1]
	var env struct {
		TenantID string   `json:"tenantid"`
		Data     callData `json:"data"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		return err
	}
	if env.TenantID != tenant {
		return errors.New("tenantid does not match subject")
	}
	if env.Data.CallID == "" {
		return errors.New("call event without call_id")
	}
	switch ev {
	case "started", "answered":
		r.CallStarted(tenant, env.Data.CallID, env.Data.Extensions)
	case "ended":
		r.CallEnded(ctx, tenant, env.Data.CallID, env.Data.Extensions)
	}
	return nil // other call events are not relevant here
}

// SubscribeCalls listens to call events for every tenant.
func (r *Resyncer) SubscribeCalls(nc *nats.Conn, log *slog.Logger) (*nats.Subscription, error) {
	return nc.Subscribe("zc.*.call.>", func(m *nats.Msg) {
		if err := r.HandleCallEvent(context.Background(), m.Subject, m.Data); err != nil {
			log.Debug("call event ignored", "subject", m.Subject, "err", err)
		}
	})
}
