// Package natsio connects the dialer to NATS (ADR 0003, ADR 0012): it sends
// call.cmd.dial and call.cmd.originate to pbx-control, reads call.* and
// queue.contact.* events, queue.stats_updated and pbx.trunk.usage, asks the
// ACD for queue stats, and publishes dialer.* events.
package natsio

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
)

const source = "service/dialer"

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Envelope is a CloudEvents 1.0 structured-mode event (ADR 0003 section 3).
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

// NewEnvelope builds an envelope of type zc.<typ>.
func NewEnvelope(tid, typ, corr, subject string, data any) (Envelope, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{SpecVersion: "1.0", ID: campaign.NewID(), Type: "zc." + typ, Source: source, Time: time.Now().UTC(),
		TenantID: tid, CorrelationID: corr, Subject: subject, DataContentType: "application/json",
		DataSchema: "zc." + typ + "/v1", Data: b}, nil
}

// Stream the dialer owns: facts only, never cmd or stats subjects.
var stream = jetstream.StreamConfig{
	Name:     "ZC_DIALER",
	Subjects: []string{"zc.*.dialer.attempt.*", "zc.*.dialer.campaign.state_changed"},
	MaxAge:   90 * 24 * time.Hour,
}

// Engines resolves tenants' engines.
type Engines interface {
	Engine(ctx context.Context, tid string) (*campaign.Engine, error)
	Existing(tid string) *campaign.Engine
}

// Bus is the dialer's NATS connection. It implements campaign.Placer and
// campaign.Publisher.
type Bus struct {
	NC  *nats.Conn
	JS  jetstream.JetStream
	Log *slog.Logger
	// RequestTimeout bounds command requests (default 2 s, ADR 0005).
	RequestTimeout time.Duration

	events chan outEvent
	drops  atomic.Int64
}

type outEvent struct {
	tid string
	e   campaign.Event
}

// Connect dials NATS and creates the dialer's stream.
func Connect(ctx context.Context, url, user, pass string, log *slog.Logger) (*Bus, error) {
	opts := []nats.Option{nats.Name("dialer"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, err
	}
	js, err := jetstream.New(nc)
	if err != nil {
		nc.Close()
		return nil, err
	}
	sc := stream
	sc.Storage, sc.Duplicates = jetstream.FileStorage, 2*time.Minute
	if _, err := js.CreateOrUpdateStream(ctx, sc); err != nil {
		nc.Close()
		return nil, err
	}
	b := &Bus{NC: nc, JS: js, Log: log, events: make(chan outEvent, 10000)}
	go b.publishLoop(ctx)
	return b, nil
}

// Ready reports whether NATS is connected.
func (b *Bus) Ready() bool { return b.NC.IsConnected() }

// Close drains the connection.
func (b *Bus) Close() { _ = b.NC.Drain() }

// Publish implements campaign.Publisher; it never blocks the engine.
func (b *Bus) Publish(tid string, e campaign.Event) {
	select {
	case b.events <- outEvent{tid, e}:
	default:
		b.drops.Add(1)
		b.Log.Error("event backlog full; dropping event", "type", e.Type)
	}
}

func (b *Bus) publishLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case oe := <-b.events:
			env, err := NewEnvelope(oe.tid, oe.e.Type, oe.e.Corr, oe.e.Subject, oe.e.Data)
			if err != nil {
				b.Log.Error("marshal event", "err", err)
				continue
			}
			body, _ := json.Marshal(env)
			msg := &nats.Msg{Subject: "zc." + oe.tid + "." + oe.e.Type, Data: body, Header: nats.Header{}}
			msg.Header.Set(nats.MsgIdHdr, env.ID)
			if oe.e.CoreOnly {
				err = b.NC.PublishMsg(msg)
			} else {
				pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
				_, err = b.JS.PublishMsg(pctx, msg)
				cancel()
			}
			if err != nil {
				b.Log.Error("publish event", "subject", msg.Subject, "err", err)
			}
		}
	}
}

