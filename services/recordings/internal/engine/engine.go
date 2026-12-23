// Package engine applies the recording policy to live calls, carries out
// people's start / pause / resume / stop requests, indexes finished files
// and deletes them when their retention ends (ADR 0021).
package engine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/events"
	"github.com/khuram2025/zenconnect/services/recordings/internal/policy"
	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// Commander sends call.cmd.* requests to pbx-control.
type Commander interface {
	Request(ctx context.Context, tid, action, callID string, data any, reply any) error
}

// CmdReply is pbx-control's answer to call.cmd.recording.
type CmdReply struct {
	OK           bool     `json:"ok"`
	Code         string   `json:"code"`
	Message      string   `json:"message"`
	Path         string   `json:"path"`  // relative to the recordings volume
	State        string   `json:"state"` // recording, paused, stopped
	Already      bool     `json:"already"`
	ChannelRoles []string `json:"channel_roles"`
}

// Engine holds live call state.
type Engine struct {
	Store         *store.Store
	Pub           events.Publisher
	Cmd           Commander // nil: no NATS, nothing is started
	Log           *slog.Logger
	Capacity      *Capacity
	RecordingsDir string // read-write mount of the recordings volume; empty = no file work
	Keys          *recfile.Keys
	EncryptMode   string // EncryptOff, EncryptOn or EncryptReverse
	// Now is for tests.
	Now func() time.Time

	mu      sync.Mutex
	calls   map[string]*Call // tenant/call_id -> live call
	encWake chan struct{}
	// checking counts per tenant the files found in the wanted form since the start, -1 when all were looked at; nil once
	// every tenant is done.
	checking map[string]int
	files    sync.Mutex           // held while a file is rewritten or deleted
	onCall   map[string]time.Time // tenant/call_id/extension -> when the phone system last said it is on the call
}

// Call is what the engine knows about a live call.
type Call struct {
	TenantID   string
	CallID     string
	Direction  string
	QueueID    string
	Agent      string   // the extension that answered (or the ACD agent)
	Extensions []string // every extension seen on the call
	Seen       time.Time
	Ended      time.Time // zero while the call is live
}

func key(tid, callID string) string { return tid + "/" + callID }

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

// LiveCall returns a copy of a live call, if known.
func (e *Engine) LiveCall(tid, callID string) (Call, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	c, ok := e.calls[key(tid, callID)]
	if !ok || !c.Ended.IsZero() {
		return Call{}, false
	}
	cp := *c
	cp.Extensions = slices.Clone(c.Extensions)
	return cp, true
}

func (e *Engine) track(ev events.CallEvent) *Call {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.calls == nil {
		e.calls = map[string]*Call{}
	}
	k := key(ev.TenantID, ev.Data.CallID)
	c, ok := e.calls[k]
	if !ok {
		c = &Call{TenantID: ev.TenantID, CallID: ev.Data.CallID}
		e.calls[k] = c
	}
	c.Seen = e.now()
	if ev.Data.Direction != "" {
		c.Direction = ev.Data.Direction
	}
	if ev.Data.QueueID != "" {
		c.QueueID = ev.Data.QueueID
	}
	addExt := func(x string) {
		if x != "" && !slices.Contains(c.Extensions, x) {
			c.Extensions = append(c.Extensions, x)
		}
	}
	for _, x := range ev.Data.Extensions {
		addExt(x)
	}
	if ev.Data.AnsweredBy != nil && *ev.Data.AnsweredBy != "" {
		c.Agent = *ev.Data.AnsweredBy
		addExt(c.Agent)
	}
	if ev.Name == "bridged" && ev.Data.Extension != "" {
		c.Agent = ev.Data.Extension
		addExt(c.Agent)
	}
	cp := *c
	cp.Extensions = slices.Clone(c.Extensions)
	return &cp
}

