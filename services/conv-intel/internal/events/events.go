// Package events publishes insight events and consumes call events over NATS
// (ADR 0003 subjects and CloudEvents envelope, ADR 0004 call facts, ADR 0010).
package events

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

const source = "service/conv-intel"

// Envelope is a CloudEvents 1.0 structured-mode message plus ZenConnect's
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

// UUIDv7 returns a time-ordered UUID.
func UUIDv7() string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[0:8], uint64(time.Now().UnixMilli())<<16)
	_, _ = rand.Read(b[6:])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// Event is an insight event to publish.
type Event struct {
	Name     string // e.g. "segment_transcribed" -> zc.<tid>.insight.segment_transcribed
	CallID   string // correlation id and subject call/<call_id>
	Data     any
	CoreOnly bool // live partials: core NATS, not stored
}

// Subject returns the NATS subject for tenant tid.
func (e Event) Subject(tid string) string { return "zc." + tid + ".insight." + e.Name }

// Envelope wraps the event.
func (e Event) Envelope(tid string) (Envelope, []byte, error) {
	data, err := json.Marshal(e.Data)
	if err != nil {
		return Envelope{}, nil, err
	}
	env := Envelope{SpecVersion: "1.0", ID: UUIDv7(), Type: "zc.insight." + e.Name, Source: source, Time: time.Now().UTC(),
		TenantID: tid, CorrelationID: e.CallID, DataContentType: "application/json",
		DataSchema: "zc.insight." + e.Name + "/v1", Data: data}
	if e.CallID != "" {
		env.Subject = "call/" + e.CallID
	}
	b, err := json.Marshal(env)
	return env, b, err
}

// Publisher sends insight events.
type Publisher interface {
	Publish(tid string, e Event)
}

// LogPublisher logs event names (no NATS configured). It never logs data,
// which holds transcript text.
type LogPublisher struct{ Log *slog.Logger }

func (p LogPublisher) Publish(tid string, e Event) {
	if !e.CoreOnly {
		p.Log.Debug("event", "subject", e.Subject(tid))
	}
}

// Recorder keeps events in memory (tests).
type Recorder struct {
	C chan Recorded
}

// Recorded is one published event.
type Recorded struct {
	TenantID string
	Event    Event
}

func (r *Recorder) Publish(tid string, e Event) {
	select {
	case r.C <- Recorded{tid, e}:
	default:
	}
}

// Stream is the insight stream: event subjects only (four tokens), never
// commands or live partials (ADR 0003 section 2).
var Stream = jetstream.StreamConfig{
	Name: "ZC_INSIGHT", Subjects: []string{"zc.*.insight.*"}, MaxAge: 30 * 24 * time.Hour,
	Storage: jetstream.FileStorage, Duplicates: 2 * time.Minute,
}

// Bus is the NATS connection.
type Bus struct {
	NC     *nats.Conn
	JS     jetstream.JetStream
	Log    *slog.Logger
	events chan outEvent
}

type outEvent struct {
	tid string
	e   Event
}

// Connect dials NATS and creates ZC_INSIGHT.
func Connect(ctx context.Context, url, user, pass string, log *slog.Logger) (*Bus, error) {
	opts := []nats.Option{nats.Name("conv-intel"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second)}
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
	if _, err := js.CreateOrUpdateStream(ctx, Stream); err != nil {
		nc.Close()
		return nil, fmt.Errorf("create stream %s: %w", Stream.Name, err)
	}
	return &Bus{NC: nc, JS: js, Log: log, events: make(chan outEvent, 10000)}, nil
}

// Start runs the publisher until ctx ends.
func (b *Bus) Start(ctx context.Context) { go b.publishLoop(ctx) }

// Ready reports whether NATS is connected.
func (b *Bus) Ready() bool { return b.NC.IsConnected() }

// Close drains the connection.
func (b *Bus) Close() { _ = b.NC.Drain() }

// Publish queues an event (non-blocking; drops with a log when full).
func (b *Bus) Publish(tid string, e Event) {
	select {
	case b.events <- outEvent{tid, e}:
	default:
		b.Log.Warn("event queue full, dropped", "subject", e.Subject(tid))
	}
}