func (b *Bus) request(ctx context.Context, tid, typ, corr, subject string, data any, out any) error {
	env, err := NewEnvelope(tid, typ, corr, subject, data)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(env)
	timeout := b.RequestTimeout
	if timeout == 0 {
		timeout = 2 * time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	msg, err := b.NC.RequestWithContext(rctx, "zc."+tid+"."+typ, body)
	if err != nil {
		return err
	}
	return json.Unmarshal(msg.Data, out)
}

func replyFromErr(err error) campaign.Reply {
	switch {
	case errors.Is(err, nats.ErrNoResponders):
		return campaign.Reply{Code: "capacity", Message: "pbx-control is not running"}
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, nats.ErrTimeout):
		return campaign.Reply{Code: "timeout", Message: "pbx-control did not answer"}
	}
	return campaign.Reply{Code: "internal", Message: err.Error()}
}

// Dial implements campaign.Placer: zc.<tid>.call.cmd.dial.
func (b *Bus) Dial(ctx context.Context, tid string, r campaign.DialRequest) campaign.Reply {
	var rep campaign.Reply
	if err := b.request(ctx, tid, "call.cmd.dial", r.CallID, "call/"+r.CallID, r, &rep); err != nil {
		return replyFromErr(err)
	}
	return rep
}

// Originate implements campaign.Placer: zc.<tid>.call.cmd.originate.
func (b *Bus) Originate(ctx context.Context, tid string, r campaign.OriginateRequest) campaign.Reply {
	var rep campaign.Reply
	if err := b.request(ctx, tid, "call.cmd.originate", r.Origin.RecordID, "attempt/"+r.Origin.RecordID, r, &rep); err != nil {
		return replyFromErr(err)
	}
	return rep
}

// StatsData is the part of queue.stats_updated the dialer reads.
type StatsData struct {
	QueueID string `json:"queue_id"`
	Agents  struct {
		LoggedIn  int `json:"logged_in"`
		Available int `json:"available"`
		Reserved  int `json:"reserved"`
		OnCall    int `json:"on_call"`
		WrapUp    int `json:"wrap_up"`
		Away      int `json:"away"`
	} `json:"agents"`
	AvgTalkSeconds *float64  `json:"avg_talk_seconds"`
	At             time.Time `json:"at"`
}

func (d StatsData) toStats() campaign.QueueStats {
	ag := pacing.Agents{Available: d.Agents.Available, OnCall: d.Agents.OnCall + d.Agents.Reserved, WrapUp: d.Agents.WrapUp}
	ag.LoggedIn = d.Agents.LoggedIn
	if d.AvgTalkSeconds != nil {
		ag.AvgTalkSeconds = *d.AvgTalkSeconds
	}
	at := d.At
	if at.IsZero() {
		at = time.Now().UTC()
	}
	return campaign.QueueStats{QueueID: d.QueueID, Agents: ag, At: at}
}

// RefreshStats asks the ACD for every queue's stats (zc.<tid>.queue.cmd.stats)
// and feeds them to the engine. Used after start and every 10 s.
func (b *Bus) RefreshStats(ctx context.Context, tid string, e *campaign.Engine) error {
	var rep struct {
		OK     bool        `json:"ok"`
		Code   string      `json:"code"`
		Queues []StatsData `json:"queues"`
	}
	if err := b.request(ctx, tid, "queue.cmd.stats", "", "", map[string]any{}, &rep); err != nil {
		return err
	}
	if !rep.OK {
		return errors.New("queue.cmd.stats: " + rep.Code)
	}
	for _, q := range rep.Queues {
		e.OnQueueStats(q.toStats())
	}
	return nil
}

// eventData is the union of the call and queue event fields the dialer reads.
type eventData struct {
	CallID      string `json:"call_id"`
	ContactID   string `json:"contact_id"`
	Extension   string `json:"extension"`
	Result      string `json:"result"`
	HangupCause string `json:"hangup_cause"`
	Billsec     int    `json:"billsec"`
	Reason      string `json:"reason"`
	// call.ai_started / ai_ended (pbx-control) and voice.ended (voice agent)
	AgentID       string `json:"agent_id"`
	SessionID     string `json:"session_id"`
	Outcome       string `json:"outcome"`
	FlowOutcome   string `json:"flow_outcome"`
	HandoffReason string `json:"handoff_reason"`
	Summary       string `json:"summary"`
	Disclosed     *bool  `json:"disclosed"`
	EndedAt       string `json:"ended_at"`
	Origin        *struct {
		Connector string `json:"connector"`
		RecordID  string `json:"record_id"`
	} `json:"origin"`
}

