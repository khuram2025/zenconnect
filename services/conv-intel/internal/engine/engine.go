// Package engine is the conversation pipeline: it follows calls (call.*
// events), turns recognised speech into a redacted transcript, runs the
// live copilot (customer sentiment, alerts, knowledge and model
// suggestions, compliance prompts) and, after the call, writes the summary
// and the QA evaluations.
package engine

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/recfile"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/redact"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/sentiment"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// MediaCommander asks the phone system to fork a call's audio to us
// (zc.<tid>.call.cmd.media_stream_start / stop, ADR 0008).
type MediaCommander interface {
	StartMedia(ctx context.Context, tid, callID, url, token string) (streamID string, err error)
	StopMedia(ctx context.Context, tid, callID, streamID string) error
}

// Engine wires the pipeline together.
type Engine struct {
	Store   *store.Store
	Pub     events.Publisher
	Gateway *gateway.Client
	// Actions is the action catalogue the copilot proposes from (P2-11); nil: no proposals.
	Actions  *actions.Client
	Speech   speech.Recognizer
	Media    MediaCommander // nil: no live audio (API and recordings only)
	Log      *slog.Logger
	MediaURL string // where the media gateway connects, e.g. ws://127.0.0.1:8102/media/v1/streams
	TokenKey []byte // HMAC key for media stream tokens
	// RecordingsDir is where call.recording_ready paths are resolved (read-only mount).
	RecordingsDir string
	// RecordingKeys opens encrypted recordings; nil reads plain ones only.
	RecordingKeys   *recfile.Keys
	RecordingTenant string
	RecordingFrom   time.Time
	RecordingSpeech speech.Recognizer
	// VoicemailDir is the read-only voicemail mount; VoicemailSpeech reads messages out as text (voicemail.go).
	VoicemailDir    string
	VoicemailSpeech speech.Recognizer
	// ModelInterval is the minimum time between model suggestion calls per call.
	ModelInterval time.Duration
	// TopicCheckEvery is how often topic surges are checked (P2-14); 0 turns the check off.
	TopicCheckEvery time.Duration

	mu    sync.Mutex
	live  map[string]*liveConv
	jobs  chan struct{}
	model sync.WaitGroup
	seen  seenIDs // digital message ids already stored (redeliveries)
}

type liveConv struct {
	mu          sync.Mutex
	tid         string
	conv        store.Conversation
	settings    store.Settings
	started     time.Time
	recent      []store.Segment
	tracker     sentiment.Tracker
	lastSentPub float64
	sentPubbed  bool
	langs       map[string]int
	redactions  redact.Counts
	complied    map[string]bool
	lastSpeech  time.Time
	silent      bool
	modelBusy   bool
	lastModel   time.Time
	streamID    string
	timers      []*time.Timer
	mixed       bool
	replyBusy   bool           // a suggested reply is being written (P2-09)
	replyNext   *store.Segment // the newest customer sentence that came in meanwhile
	detected    map[string]Chip
	// Live translation (P2-10): the customer's latest language, the call's state, the slots in flight.
	customerLang string
	translation  string
	translateSem chan struct{}
}

func key(tid, callID string) string { return tid + "/" + callID }

// New returns an engine.
func New(st *store.Store, pub events.Publisher, log *slog.Logger) *Engine {
	return &Engine{Store: st, Pub: pub, Log: log, live: map[string]*liveConv{}, jobs: make(chan struct{}, 1), ModelInterval: 8 * time.Second,
		TopicCheckEvery: 5 * time.Minute}
}

// ---------- call events ----------

// OnCallEvent handles an ADR 0004 call event. It returns false to ask for
// redelivery (database unavailable).
func (e *Engine) OnCallEvent(ctx context.Context, ev events.CallEvent) bool {
	var err error
	switch ev.Name {
	case "answered":
		// A person answered directly (an extension, or the agent's own outbound call): follow it
		// like an ACD bridge. Calls answered by the queue, IVR or voicemail have no extension here.
		if ev.Data.AnsweredBy != nil && *ev.Data.AnsweredBy != "" && ev.Data.Direction != "internal" {
			ev.Data.Extension = *ev.Data.AnsweredBy
			err = e.onBridged(ctx, ev)
		}
	case "bridged":
		err = e.onBridged(ctx, ev)
	case "ended":
		err = e.onEnded(ctx, ev)
	case "recording_ready":
		err = e.onRecording(ctx, ev)
	}
	if errors.Is(err, errNotYet) {
		return false
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		e.Log.Error("call event", "event", ev.Name, "tenant", ev.TenantID, "call_id", ev.Data.CallID, "err", err)
		return false
	}
	return true
}