// ended keeps an ended call for the last parts of its screen recording, and drops calls that ended longer ago.
func (e *Engine) ended(ev events.CallEvent) {
	at, err := time.Parse(time.RFC3339, ev.Data.EndedAt)
	if err != nil {
		at = e.now()
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if c, ok := e.calls[key(ev.TenantID, ev.Data.CallID)]; ok && c.Ended.IsZero() {
		c.Ended = at
	}
	for k, c := range e.calls {
		if !c.Ended.IsZero() && e.now().Sub(c.Ended) > uploadGrace {
			delete(e.calls, k)
		}
	}
	for k, t := range e.onCall {
		if e.now().Sub(t) > 2*uploadGrace {
			delete(e.onCall, k)
		}
	}
}

// HandleCall processes one call event. It returns false to have the event
// redelivered (database unavailable).
func (e *Engine) HandleCall(ctx context.Context, ev events.CallEvent) bool {
	switch ev.Name {
	case "answered", "bridged":
		c := e.track(ev)
		// A call answered by an application (queue music, IVR, voicemail, AI agent) is
		// not recorded until a person joins; for ACD calls that is call.bridged.
		if ev.Name == "answered" && c.Agent == "" {
			return true
		}
		if c.Direction == "" {
			c.Direction = "inbound"
		}
		return e.applyPolicy(ctx, *c)
	case "ended":
		e.ended(ev)
		return true
	case "payment_pause":
		return e.onPaymentPause(ctx, ev)
	case "recording_ready":
		return e.onReady(ctx, ev)
	}
	return true
}

func (e *Engine) applyPolicy(ctx context.Context, c Call) bool {
	pr, err := e.Store.Policy(ctx, c.TenantID)
	if err != nil {
		e.Log.Warn("policy", "tenant", c.TenantID, "err", err)
		return false
	}
	d := pr.Policy.Decide(policy.Call{Direction: c.Direction, QueueID: c.QueueID, Extensions: c.Extensions})
	if !d.Record {
		e.Log.Debug("not recording", "call_id", c.CallID, "why", d.Reason)
		return true
	}
	_, err = e.start(ctx, c, "policy", "policy")
	if err != nil && !errors.Is(err, ErrCommand) && !errors.Is(err, ErrCapacity) {
		return false
	}
	return true
}

// ErrCommand wraps a refusal or failure from pbx-control.
var ErrCommand = errors.New("phone system refused")

// ErrPCIPaused means a payment pause masks the recording; it resumes when the
// payment step ends (pbx-control pci_resume), not on request.
var ErrPCIPaused = errors.New("recording held by a payment pause")

// ErrNoPhoneSystem means there is no NATS connection to pbx-control.
var ErrNoPhoneSystem = errors.New("phone system not connected")

func (e *Engine) command(ctx context.Context, tid, callID string, action policy.Action, reason string) (CmdReply, error) {
	if e.Cmd == nil {
		return CmdReply{}, ErrNoPhoneSystem
	}
	var r CmdReply
	if err := e.Cmd.Request(ctx, tid, "recording", callID, map[string]any{"call_id": callID, "action": string(action), "reason": reason}, &r); err != nil {
		return r, fmt.Errorf("%w: %v", ErrCommand, err)
	}
	if !r.OK {
		if r.Code == "pci_paused" {
			return r, ErrPCIPaused
		}
		return r, fmt.Errorf("%w: %s: %s", ErrCommand, r.Code, r.Message)
	}
	return r, nil
}

func (e *Engine) start(ctx context.Context, c Call, reason, actor string) (store.Recording, error) {
	limits, err := e.Storage(ctx, c.TenantID)
	if err != nil || (limits.Status != "ready" && limits.Status != "disabled") {
		e.Log.Warn("recording start declined", "call_id", c.CallID, "capacity", limits.Status, "err", err)
		if auditErr := e.Store.AddEvent(ctx, c.TenantID, "", c.CallID, "start_failed", actor, map[string]any{"code": limits.Status, "reason": reason}); auditErr != nil {
			e.Log.Error("capacity audit failed", "err", auditErr)
		}
		return store.Recording{}, fmt.Errorf("%w: %s", ErrCapacity, limits.Status)
	}
	r, err := e.command(ctx, c.TenantID, c.CallID, policy.Start, reason)
	if err != nil {
		e.Log.Info("recording start failed", "call_id", c.CallID, "err", err)
		if errors.Is(err, ErrCommand) && r.Code != "call_gone" {
			_ = e.Store.AddEvent(ctx, c.TenantID, "", c.CallID, "start_failed", actor, map[string]any{"code": r.Code, "reason": reason})
		}
		return store.Recording{}, err
	}
	if r.Path == "" {
		return store.Recording{}, fmt.Errorf("%w: no path in reply", ErrCommand)
	}
	if r.Already && reason == "policy" {
		// Started earlier (by this service, a person or the extension's own setting).
		reason = "extension_setting"
		if recs, err := e.Store.ByCall(ctx, c.TenantID, c.CallID); err == nil {
			for _, x := range recs {
				if x.Path == r.Path {
					return x, nil
				}
			}
		}
	}
	rec, created, err := e.Store.Started(ctx, c.TenantID, store.NewRecording{
		CallID: c.CallID, Path: r.Path, Reason: reason, Direction: c.Direction, ChannelRoles: r.ChannelRoles,
		QueueID: c.QueueID, AgentExtension: c.Agent, Extensions: c.Extensions, StartedBy: actor,
		Running: r.Already,
	}, actor)
	if err != nil {
		return rec, err
	}
	if r.State == "paused" && rec.Status == "recording" {
		rec, _ = e.Store.SetLiveStatus(ctx, c.TenantID, rec.ID, "paused", "pbx-control", nil)
	}
	if created {
		e.Publish(c.TenantID, "started", rec, actor)
	}
	return rec, nil
}

// Publish sends a recording event.
func (e *Engine) Publish(tid, name string, r store.Recording, actor string) {
	if e.Pub == nil {
		return
	}
	data := map[string]any{
		"recording_id": r.ID, "call_id": r.CallID, "status": r.Status, "reason": r.Reason, "actor": actor,
		"agent_extension": r.AgentExtension, "extensions": r.Extensions, "queue_id": r.QueueID, "direction": r.Direction,
	}
	if name == "ready" {
		data["duration_sec"] = r.DurationSec
		data["channels"] = r.Channels
		data["channel_roles"] = r.ChannelRoles
	}
	e.Pub.Publish(tid, events.Event{Name: name, CallID: r.CallID, Data: data})
}

// ---------- people's actions ----------

// ErrNotLive means the call is not a live call this service knows.
var ErrNotLive = errors.New("not a live call")

// ErrNotRecording means pause / resume / stop on a call without a recording.
var ErrNotRecording = errors.New("call is not being recorded")

// ErrState means the action does not fit the recording's state.
var ErrState = errors.New("recording is not in a state for this action")

// Act carries out a person's action on a live call. actor is the person's
// subject (user id), kept in the audit trail.
func (e *Engine) Act(ctx context.Context, tid, callID string, a policy.Action, actor string) (store.Recording, error) {
	c, ok := e.LiveCall(tid, callID)
	if !ok {
		return store.Recording{}, ErrNotLive
	}
	live := e.liveRecording(ctx, tid, callID)
	switch a {
	case policy.Start:
		if live != nil {
			return *live, nil
		}
		return e.start(ctx, c, "on_demand", actor)
	}
	if live == nil {
		return store.Recording{}, ErrNotRecording
	}
	switch {
	case a == policy.Pause && live.Status != "recording", a == policy.Resume && live.Status != "paused":
		return *live, ErrState
	}
	// The screen stops first and starts last: what a person hides from the call recording must not be on it.
	kind := map[policy.Action]string{policy.Pause: "agent", policy.Resume: "agent", policy.Stop: "stopped"}[a]
	var holdErr error
	if a != policy.Resume {
		holdErr = e.hold(ctx, tid, callID, kind, e.now(), actor)
	}
	if _, err := e.command(ctx, tid, callID, a, "on_demand"); err != nil {
		if a != policy.Resume {
			_ = e.Store.ClosePause(ctx, tid, callID, kind, e.now(), actor) // still being recorded
		}
		return *live, err
	}
	if holdErr != nil { // the call recording is held all the same
		return *live, holdErr
	}
	if a == policy.Resume {
		if err := e.Store.ClosePause(ctx, tid, callID, kind, e.now(), actor); err != nil {
			e.Log.Warn("pause not closed: the screen stays off for this call", "call_id", callID, "err", err)
		}
	}
	action := map[policy.Action]string{policy.Pause: "paused", policy.Resume: "resumed", policy.Stop: "stopped"}[a]
	rec, err := e.Store.SetLiveStatus(ctx, tid, live.ID, action, actor, nil)
	if err != nil {
		return *live, err
	}
	e.Publish(tid, action, rec, actor)
	return rec, nil
}

// liveRecording is the call's recording that is still being written.
func (e *Engine) liveRecording(ctx context.Context, tid, callID string) *store.Recording {
	recs, err := e.Store.ByCall(ctx, tid, callID)
	if err != nil {
		return nil
	}
	for i := len(recs) - 1; i >= 0; i-- {
		if recs[i].Status == "recording" || recs[i].Status == "paused" {
			return &recs[i]
		}
	}
	return nil
}

// LiveState is what the desktop shows for a call.
type LiveState struct {
	Live  bool   `json:"live"`
	State string `json:"state"` // none, recording, paused, stopped
	// Payment is true while a payment step holds the recording; it goes on by itself afterwards.
	Payment   bool             `json:"payment"`
	Recording *store.Recording `json:"recording"`
}

// State returns the recording state of a call.
func (e *Engine) State(ctx context.Context, tid, callID string) (LiveState, error) {
	_, live := e.LiveCall(tid, callID)
	recs, err := e.Store.ByCall(ctx, tid, callID)
	if err != nil {
		return LiveState{}, err
	}
	st := LiveState{Live: live, State: "none"}
	if len(recs) > 0 {
		r := recs[len(recs)-1]
		st.Recording = &r
		switch r.Status {
		case "recording", "paused":
			st.State = r.Status
		default:
			st.State = "stopped"
		}
	}
	if live && (st.State == "recording" || st.State == "paused") {
		held, err := e.Store.Pauses(ctx, tid, callID)
		if err != nil {
			return LiveState{}, err
		}
		for _, h := range held {
			st.Payment = st.Payment || h.Kind == "payment" && h.End == nil
		}
	}
	return st, nil
}

// ---------- finished files ----------

func (e *Engine) onReady(ctx context.Context, ev events.CallEvent) bool {
	rel := ev.Data.Path
	if !SafeRel(rel) {
		e.Log.Warn("recording_ready with a bad path", "call_id", ev.Data.CallID)
		return true
	}
	dom, err := e.Store.SipDomain(ctx, ev.TenantID)
	if err != nil {
		return false
	}
	if strings.SplitN(rel, "/", 2)[0] != dom {
		e.Log.Warn("recording_ready outside the tenant's directory", "call_id", ev.Data.CallID)
		return true
	}
	rd := store.Ready{CallID: ev.Data.CallID, Path: rel, Direction: ev.Data.Direction, ChannelRoles: validRoles(ev.Data.ChannelRoles),
		Channels: ev.Data.Channels}
	if t, err := time.Parse(time.RFC3339, ev.Data.StartedAt); err == nil {
		rd.StartedAt = &t
	}
	if ev.Data.DurationSec > 0 {
		d := ev.Data.DurationSec
		rd.DurationSec = &d
	}
	if e.RecordingsDir != "" {
		size, sum, err := e.fileInfo(rel)
		if errors.Is(err, recfile.ErrNoKey) {
			return true // an event seen again after the file was encrypted: the row is complete already
		}
		if err != nil {
			rd.Missing = true
			e.Log.Warn("recording file not readable", "call_id", ev.Data.CallID, "err", err)
		} else {
			rd.SizeBytes, rd.SHA256 = size, sum
		}
	}
	rec, err := e.Store.MarkReady(ctx, ev.TenantID, rd)
	if err != nil {
		e.Log.Warn("mark ready", "call_id", ev.Data.CallID, "err", err)
		return false
	}
	e.Publish(ev.TenantID, "ready", rec, "pbx-control")
	e.kick()
	return true
}

func validRoles(r []string) []string {
	if len(r) == 0 || len(r) > 2 {
		return nil
	}
	for _, x := range r {
		if x != "customer" && x != "agent" && x != "internal" {
			return nil
		}
	}
	return r
}

// SafeRel reports whether rel is a plain relative path inside the volume.
func SafeRel(rel string) bool {
	if rel == "" || len(rel) > 300 || strings.HasPrefix(rel, "/") {
		return false
	}
	parts := strings.Split(rel, "/")
	if len(parts) < 2 {
		return false
	}
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			return false
		}
		for _, ch := range p {
			if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '.' || ch == '_' || ch == '-') {
				return false
			}
		}
	}
	return true
}