// kinds maps subjects (after the tenant) to engine event kinds.
var kinds = map[string]string{
	"call.answered":            "answered",
	"call.amd":                 "amd",
	"call.ended":               "ended",
	"call.ai_started":          "ai_started",
	"call.ai_unavailable":      "ai_unavailable",
	"call.ai_ended":            "ai_ended",
	"queue.contact.enqueued":   "enqueued",
	"queue.contact.answered":   "connected",
	"queue.contact.abandoned":  "queue_gave_up",
	"queue.contact.overflowed": "queue_gave_up",
}

// HandleEvent applies one call or queue event. It is exported for tests.
func HandleEvent(ctx context.Context, m Engines, subject string, body []byte) bool {
	tok := strings.SplitN(subject, ".", 3)
	if len(tok) != 3 || tok[0] != "zc" || !uuidRe.MatchString(tok[1]) {
		return false
	}
	tid, rest := tok[1], tok[2]
	if rest == "queue.stats_updated" {
		return handleStats(m, tid, body)
	}
	if rest == "pbx.trunk.usage" {
		return handleTrunkUsage(m, tid, body)
	}
	if rest == "voice.ended" {
		return handleVoiceEnded(ctx, m, tid, body)
	}
	kind, ok := kinds[rest]
	if !ok {
		return false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid || env.Type != "zc."+rest {
		return false
	}
	var d eventData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.CallID == "" {
		return false
	}
	e := m.Existing(tid)
	if e == nil {
		return true // tenant has no campaigns loaded
	}
	ev := campaign.CallEvent{Kind: kind, CallID: d.CallID, At: env.Time, AMD: d.Result, Extension: d.Extension,
		ContactID: d.ContactID, HangupCause: d.HangupCause, Billsec: d.Billsec, Reason: d.Reason,
		AgentID: d.AgentID, SessionID: d.SessionID, Outcome: d.Outcome}
	if d.Origin != nil && d.Origin.Connector == "dialer" {
		ev.AttemptID = d.Origin.RecordID
	}
	if rest == "queue.contact.abandoned" {
		ev.Reason = "caller_hangup"
	}
	e.OnCall(ctx, ev)
	return true
}

// handleVoiceEnded applies the voice agent's end-of-session report to a campaign call (P4-08).
func handleVoiceEnded(ctx context.Context, m Engines, tid string, body []byte) bool {
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid || env.Type != "zc.voice.ended" {
		return false
	}
	var d eventData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.CallID == "" {
		return false
	}
	e := m.Existing(tid)
	if e == nil {
		return true
	}
	ended, _ := time.Parse(time.RFC3339Nano, d.EndedAt)
	if ended.IsZero() {
		ended = env.Time
	}
	e.OnAIResult(ctx, campaign.AIResult{CallID: d.CallID, SessionID: d.SessionID, AgentID: d.AgentID, Outcome: d.Outcome,
		FlowOutcome: d.FlowOutcome, HandoffReason: d.HandoffReason, Summary: d.Summary, Disclosed: d.Disclosed, EndedAt: ended})
	return true
}

func handleStats(m Engines, tid string, body []byte) bool {
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid {
		return false
	}
	var d StatsData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.QueueID == "" {
		return false
	}
	if e := m.Existing(tid); e != nil {
		e.OnQueueStats(d.toStats())
	}
	return true
}

// handleTrunkUsage applies pbx-control's count of the calls on each trunk (every 10 s, ADR 0004).
func handleTrunkUsage(m Engines, tid string, body []byte) bool {
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid || env.Type != "zc.pbx.trunk.usage" {
		return false
	}
	var d struct {
		Trunks []campaign.TrunkUse `json:"trunks"`
	}
	if err := json.Unmarshal(env.Data, &d); err != nil {
		return false
	}
	if e := m.Existing(tid); e != nil {
		e.OnTrunkUsage(d.Trunks, env.Time)
	}
	return true
}

var (
	callSubjects = []string{"zc.*.call.answered", "zc.*.call.amd", "zc.*.call.ended", "zc.*.call.ai_started",
		"zc.*.call.ai_unavailable", "zc.*.call.ai_ended"}
	voiceSubjects = []string{"zc.*.voice.ended"}
	queueSubjects = []string{"zc.*.queue.contact.enqueued", "zc.*.queue.contact.answered", "zc.*.queue.contact.abandoned", "zc.*.queue.contact.overflowed"}
)

// Consume subscribes to call and queue events (JetStream durable consumers
// when the streams exist, with plain subscriptions until then) and to
// queue.stats_updated and pbx.trunk.usage on core NATS.
func (b *Bus) Consume(ctx context.Context, m Engines) error {
	if _, err := b.NC.Subscribe("zc.*.queue.stats_updated", func(msg *nats.Msg) { handleStats2(m, msg) }); err != nil {
		return err
	}
	if _, err := b.NC.Subscribe("zc.*.pbx.trunk.usage", func(msg *nats.Msg) { handleStats2(m, msg) }); err != nil {
		return err
	}
	b.consume(ctx, m, "ZC_CALL", "dialer-call-events", "zc.*.call.*", callSubjects)
	b.consume(ctx, m, "ZC_QUEUE", "dialer-queue-events", "zc.*.queue.contact.*", queueSubjects)
	// AI agent campaigns (P4-08): what the AI did on each call.
	b.consume(ctx, m, "ZC_VOICE", "dialer-voice-events", "zc.*.voice.ended", voiceSubjects)
	return nil
}

func handleStats2(m Engines, msg *nats.Msg) {
	HandleEvent(context.Background(), m, msg.Subject, msg.Data)
}

// consume reads a stream with a durable consumer. Until the stream exists it
// uses one plain wildcard subscription (one subscription keeps the publisher's
// order; HandleEvent ignores subjects it does not use).
func (b *Bus) consume(ctx context.Context, m Engines, streamName, durable, wildcard string, subjects []string) {
	var subs []*nats.Subscription
	sub, err := b.NC.QueueSubscribe(wildcard, durable, func(msg *nats.Msg) { HandleEvent(ctx, m, msg.Subject, msg.Data) })
	if err != nil {
		b.Log.Error("subscribe", "subject", wildcard, "err", err)
	} else {
		subs = append(subs, sub)
	}
	go func() {
		for {
			cons, err := b.JS.CreateOrUpdateConsumer(ctx, streamName, jetstream.ConsumerConfig{
				Durable: durable, FilterSubjects: subjects, AckPolicy: jetstream.AckExplicitPolicy,
				DeliverPolicy: jetstream.DeliverNewPolicy, MaxDeliver: 5, AckWait: 10 * time.Second,
			})
			if err == nil {
				cc, err := cons.Consume(func(msg jetstream.Msg) {
					HandleEvent(ctx, m, msg.Subject(), msg.Data())
					_ = msg.Ack()
				})
				if err == nil {
					for _, s := range subs {
						_ = s.Unsubscribe()
					}
					b.Log.Info("consuming events from stream", "stream", streamName)
					<-ctx.Done()
					cc.Stop()
					return
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(30 * time.Second):
			}
		}
	}()
}

// LogPublisher writes events to the log (no NATS configured).
type LogPublisher struct{ Log *slog.Logger }

// Publish logs the event type.
func (l LogPublisher) Publish(tid string, e campaign.Event) {
	if !e.CoreOnly {
		l.Log.Info("event", "tenant", tid, "type", e.Type, "subject", e.Subject)
	}
}

// NoPlacer refuses every call (no NATS configured).
type NoPlacer struct{}

// Dial refuses.
func (NoPlacer) Dial(context.Context, string, campaign.DialRequest) campaign.Reply {
	return campaign.Reply{Code: "capacity", Message: "NATS is not configured"}
}

// Originate refuses.
func (NoPlacer) Originate(context.Context, string, campaign.OriginateRequest) campaign.Reply {
	return campaign.Reply{Code: "capacity", Message: "NATS is not configured"}
}