func (e *Engine) onBridged(ctx context.Context, ev events.CallEvent) error {
	st, err := e.Store.Settings(ctx, ev.TenantID)
	if err != nil {
		return err
	}
	if st.Mode == "off" {
		return nil
	}
	conv, err := e.Store.UpsertConversation(ctx, ev.TenantID, store.NewConversation{
		CallID: ev.Data.CallID, AgentExtension: ev.Data.Extension, QueueID: ev.Data.QueueID,
		ContactID: ev.Data.ContactID, Direction: ev.Data.Direction, StartedAt: ev.Time,
	})
	if err != nil {
		return err
	}
	if st.Mode != "live" || conv.Status != "live" {
		return nil
	}
	lc := e.openLive(ev.TenantID, conv, st)
	if e.Media != nil && e.MediaURL != "" {
		go func() {
			sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			id, err := e.Media.StartMedia(sctx, ev.TenantID, conv.CallID, e.MediaURL, e.MediaToken(ev.TenantID, conv.CallID, time.Now().Add(4*time.Hour)))
			if err != nil {
				e.Log.Warn("media stream not started; transcript will come from the recording if there is one", "call_id", conv.CallID, "err", err)
				return
			}
			lc.mu.Lock()
			lc.streamID = id
			lc.mu.Unlock()
			_ = e.Store.SetMediaStream(context.Background(), ev.TenantID, conv.ID, id)
		}()
	}
	return nil
}

func (e *Engine) onEnded(ctx context.Context, ev events.CallEvent) error {
	conv, err := e.Store.ConversationByCall(ctx, ev.TenantID, ev.Data.CallID)
	if err != nil {
		return err // not a call we follow
	}
	st, err := e.Store.Settings(ctx, ev.TenantID)
	if err != nil {
		return err
	}
	ended := ev.Time
	if t, err := time.Parse(time.RFC3339Nano, ev.Data.EndedAt); err == nil {
		ended = t
	}
	var runAt time.Time
	if st.Mode == "live" && ev.Data.Recording && st.RecordingTranscripts != "never" && e.RecordingsDir != "" {
		// A stereo recording is on its way and will give a better transcript: hold the summary and
		// QA for it (they run anyway if it never comes).
		segs, err := e.Store.Segments(ctx, ev.TenantID, conv.ID)
		if err == nil && (len(segs) == 0 || st.RecordingTranscripts == "always" || mixedTranscript(segs)) {
			runAt = time.Now().Add(RecordingWait)
		}
	}
	return e.endConversation(ctx, ev.TenantID, conv, st, ended, st.Mode == "live", runAt)
}

// RecordingWait is how long post-call work waits for a call's recording.
var RecordingWait = 3 * time.Minute

// endConversation closes live state and queues the post-call job.
func (e *Engine) endConversation(ctx context.Context, tid string, conv store.Conversation, st store.Settings, ended time.Time, queue bool, runAt time.Time) error {
	e.mu.Lock()
	lc := e.live[key(tid, conv.CallID)]
	delete(e.live, key(tid, conv.CallID))
	e.mu.Unlock()
	var sent *float64
	red := map[string]int{}
	if lc != nil {
		lc.mu.Lock()
		for _, t := range lc.timers {
			t.Stop()
		}
		if lc.tracker.Count > 0 {
			v := lc.tracker.Value
			sent = &v
		}
		red = countsMap(lc.redactions)
		streamID := lc.streamID
		lc.mu.Unlock()
		if streamID != "" && e.Media != nil {
			go func() {
				sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				_ = e.Media.StopMedia(sctx, tid, conv.CallID, streamID)
			}()
		}
	} else if conv.Redactions != nil {
		red = conv.Redactions
	}
	if err := e.Store.EndConversation(ctx, tid, conv.ID, ended, sent, red, queue, runAt); err != nil {
		return err
	}
	if queue && runAt.IsZero() {
		e.Kick()
	}
	return nil
}

func countsMap(c redact.Counts) map[string]int {
	m := map[string]int{}
	if c.Card > 0 {
		m["card"] = c.Card
	}
	if c.CVV > 0 {
		m["cvv"] = c.CVV
	}
	if c.Expiry > 0 {
		m["expiry"] = c.Expiry
	}
	return m
}

// ---------- live state ----------