// fileInfo is the size and checksum of the recorded audio, whether the file is encrypted or not.
func (e *Engine) fileInfo(rel string) (int64, string, error) {
	f, err := e.Keys.Open(filepath.Join(e.RecordingsDir, rel), rel)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	return readSum(f)
}

// Verify recomputes a recording's checksum and compares it with the one
// stored when the file was finished.
func (e *Engine) Verify(ctx context.Context, tid, id string) (map[string]any, error) {
	r, err := e.Store.Get(ctx, tid, id)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"recording_id": r.ID, "status": r.Status, "stored_sha256": r.SHA256}
	if r.Status == "deleted" || e.RecordingsDir == "" || r.SHA256 == nil {
		out["result"] = "not_checked"
		return out, nil
	}
	size, sum, err := e.fileInfo(r.Path)
	switch {
	case errors.Is(err, recfile.ErrDamaged):
		out["result"] = "changed"
	case errors.Is(err, recfile.ErrNoKey):
		out["result"] = "locked"
	case err != nil:
		out["result"] = "missing"
	case sum == *r.SHA256:
		out["result"] = "intact"
		out["size_bytes"] = size
	default:
		out["result"] = "changed"
		out["sha256"] = sum
	}
	return out, nil
}

// ---------- deletion and retention ----------