func (b *Bus) publishLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case oe := <-b.events:
			env, body, err := oe.e.Envelope(oe.tid)
			if err != nil {
				b.Log.Error("encode event", "err", err)
				continue
			}
			subj := oe.e.Subject(oe.tid)
			if oe.e.CoreOnly {
				_ = b.NC.Publish(subj, body)
				continue
			}
			msg := &nats.Msg{Subject: subj, Data: body, Header: nats.Header{}}
			msg.Header.Set(nats.MsgIdHdr, env.ID)
			for attempt := 0; attempt < 5; attempt++ {
				pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
				_, err = b.JS.PublishMsg(pctx, msg)
				cancel()
				if err == nil || ctx.Err() != nil {
					break
				}
				time.Sleep(time.Duration(attempt+1) * 200 * time.Millisecond)
			}
			if err != nil {
				b.Log.Error("publish event", "subject", subj, "err", err)
			}
		}
	}
}

// ---------- call events in ----------

// CallEvent is the part of an ADR 0004 call event this service uses.
type CallEvent struct {
	TenantID string
	Name     string // started, answered, bridged, ended, recording_ready, ...
	EventID  string
	Time     time.Time
	Data     CallData
}

// CallData holds the fields of call.* events used here.
type CallData struct {
	CallID      string   `json:"call_id"`
	Direction   string   `json:"direction"`
	ContactID   string   `json:"contact_id"`
	QueueID     string   `json:"queue_id"`
	Extension   string   `json:"extension"`
	Extensions  []string `json:"extensions"`
	AnsweredBy  *string  `json:"answered_by_extension"`
	StartedAt   string   `json:"started_at"`
	EndedAt     string   `json:"ended_at"`
	DurationSec float64  `json:"duration_sec"`
	Recording   bool     `json:"recording"`
	Path        string   `json:"path"`
	Channels    int      `json:"channels"`
	// recording_ready (ADR 0021): what each channel holds, left first
	ChannelRoles []string `json:"channel_roles"`
}

var tidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ParseCallEvent checks the envelope (tenant in subject = tenantid) and
// decodes it. ok is false for anything malformed, which is dropped.
func ParseCallEvent(subject string, body []byte) (CallEvent, bool) {
	parts := strings.Split(subject, ".")
	if len(parts) != 4 || parts[0] != "zc" || parts[2] != "call" || !tidRe.MatchString(parts[1]) {
		return CallEvent{}, false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != parts[1] || env.Type != "zc.call."+parts[3] {
		return CallEvent{}, false
	}
	var d CallData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.CallID == "" || len(d.CallID) > 100 {
		return CallEvent{}, false
	}
	return CallEvent{TenantID: parts[1], Name: parts[3], EventID: env.ID, Time: env.Time, Data: d}, true
}

// CallSubjects are the call events consumed.
var CallSubjects = []string{"zc.*.call.answered", "zc.*.call.bridged", "zc.*.call.ended", "zc.*.call.recording_ready"}

// ConsumeCalls delivers call events from ZC_CALL with durable consumer
// "conv-intel-calls" once that stream exists; until then (or without
// JetStream) from a plain queue subscription. handle returns false to have
// the message redelivered.
func (b *Bus) ConsumeCalls(ctx context.Context, handle func(CallEvent) bool) {
	consume(ctx, b, "ZC_CALL", "conv-intel-calls", CallSubjects, ParseCallEvent, handle)
}

// ConsumeConversations delivers digital conversation events (ADR 0009) from
// ZC_CONVERSATION with durable consumer "conv-intel-conversations", the
// same way as ConsumeCalls.
func (b *Bus) ConsumeConversations(ctx context.Context, handle func(ConversationEvent) bool) {
	consume(ctx, b, "ZC_CONVERSATION", "conv-intel-conversations", ConversationSubjects, ParseConversationEvent, handle)
}

func consume[T any](ctx context.Context, b *Bus, stream, durable string, subjects []string,
	parse func(string, []byte) (T, bool), handle func(T) bool) {
	var subs []*nats.Subscription
	for _, s := range subjects {
		sub, err := b.NC.QueueSubscribe(s, durable, func(msg *nats.Msg) {
			if ev, ok := parse(msg.Subject, msg.Data); ok {
				handle(ev)
			}
		})
		if err != nil {
			b.Log.Error("subscribe", "subject", s, "err", err)
		}
		subs = append(subs, sub)
	}
	go func() {
		for {
			cons, err := b.JS.CreateOrUpdateConsumer(ctx, stream, jetstream.ConsumerConfig{
				Durable: durable, FilterSubjects: subjects, AckPolicy: jetstream.AckExplicitPolicy,
				DeliverPolicy: jetstream.DeliverNewPolicy, MaxDeliver: 5, AckWait: 30 * time.Second,
			})
			if err == nil {
				cc, err := cons.Consume(func(msg jetstream.Msg) {
					ev, ok := parse(msg.Subject(), msg.Data())
					if !ok {
						_ = msg.Term()
						return
					}
					if handle(ev) {
						_ = msg.Ack()
					} else {
						_ = msg.NakWithDelay(5 * time.Second)
					}
				})
				if err == nil {
					for _, s := range subs {
						if s != nil {
							_ = s.Unsubscribe()
						}
					}
					b.Log.Info("consuming events from stream", "stream", stream, "durable", durable)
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

// ---------- digital conversation events in (ADR 0009) ----------

// ConversationEvent is the part of a channels event this service uses.
type ConversationEvent struct {
	TenantID string
	Name     string // message_received, message_sent, accepted, ended
	EventID  string
	Time     time.Time
	Data     ConversationData
}

// ConversationData holds the fields of conversation.* events used here.
type ConversationData struct {
	ConversationID string          `json:"conversation_id"`
	MessageID      string          `json:"message_id"`
	Channel        string          `json:"channel"`
	Author         string          `json:"author"`
	Text           string          `json:"text"`
	Subject        string          `json:"subject"`
	SentAt         string          `json:"sent_at"`
	ContactID      string          `json:"contact_id"`
	QueueID        string          `json:"queue_id"`
	AgentID        string          `json:"agent_id"`
	Reason         string          `json:"reason"`
	AIAgentID      string          `json:"ai_agent_id"` // message_sent by the AI agent: its registry id
	AI             *ConversationAI `json:"ai"`          // ended: the AI agent's session on it, if one worked on it
}

// ConversationAI is the AI agent's session summary on conversation.ended (channels, migration 100).
type ConversationAI struct {
	AgentID        string `json:"agent_id"`
	State          string `json:"state"`
	Outcome        string `json:"outcome"` // resolved, handed_over, taken_over, abandoned
	HandoverReason string `json:"handover_reason"`
	Language       string `json:"language"`
	Turns          int    `json:"turns"`
	ToolCalls      int    `json:"tool_calls"`
	ToolsDenied    int    `json:"tools_denied"`
	ToolsFailed    int    `json:"tools_failed"`
}

// ConversationSubjects are the conversation events consumed.
var ConversationSubjects = []string{"zc.*.conversation.message_received", "zc.*.conversation.message_sent",
	"zc.*.conversation.accepted", "zc.*.conversation.ended"}

// ParseConversationEvent checks the envelope and decodes it like
// ParseCallEvent.
func ParseConversationEvent(subject string, body []byte) (ConversationEvent, bool) {
	parts := strings.Split(subject, ".")
	if len(parts) != 4 || parts[0] != "zc" || parts[2] != "conversation" || !tidRe.MatchString(parts[1]) {
		return ConversationEvent{}, false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != parts[1] || env.Type != "zc.conversation."+parts[3] {
		return ConversationEvent{}, false
	}
	var d ConversationData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.ConversationID == "" || len(d.ConversationID) > 100 {
		return ConversationEvent{}, false
	}
	return ConversationEvent{TenantID: parts[1], Name: parts[3], EventID: env.ID, Time: env.Time, Data: d}, true
}

// Request sends a command (CloudEvents envelope) and decodes the reply.
func (b *Bus) Request(ctx context.Context, tid, action, callID string, data any, reply any) error {
	ev := Event{Name: "cmd." + action, CallID: callID, Data: data}
	env, _, err := ev.Envelope(tid)
	if err != nil {
		return err
	}
	env.Type = "zc.call.cmd." + action
	env.DataSchema = "zc.call.cmd." + action + "/v1"
	body, _ := json.Marshal(env)
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	msg, err := b.NC.RequestWithContext(rctx, "zc."+tid+".call.cmd."+action, body)
	if err != nil {
		return err
	}
	return json.Unmarshal(msg.Data, reply)
}

// Serve answers requests zc.<tid>.insight.cmd.<action>. handle gets the envelope's data and returns the reply;
// at most limit requests run at once, more wait their turn.
func (b *Bus) Serve(ctx context.Context, action string, limit int, handle func(ctx context.Context, tid string, data json.RawMessage) any) error {
	slots := make(chan struct{}, limit)
	sub, err := b.NC.QueueSubscribe("zc.*.insight.cmd."+action, "conv-intel", func(m *nats.Msg) {
		parts := strings.Split(m.Subject, ".")
		var env Envelope
		if len(parts) != 5 || json.Unmarshal(m.Data, &env) != nil || env.TenantID != parts[1] ||
			env.Type != "zc.insight.cmd."+action || !tidRe.MatchString(env.TenantID) {
			_ = m.Respond([]byte(`{"ok":false,"code":"invalid"}`))
			return
		}
		go func() {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-slots }()
			body, err := json.Marshal(handle(ctx, env.TenantID, env.Data))
			if err == nil {
				_ = m.Respond(body)
			}
		}()
	})
	if err != nil {
		return err
	}
	go func() { <-ctx.Done(); _ = sub.Unsubscribe() }()
	return nil
}

// ---------- AI voice sessions (ADR 0011 section 4) ----------

// VoiceEvent is the part of a voice runtime event used to score AI-handled calls.
type VoiceEvent struct {
	TenantID string
	Name     string // started, utterance, ended, tool_failed, tool_denied, provider_failed
	EventID  string
	Time     time.Time
	Data     VoiceData
}

// VoiceData holds the fields of voice.* events used here (no tool arguments: the runtime never sends them).
type VoiceData struct {
	SessionID     string `json:"session_id"`
	CallID        string `json:"call_id"`
	AgentID       string `json:"agent_id"`
	Role          string `json:"role"` // utterance: caller or agent
	Text          string `json:"text"`
	Language      string `json:"language"`
	ContactID     string `json:"contact_id"`
	Direction     string `json:"direction"`
	StartedAt     string `json:"started_at"`
	EndedAt       string `json:"ended_at"`
	Outcome       string `json:"outcome"` // contained, handoff, abandoned, error
	HandoffReason string `json:"handoff_reason"`
	HandoffQueue  string `json:"handoff_queue"`
	Disclosed     *bool  `json:"disclosed"`
	Turns         int    `json:"turns"`
	ToolsCalled   int    `json:"tools_called"`
}

// VoiceSubjects are the voice runtime events consumed.
var VoiceSubjects = []string{"zc.*.voice.started", "zc.*.voice.utterance", "zc.*.voice.ended",
	"zc.*.voice.tool_failed", "zc.*.voice.tool_denied", "zc.*.voice.provider_failed"}

// ParseVoiceEvent checks the envelope and decodes it like ParseCallEvent.
func ParseVoiceEvent(subject string, body []byte) (VoiceEvent, bool) {
	parts := strings.Split(subject, ".")
	if len(parts) != 4 || parts[0] != "zc" || parts[2] != "voice" || !tidRe.MatchString(parts[1]) {
		return VoiceEvent{}, false
	}
	var env Envelope
	if err := json.Unmarshal(body, &env); err != nil || env.TenantID != parts[1] || env.Type != "zc.voice."+parts[3] {
		return VoiceEvent{}, false
	}
	var d VoiceData
	if err := json.Unmarshal(env.Data, &d); err != nil || d.SessionID == "" || len(d.SessionID) > 90 {
		return VoiceEvent{}, false
	}
	return VoiceEvent{TenantID: parts[1], Name: parts[3], EventID: env.ID, Time: env.Time, Data: d}, true
}

// ConsumeVoice delivers AI voice session events from ZC_VOICE (created by the voice runtime) with
// durable consumer "conv-intel-voice", the same way as ConsumeCalls.
func (b *Bus) ConsumeVoice(ctx context.Context, handle func(VoiceEvent) bool) {
	consume(ctx, b, "ZC_VOICE", "conv-intel-voice", VoiceSubjects, ParseVoiceEvent, handle)
}