func (e *Engine) openLive(tid string, conv store.Conversation, st store.Settings) *liveConv {
	e.mu.Lock()
	defer e.mu.Unlock()
	if lc, ok := e.live[key(tid, conv.CallID)]; ok {
		lc.mu.Lock()
		lc.conv = conv
		lc.mu.Unlock()
		return lc
	}
	lc := &liveConv{tid: tid, conv: conv, settings: st, started: conv.StartedAt, langs: map[string]int{},
		complied: map[string]bool{}, lastSpeech: time.Now()}
	if lc.started.IsZero() || time.Since(lc.started) > time.Hour {
		lc.started = time.Now()
	}
	for _, p := range st.CompliancePrompts {
		if conv.Channel != "voice" {
			break // spoken-disclosure deadlines apply to calls only
		}
		p := p
		wait := time.Until(lc.started.Add(time.Duration(p.WithinSeconds) * time.Second))
		lc.timers = append(lc.timers, time.AfterFunc(wait, func() { e.complianceDue(tid, conv.CallID, p) }))
	}
	e.live[key(tid, conv.CallID)] = lc
	return lc
}

// liveFor returns live state for a call, creating it from the database
// (API ingest, or a restart in the middle of a call).
func (e *Engine) liveFor(ctx context.Context, tid, callID string, create *store.NewConversation) (*liveConv, error) {
	e.mu.Lock()
	lc := e.live[key(tid, callID)]
	e.mu.Unlock()
	if lc != nil {
		return lc, nil
	}
	var conv store.Conversation
	var err error
	if create != nil {
		conv, err = e.Store.UpsertConversation(ctx, tid, *create)
	} else {
		conv, err = e.Store.ConversationByCall(ctx, tid, callID)
	}
	if err != nil {
		return nil, err
	}
	st, err := e.Store.Settings(ctx, tid)
	if err != nil {
		return nil, err
	}
	if conv.Status != "live" {
		return nil, ErrEnded
	}
	return e.openLive(tid, conv, st), nil
}

// ErrEnded means the conversation is over and takes no more segments.
var ErrEnded = errors.New("conversation has ended")

// IsLive reports whether the engine follows the call live (media streams
// are accepted only then).
func (e *Engine) IsLive(tid, callID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, ok := e.live[key(tid, callID)]
	return ok
}

// SetMixed marks a call's audio as mono mixed (speaker unknown).
func (e *Engine) SetMixed(tid, callID string) {
	e.mu.Lock()
	lc := e.live[key(tid, callID)]
	e.mu.Unlock()
	if lc != nil {
		lc.mu.Lock()
		lc.mixed = true
		lc.mu.Unlock()
	}
}

// Languages returns the tenant's language hints for a live call.
func (e *Engine) Languages(tid, callID string) []string {
	e.mu.Lock()
	lc := e.live[key(tid, callID)]
	e.mu.Unlock()
	if lc == nil {
		return []string{"en", "ar"}
	}
	return lc.settings.Languages
}

// OnPremOnly reports the tenant's speech locality setting.
func (e *Engine) OnPremOnly(tid string) bool {
	st, err := e.Store.Settings(context.Background(), tid)
	return err == nil && st.OnPremOnly
}

// ---------- media tokens ----------

// MediaToken signs (tenant, call, expiry) for the media gateway to present.
func (e *Engine) MediaToken(tid, callID string, exp time.Time) string {
	ts := strconv.FormatInt(exp.Unix(), 10)
	m := hmac.New(sha256.New, e.TokenKey)
	m.Write([]byte(tid + "|" + callID + "|" + ts))
	return ts + "." + hex.EncodeToString(m.Sum(nil))
}

// CheckMediaToken verifies a token for (tenant, call).
func (e *Engine) CheckMediaToken(tid, callID, tok string) bool {
	if len(e.TokenKey) == 0 {
		return false
	}
	ts, sig, ok := strings.Cut(tok, ".")
	if !ok {
		return false
	}
	exp, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	want := e.MediaToken(tid, callID, time.Unix(exp, 0))
	return hmac.Equal([]byte(want), []byte(ts+"."+sig))
}

// ---------- segments ----------

// Activity notes that someone is speaking on a live call (clears the
// long-silence alert).
func (e *Engine) Activity(tid, callID string) {
	e.mu.Lock()
	lc := e.live[key(tid, callID)]
	e.mu.Unlock()
	if lc == nil {
		return
	}
	lc.mu.Lock()
	lc.lastSpeech = time.Now()
	wasSilent := lc.silent
	lc.silent = false
	convID := lc.conv.ID
	lc.mu.Unlock()
	if wasSilent {
		e.resolveAlert(context.Background(), lc, convID, "long_silence")
	}
}