// Delete removes a recording's file and marks it deleted, unless it is on
// legal hold. Only files this service has a row for are ever deleted.
func (e *Engine) Delete(ctx context.Context, tid, id, reason, actor string) (store.Recording, error) {
	e.files.Lock()
	defer e.files.Unlock()
	r, err := e.Store.Get(ctx, tid, id)
	if err != nil {
		return r, err
	}
	if r.LegalHold {
		return r, store.ErrHeld
	}
	if r.Status == "deleted" {
		return r, nil
	}
	if r.Status == "recording" || r.Status == "paused" {
		return r, ErrState
	}
	// The screen recording never outlives the call recording.
	parts, err := e.Store.ScreenPartsOfRecording(ctx, tid, r.ID)
	if err != nil {
		return r, err
	}
	if err := e.deleteParts(ctx, tid, parts, reason, actor); err != nil {
		return r, err
	}
	detail := map[string]any{"sha256": r.SHA256}
	if e.RecordingsDir != "" && SafeRel(r.Path) {
		path := filepath.Join(e.RecordingsDir, r.Path)
		if err := os.Remove(tempName(path)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return r, fmt.Errorf("remove file: %w", err)
		}
		err := os.Remove(path)
		switch {
		case err == nil:
			detail["file"] = "removed"
		case errors.Is(err, os.ErrNotExist):
			detail["file"] = "already_gone"
		default:
			return r, fmt.Errorf("remove file: %w", err)
		}
	}
	rec, err := e.Store.MarkDeleted(ctx, tid, id, reason, actor, detail)
	if err != nil {
		return rec, err
	}
	e.Publish(tid, "deleted", rec, actor)
	return rec, nil
}

