// Package natsio connects the ACD to NATS (ADR 0003, ADR 0005): it publishes
// queue and agent events, serves zc.<tid>.queue.cmd.*, sends
// zc.<tid>.call.cmd.* to pbx-control and zc.<tid>.conversation.cmd.* to the
// channels service, and consumes call.bridged, call.bridge_failed, call.ended,
// conversation.accepted, conversation.offer_declined and conversation.ended.
package natsio

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
)

const source = "service/acd"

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

// NewEnvelope builds an envelope for type zc.<typ>.
func NewEnvelope(tenantID, typ, corr, subject string, data any) (Envelope, error) {
	b, err := json.Marshal(data)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{
		SpecVersion: "1.0", ID: UUIDv7(), Type: "zc." + typ, Source: source, Time: time.Now().UTC(),
		TenantID: tenantID, CorrelationID: corr, Subject: subject, DataContentType: "application/json",
		DataSchema: "zc." + typ + "/v1", Data: b,
	}, nil
}

// UUIDv7 returns a time-ordered UUID.
func UUIDv7() string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[0:8], uint64(time.Now().UnixMilli())<<16)
	_, _ = rand.Read(b[6:])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// Streams the ACD owns. They capture event subjects only, never cmd subjects.
var streams = []jetstream.StreamConfig{
	{Name: "ZC_QUEUE", Subjects: []string{"zc.*.queue.contact.>"}, MaxAge: 30 * 24 * time.Hour},
	{Name: "ZC_AGENT", Subjects: []string{"zc.*.agent.state_changed"}, MaxAge: 90 * 24 * time.Hour},
}

// Bus is the ACD's NATS connection.
type Bus struct {
	NC  *nats.Conn
	JS  jetstream.JetStream
	Log *slog.Logger
	// RequestTimeout bounds call command requests (default 2 s).
	RequestTimeout time.Duration

	events chan outEvent
	shards []chan outCommand
	drops  atomic.Int64
}

type outEvent struct {
	tid string
	e   engine.Event
}

type outCommand struct {
	tid    string
	c      engine.Command
	failed func(string)
}