// Partial publishes a live partial (core NATS only, never stored).
func (e *Engine) Partial(tid, callID, speaker string, r speech.Result) {
	e.mu.Lock()
	lc := e.live[key(tid, callID)]
	e.mu.Unlock()
	if lc == nil {
		return
	}
	e.Activity(tid, callID)
	if r.Text == "" {
		return
	}
	lc.mu.Lock()
	q := lc.conv.QueueID
	lc.mu.Unlock()
	e.Pub.Publish(tid, events.Event{Name: "live.segment_partial", CallID: callID, CoreOnly: true, Data: map[string]any{
		"call_id": callID, "speaker": speaker, "text": r.Text, "lang": r.Lang, "start_ms": r.StartMS, "end_ms": r.EndMS, "queue_id": q,
	}})
}

// SegmentIn is a final transcript line from any source.
type SegmentIn struct {
	Speaker    string
	Text       string
	Lang       string
	StartMS    int64
	EndMS      int64
	Confidence float64
	// Removed counts card data already taken out upstream (speech.Redacting).
	Removed redact.Counts
}

// AddSegment stores a final line and runs the live analysis. create, when
// set, opens the conversation if it does not exist (API ingest).
func (e *Engine) AddSegment(ctx context.Context, tid, callID string, in SegmentIn, create *store.NewConversation) (store.Segment, error) {
	lc, err := e.liveFor(ctx, tid, callID, create)
	if err != nil {
		return store.Segment{}, err
	}
	lc.mu.Lock()
	if lc.mixed && in.Speaker != "system" {
		in.Speaker = "unknown"
	}
	cardCtx := false
	for _, s := range lc.recent[max(0, len(lc.recent)-2):] {
		cardCtx = cardCtx || redact.HasCardWords(s.Text)
	}
	lc.mu.Unlock()
	text, counts := redact.Text(strings.TrimSpace(in.Text), redact.Options{CardContext: cardCtx})
	if text == "" {
		return store.Segment{}, nil
	}
	seg, err := e.Store.AddSegment(ctx, tid, lc.conv.ID, store.Segment{Speaker: in.Speaker, Text: text, Lang: in.Lang,
		StartMS: in.StartMS, EndMS: max(in.EndMS, in.StartMS), Confidence: float32(in.Confidence)})
	if err != nil {
		return store.Segment{}, err
	}
	lc.mu.Lock()
	lc.redactions.Add(counts)
	lc.redactions.Add(in.Removed)
	lc.recent = append(lc.recent, seg)
	if len(lc.recent) > 40 {
		lc.recent = lc.recent[len(lc.recent)-40:]
	}
	lc.lastSpeech = time.Now()
	if seg.Lang != "" {
		lc.langs[seg.Lang]++
		if lc.langs[seg.Lang] == 3 && (lc.conv.Language == nil || *lc.conv.Language != seg.Lang) {
			l := seg.Lang
			lc.conv.Language = &l
			go func() { _ = e.Store.SetLanguage(context.Background(), tid, lc.conv.ID, l) }()
		}
	}
	conv := lc.conv
	lc.mu.Unlock()
	e.Pub.Publish(tid, events.Event{Name: "segment_transcribed", CallID: callID, Data: map[string]any{
		"call_id": callID, "segment_id": fmt.Sprintf("%s:%d", conv.ID, seg.Seq), "seq": seg.Seq, "speaker": seg.Speaker,
		"text": seg.Text, "lang": seg.Lang, "start_ms": seg.StartMS, "end_ms": seg.EndMS, "confidence": seg.Confidence,
		"agent_extension": conv.AgentExtension, "queue_id": conv.QueueID,
	}})
	e.analyze(ctx, lc, seg)
	return seg, nil
}

// EndAPIConversation ends a conversation that was fed through the API.
func (e *Engine) EndAPIConversation(ctx context.Context, tid, callID string) error {
	conv, err := e.Store.ConversationByCall(ctx, tid, callID)
	if err != nil {
		return err
	}
	if conv.Status == "ended" {
		return ErrEnded
	}
	st, err := e.Store.Settings(ctx, tid)
	if err != nil {
		return err
	}
	return e.endConversation(ctx, tid, conv, st, time.Now(), st.Mode != "off", time.Time{})
}

// Kick wakes the post-call worker.
func (e *Engine) Kick() {
	select {
	case e.jobs <- struct{}{}:
	default:
	}
}

// Wait waits for background model calls (tests).
func (e *Engine) Wait() { e.model.Wait() }