// RunRetention deletes recordings past each tenant's retention once.
// It returns how many were deleted.
func (e *Engine) RunRetention(ctx context.Context) int {
	tids, err := e.Store.Tenants(ctx)
	if err != nil {
		e.Log.Warn("retention: tenants", "err", err)
		return 0
	}
	n := 0
	for _, tid := range tids {
		e.screenRetention(ctx, tid)
		pr, err := e.Store.Policy(ctx, tid)
		if err != nil || pr.Policy.RetentionDays <= 0 {
			continue
		}
		for {
			due, err := e.Store.DueForRetention(ctx, tid, pr.Policy.RetentionDays, 200)
			if err != nil || len(due) == 0 {
				break
			}
			progress := false
			for _, r := range due {
				if _, err := e.Delete(ctx, tid, r.ID, "retention", "retention"); err != nil {
					e.Log.Warn("retention delete", "recording_id", r.ID, "err", err)
					continue
				}
				n++
				progress = true
			}
			if !progress || len(due) < 200 {
				break
			}
		}
		e.sweepStale(ctx, tid)
	}
	return n
}

// sweepStale finishes recordings whose recording_ready was missed.
func (e *Engine) sweepStale(ctx context.Context, tid string) {
	stale, err := e.Store.StaleLive(ctx, tid, 6*time.Hour)
	if err != nil {
		return
	}
	for _, r := range stale {
		if _, live := e.LiveCall(tid, r.CallID); live {
			continue
		}
		rd := store.Ready{CallID: r.CallID, Path: r.Path, ChannelRoles: r.ChannelRoles}
		if r.Channels != nil {
			rd.Channels = int(*r.Channels)
		}
		if e.RecordingsDir != "" {
			if size, sum, err := e.fileInfo(r.Path); err == nil {
				rd.SizeBytes, rd.SHA256 = size, sum
			} else {
				rd.Missing = true
			}
		}
		if rec, err := e.Store.MarkReady(ctx, tid, rd); err == nil {
			e.Publish(tid, "ready", rec, "sweep")
		}
	}
}

// Run starts the retention loop (hourly) and forgets calls not heard of for
// a day (a missed call.ended).
func (e *Engine) Run(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if n := e.RunRetention(ctx); n > 0 {
			e.Log.Info("retention deleted recordings", "count", n)
		}
		e.mu.Lock()
		for k, c := range e.calls {
			if e.now().Sub(c.Seen) > 24*time.Hour {
				delete(e.calls, k)
			}
		}
		e.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