// Connect dials NATS and creates the ACD's streams.
func Connect(ctx context.Context, url, user, pass string, log *slog.Logger) (*Bus, error) {
	opts := []nats.Option{nats.Name("acd"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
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
	for _, sc := range streams {
		sc.Storage, sc.Duplicates = jetstream.FileStorage, 2*time.Minute
		if _, err := js.CreateOrUpdateStream(ctx, sc); err != nil {
			nc.Close()
			return nil, fmt.Errorf("create stream %s: %w", sc.Name, err)
		}
	}
	return &Bus{NC: nc, JS: js, Log: log}, nil
}

// Start runs the publisher and command workers until ctx ends.
func (b *Bus) Start(ctx context.Context) {
	b.events = make(chan outEvent, 10000)
	go b.publishLoop(ctx)
	b.shards = make([]chan outCommand, 16)
	for i := range b.shards {
		b.shards[i] = make(chan outCommand, 1000)
		go b.commandLoop(ctx, b.shards[i])
	}
}

// Ready reports whether NATS is connected.
func (b *Bus) Ready() bool { return b.NC.IsConnected() }

// Close drains the connection.
func (b *Bus) Close() { _ = b.NC.Drain() }

// Publish queues an event; it never blocks the engine.
func (b *Bus) Publish(tid string, e engine.Event) {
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
			env, err := NewEnvelope(oe.tid, oe.e.Type, oe.e.CorrelationID, oe.e.Subject, oe.e.Data)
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

// Send queues a call or conversation command. Commands for the same call or
// conversation stay in order.
func (b *Bus) Send(tid string, c engine.Command, failed func(string)) {
	h := fnv.New32a()
	_, _ = h.Write([]byte(c.Key()))
	ch := b.shards[int(h.Sum32())%len(b.shards)]
	select {
	case ch <- outCommand{tid, c, failed}:
	default:
		go failed("backlog_full")
	}
}

// StatsReply answers queue.cmd.stats; each item has the queue.stats_updated data shape.
type StatsReply struct {
	OK     bool                `json:"ok"`
	Queues []engine.QueueStats `json:"queues"`
}

// CommandReply is the reply shape of commands in both directions.
type CommandReply struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

func (b *Bus) commandLoop(ctx context.Context, ch chan outCommand) {
	for {
		select {
		case <-ctx.Done():
			return
		case oc := <-ch:
			code := b.request(ctx, oc)
			if code != "" && oc.c.Action != "cancel_bridge" && oc.c.Action != "cancel_offer" && oc.failed != nil {
				oc.failed(code)
			}
		}
	}
}

func (b *Bus) request(ctx context.Context, oc outCommand) string {
	domain := oc.c.Domain
	if domain == "" {
		domain = "call"
	}
	env, err := NewEnvelope(oc.tid, domain+".cmd."+oc.c.Action, oc.c.Data.ContactID, domain+"/"+oc.c.Key(), oc.c.Data)
	if err != nil {
		return "internal"
	}
	body, _ := json.Marshal(env)
	timeout := b.RequestTimeout
	if timeout == 0 {
		timeout = 2 * time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	msg, err := b.NC.RequestWithContext(rctx, "zc."+oc.tid+"."+domain+".cmd."+oc.c.Action, body)
	if err != nil {
		if errors.Is(err, nats.ErrNoResponders) {
			return "no_responders"
		}
		return "timeout"
	}
	var r CommandReply
	if err := json.Unmarshal(msg.Data, &r); err != nil {
		return "bad_reply"
	}
	if !r.OK {
		if r.Code == "" {
			return "failed"
		}
		return r.Code
	}
	return ""
}

// callsAliveTimeout is longer than RequestTimeout: pbx-control looks up to 200
// calls one by one.
const callsAliveTimeout = 5 * time.Second

// CallsAlive asks pbx-control which of these calls still exist
// (zc.<tid>.pbx.cmd.calls_alive, at most 200). ok is false when there is no
// clear answer; nothing may then be concluded about any of them.
func (b *Bus) CallsAlive(ctx context.Context, tid string, callIDs []string) (alive []string, ok bool) {
	env, err := NewEnvelope(tid, "pbx.cmd.calls_alive", "", "", map[string]any{"call_ids": callIDs})
	if err != nil {
		return nil, false
	}
	body, _ := json.Marshal(env)
	rctx, cancel := context.WithTimeout(ctx, callsAliveTimeout)
	defer cancel()
	msg, err := b.NC.RequestWithContext(rctx, "zc."+tid+".pbx.cmd.calls_alive", body)
	if err != nil {
		return nil, false
	}
	return decodeCallsAlive(msg.Data)
}

func decodeCallsAlive(b []byte) ([]string, bool) {
	var r struct {
		OK    bool      `json:"ok"`
		Alive *[]string `json:"alive"` // nil when missing or null, which is not "none"
	}
	if err := json.Unmarshal(b, &r); err != nil || !r.OK || r.Alive == nil {
		return nil, false
	}
	return *r.Alive, true
}

// ---------------------------------------------------------------------------
// Commands served by the ACD
// ---------------------------------------------------------------------------

// Engines resolves a tenant's engine.
type Engines interface {
	Engine(ctx context.Context, tid string) (*engine.Engine, error)
	Existing(tid string) *engine.Engine
}

// ServeCommands answers zc.*.queue.cmd.* (queue group "acd").
func (b *Bus) ServeCommands(ctx context.Context, m Engines) (*nats.Subscription, error) {
	return b.NC.QueueSubscribe("zc.*.queue.cmd.*", "acd", func(msg *nats.Msg) {
		reply := HandleCommand(ctx, m, msg.Subject, msg.Data)
		b2, _ := json.Marshal(reply)
		if msg.Reply != "" {
			_ = msg.Respond(b2)
		}
	})
}

// HandleCommand decodes and runs one queue command. It is exported for tests.
func HandleCommand(ctx context.Context, m Engines, subject string, body []byte) any {
	tok := strings.Split(subject, ".")
	if len(tok) != 5 || tok[0] != "zc" || tok[2] != "queue" || tok[3] != "cmd" {
		return CommandReply{Code: "invalid", Message: "bad subject"}
	}
	tid, action := tok[1], tok[4]
	if !uuidRe.MatchString(tid) {
		return CommandReply{Code: "invalid", Message: "tenant id in the subject must be a UUID"}
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.Type != "zc.queue.cmd."+action || len(env.Data) == 0 {
		return CommandReply{Code: "invalid", Message: "body must be a CloudEvents envelope of type zc.queue.cmd." + action}
	}
	if env.TenantID != tid {
		return CommandReply{Code: "tenant_mismatch", Message: "tenantid differs from the subject"}
	}
	cctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	e, err := m.Engine(cctx, tid)
	if err != nil {
		return CommandReply{Code: "internal", Message: "tenant could not be loaded"}
	}
	switch action {
	case "enqueue":
		var req engine.EnqueueRequest
		if err := strictDecode(env.Data, &req); err != nil {
			return CommandReply{Code: "invalid", Message: err.Error()}
		}
		return e.Enqueue(req)
	case "agent_state":
		var req struct {
			Extension string `json:"extension"`
			State     string `json:"state"`
			Reason    string `json:"reason"`
		}
		if err := strictDecode(env.Data, &req); err != nil {
			return CommandReply{Code: "invalid", Message: err.Error()}
		}
		return e.SetAgentStateByExtension(req.Extension, engine.AgentState(req.State), req.Reason)
	case "callback":
		var req struct {
			CallID    string `json:"call_id"`
			ContactID string `json:"contact_id"`
		}
		if err := strictDecode(env.Data, &req); err != nil || (req.CallID == "" && req.ContactID == "") {
			return CommandReply{Code: "invalid", Message: "call_id or contact_id is required"}
		}
		return e.RequestCallback(req.CallID, req.ContactID)
	case "position":
		var req struct {
			CallID string `json:"call_id"`
		}
		if err := strictDecode(env.Data, &req); err != nil || req.CallID == "" {
			return CommandReply{Code: "invalid", Message: "call_id is required"}
		}
		return e.CallerPosition(req.CallID)
	case "stats":
		var req struct {
			QueueID string `json:"queue_id"`
		}
		if err := strictDecode(env.Data, &req); err != nil {
			return CommandReply{Code: "invalid", Message: err.Error()}
		}
		qs, ok := e.Stats(req.QueueID)
		if !ok {
			return CommandReply{Code: "unknown_queue", Message: "no such queue"}
		}
		return StatsReply{OK: true, Queues: qs}
	}
	return CommandReply{Code: "invalid", Message: "unknown command " + action}
}

// strictDecode decodes command data. Unknown fields are ignored so that
// producers can add optional fields without a new schema version (ADR 0003).
func strictDecode(b []byte, v any) error {
	if err := json.Unmarshal(b, v); err != nil {
		return fmt.Errorf("data: %w", err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Call events consumed by the ACD
// ---------------------------------------------------------------------------

// CallEventData is the part of call.* event data the ACD reads.
type CallEventData struct {
	CallID      string `json:"call_id"`
	ContactID   string `json:"contact_id"`
	QueueID     string `json:"queue_id"`
	Attempt     int    `json:"attempt"`
	Extension   string `json:"extension"`
	Cause       string `json:"cause"`
	HangupCause string `json:"hangup_cause"`
	Outcome     string `json:"outcome"` // callback_result
}

// HandleCallEvent applies one call event. It returns false when the event
// was malformed (it is then acknowledged and dropped).
func HandleCallEvent(ctx context.Context, m Engines, subject string, body []byte) bool {
	tok := strings.Split(subject, ".")
	if len(tok) != 4 || tok[0] != "zc" || tok[2] != "call" {
		return false
	}
	tid, ev := tok[1], tok[3]
	if !uuidRe.MatchString(tid) {
		return false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid || env.Type != "zc.call."+ev {
		return false
	}
	var d CallEventData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.CallID == "" {
		return false
	}
	e := m.Existing(tid)
	if e == nil {
		// Only tenants with live ACD state care; avoid loading a tenant per call.
		if d.ContactID == "" {
			return true
		}
		var err error
		if e, err = m.Engine(ctx, tid); err != nil {
			return false
		}
	}
	switch ev {
	case "bridged":
		e.CallBridged(d.CallID, d.ContactID, d.Attempt, d.Extension)
	case "bridge_failed":
		e.BridgeFailed(d.CallID, d.ContactID, d.Attempt, d.Extension, d.Cause)
	case "agent_released":
		e.AgentReleased(d.CallID, d.ContactID, d.Extension)
	case "ended":
		e.CallEnded(d.CallID, d.ContactID, d.HangupCause)
	case "callback_result":
		e.CallbackResult(d.ContactID, d.Attempt, d.Outcome, d.CallID, d.Cause)
	}
	return true
}

var callSubjects = []string{"zc.*.call.bridged", "zc.*.call.bridge_failed", "zc.*.call.agent_released", "zc.*.call.ended", "zc.*.call.callback_result"}

// ConversationEventData is the part of conversation.* event data the ACD reads.
type ConversationEventData struct {
	ConversationID string `json:"conversation_id"`
	ContactID      string `json:"contact_id"`
	QueueID        string `json:"queue_id"`
	Attempt        int    `json:"attempt"`
	AgentID        string `json:"agent_id"`
	Cause          string `json:"cause"`
	Reason         string `json:"reason"`
}

// HandleConversationEvent applies one conversation event from the channels
// service. It returns false when the event was malformed.
func HandleConversationEvent(ctx context.Context, m Engines, subject string, body []byte) bool {
	tok := strings.Split(subject, ".")
	if len(tok) != 4 || tok[0] != "zc" || tok[2] != "conversation" {
		return false
	}
	tid, ev := tok[1], tok[3]
	if !uuidRe.MatchString(tid) {
		return false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != tid || env.Type != "zc.conversation."+ev {
		return false
	}
	var d ConversationEventData
	if err := json.Unmarshal(env.Data, &d); err != nil || (d.ConversationID == "" && d.ContactID == "") {
		return false
	}
	if d.ContactID == "" {
		// Not routed by the ACD (for example a bot-only conversation).
		return true
	}
	e := m.Existing(tid)
	if e == nil {
		var err error
		if e, err = m.Engine(ctx, tid); err != nil {
			return false
		}
	}
	switch ev {
	case "accepted":
		e.ConversationAccepted(d.ConversationID, d.ContactID, d.Attempt, d.AgentID)
	case "offer_declined":
		e.ConversationOfferDeclined(d.ConversationID, d.ContactID, d.Attempt, d.AgentID, d.Cause)
	case "ended":
		e.ConversationEnded(d.ConversationID, d.ContactID, d.Reason)
	}
	return true
}

var conversationSubjects = []string{"zc.*.conversation.accepted", "zc.*.conversation.offer_declined", "zc.*.conversation.ended"}

// ConsumeCallEvents reads call events from JetStream stream ZC_CALL with the
// durable consumer "acd-call-events" when that stream exists, so events sent
// while the ACD restarts are not lost; otherwise it falls back to a plain
// subscription and retries JetStream every 30 s.
func (b *Bus) ConsumeCallEvents(ctx context.Context, m Engines) {
	b.consume(ctx, "ZC_CALL", "acd-call-events", callSubjects, func(subject string, data []byte) {
		HandleCallEvent(ctx, m, subject, data)
	})
}

// ConsumeConversationEvents does the same for the channels service's events
// (stream ZC_CONVERSATION, durable consumer "acd-conversation-events").
func (b *Bus) ConsumeConversationEvents(ctx context.Context, m Engines) {
	b.consume(ctx, "ZC_CONVERSATION", "acd-conversation-events", conversationSubjects, func(subject string, data []byte) {
		HandleConversationEvent(ctx, m, subject, data)
	})
}

func (b *Bus) consume(ctx context.Context, stream, durable string, subjects []string, handle func(string, []byte)) {
	var subs []*nats.Subscription
	for _, s := range subjects {
		sub, err := b.NC.QueueSubscribe(s, durable, func(msg *nats.Msg) {
			handle(msg.Subject, msg.Data)
		})
		if err != nil {
			b.Log.Error("subscribe events", "subject", s, "err", err)
		}
		subs = append(subs, sub)
	}
	go func() {
		for {
			cons, err := b.JS.CreateOrUpdateConsumer(ctx, stream, jetstream.ConsumerConfig{
				Durable: durable, FilterSubjects: subjects, AckPolicy: jetstream.AckExplicitPolicy,
				DeliverPolicy: jetstream.DeliverNewPolicy, MaxDeliver: 5, AckWait: 10 * time.Second,
			})
			if err == nil {
				cc, err := cons.Consume(func(msg jetstream.Msg) {
					handle(msg.Subject(), msg.Data())
					_ = msg.Ack()
				})
				if err == nil {
					// JetStream delivery is authoritative now; drop the plain subscriptions
					// so each event is applied once.
					for _, s := range subs {
						if s != nil {
							_ = s.Unsubscribe()
						}
					}
					b.Log.Info("consuming events from stream", "stream", stream)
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

// LogPublisher logs events instead of publishing them (no NATS configured).
type LogPublisher struct{ Log *slog.Logger }

func (p LogPublisher) Publish(tid string, e engine.Event) {
	if e.CoreOnly {
		return
	}
	p.Log.Info("event", "subject", "zc."+tid+"."+e.Type, "correlation_id", e.CorrelationID)
}

// NoCommander fails every command (no NATS configured).
type NoCommander struct{}

func (NoCommander) Send(_ string, _ engine.Command, failed func(string)) { go failed("no_pbx") }
