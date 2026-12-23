package engine

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/events"
	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// Screen recording (docs/adr/0169-screen-recording.md). The agent's browser records; this decides whether it may,
// second by second, and checks every part again before it is stored.

const (
	// MaxScreenPart is the largest part taken. The browser makes parts of about 15 s and 1 MB.
	MaxScreenPart = 8 << 20
	maxPartLength = 90 * time.Second
	// A part must end this long before a pause begins: room for the clocks of browser and server to differ.
	pauseMargin = 500 * time.Millisecond
	// How long after a call its last parts may still arrive.
	uploadGrace = 15 * time.Minute
)

// Reasons why a screen is not recorded.
const (
	ScreenOff         = "off"            // the company does not record screens
	ScreenNoKey       = "encryption_off" // screens are only stored encrypted
	ScreenNotCovered  = "not_covered"    // not this extension or queue
	ScreenNoConsent   = "no_consent"     // the agent has not agreed to the current notice
	ScreenNoCall      = "no_call"        // not a live call of this person
	ScreenNoRecording = "not_recorded"   // the call itself is not recorded
	ScreenPayment     = "payment"        // a payment holds the recording
	ScreenPaused      = "paused"         // somebody paused the recording
	ScreenStopped     = "stopped"        // somebody stopped the recording
	ScreenEnded       = "ended"          // the call is over
	ScreenLeft        = "left"           // the call goes on without this person
	ScreenUnknown     = "phone_system"   // the phone system does not say who is on the call
	ScreenFull        = "storage"        // no room for new recordings
	ScreenRecording   = "recording"      // the screen is to be recorded
)

// ScreenState tells an agent's browser whether to record right now.
type ScreenState struct {
	Record bool   `json:"record"`
	Reason string `json:"reason"`
	// Until is the moment after which nothing may be kept: when the pause began or the call ended.
	Until *time.Time `json:"until"`
	// Now is this server's clock, which every time in this API refers to.
	Now time.Time `json:"now"`
}

// parties asks the phone system whether an extension is on a call at this moment. Events only say who was on it at
// some time: after a transfer the first agent's screen must no longer be recorded. last is the latest moment it
// was confirmed, zero for never.
func (e *Engine) parties(ctx context.Context, tid, callID, ext string) (on, payment bool, last time.Time, err error) {
	k := key(tid, callID) + "/" + ext
	at := e.now()
	e.mu.Lock()
	last = e.onCall[k]
	e.mu.Unlock()
	if e.Cmd == nil {
		return false, false, last, ErrNoPhoneSystem
	}
	var r struct {
		OK         bool     `json:"ok"`
		Code       string   `json:"code"`
		Extensions []string `json:"extensions"`
		Payment    bool     `json:"pci"`
	}
	if err := e.Cmd.Request(ctx, tid, "parties", callID, map[string]any{"call_id": callID}, &r); err != nil {
		return false, false, last, fmt.Errorf("%w: %v", ErrCommand, err)
	}
	if !r.OK && r.Code != "call_gone" {
		return false, false, last, fmt.Errorf("%w: %s", ErrCommand, r.Code)
	}
	if !slices.Contains(r.Extensions, ext) || r.Payment {
		return slices.Contains(r.Extensions, ext), r.Payment, last, nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.onCall == nil {
		e.onCall = map[string]time.Time{}
	}
	if at.After(e.onCall[k]) {
		e.onCall[k] = at
	}
	return true, false, e.onCall[k], nil
}

// CurrentCall is the recorded call a person is on now, "" for none. Their browser asks this between calls, so it
// works for every kind of phone.
func (e *Engine) CurrentCall(ctx context.Context, tid, ext string) (string, error) {
	if ext == "" {
		return "", nil
	}
	ids, err := e.Store.LiveCallsOf(ctx, tid, ext)
	if err != nil {
		return "", err
	}
	for _, id := range ids {
		if on, _, _, err := e.parties(ctx, tid, id, ext); err == nil && on {
			return id, nil
		}
	}
	return "", nil
}

// screenCall is a call as the screen recorder needs it: from memory, or from the recording after a restart.
type screenCall struct {
	rec   *store.Recording
	call  Call
	live  bool
	ended *time.Time
}

func (e *Engine) screenCall(ctx context.Context, tid, callID, ext string) (screenCall, bool, error) {
	recs, err := e.Store.ByCall(ctx, tid, callID)
	if err != nil {
		return screenCall{}, false, err
	}
	var sc screenCall
	for i := range recs {
		if recs[i].Status != "deleted" {
			sc.rec = &recs[i]
		}
	}
	e.mu.Lock()
	c, known := e.calls[key(tid, callID)]
	if known {
		sc.call = *c
		sc.call.Extensions = slices.Clone(c.Extensions)
		if c.Ended.IsZero() {
			sc.live = true
		} else {
			t := c.Ended
			sc.ended = &t
		}
	}
	e.mu.Unlock()
	if r := sc.rec; r != nil {
		sc.call.Extensions = append(sc.call.Extensions, r.Extensions...)
		if r.AgentExtension != nil {
			sc.call.Extensions = append(sc.call.Extensions, *r.AgentExtension)
		}
		if sc.call.QueueID == "" && r.QueueID != nil {
			sc.call.QueueID = *r.QueueID
		}
		if !known {
			sc.live = r.Status == "recording" || r.Status == "paused"
			sc.ended = r.ReadyAt
		}
	}
	mine := ext != "" && (known || sc.rec != nil) && slices.Contains(sc.call.Extensions, ext)
	return sc, mine, nil
}

// ScreenAllowed reports whether this person's screen may be recorded at all: policy, encryption and consent.
func (e *Engine) ScreenAllowed(ctx context.Context, tid, user, ext, queue string) (string, error) {
	p, err := e.Store.ScreenPolicy(ctx, tid)
	if err != nil {
		return "", err
	}
	switch key, ok := e.target(); {
	case p.Policy.Mode == "off":
		return ScreenOff, nil
	case !ok || key == "":
		return ScreenNoKey, nil
	case !p.Policy.Covers(ext, queue):
		return ScreenNotCovered, nil
	}
	c, ok, err := e.Store.Consent(ctx, tid, user)
	if err != nil {
		return "", err
	}
	if !ok || c.Decision != "accepted" || c.NoticeHash != p.Policy.NoticeHash() {
		return ScreenNoConsent, nil
	}
	return ScreenRecording, nil
}

// ScreenState decides whether a person's screen is recorded on a call right now.
func (e *Engine) ScreenState(ctx context.Context, tid, callID, user, ext string) (ScreenState, error) {
	st := ScreenState{Now: e.now().UTC()}
	sc, mine, err := e.screenCall(ctx, tid, callID, ext)
	if err != nil {
		return st, err
	}
	if !mine {
		st.Reason = ScreenNoCall
		return st, nil
	}
	if st.Reason, err = e.ScreenAllowed(ctx, tid, user, ext, sc.call.QueueID); err != nil || st.Reason != ScreenRecording {
		return st, err
	}
	if !sc.live {
		st.Reason, st.Until = ScreenEnded, sc.ended
	} else {
		on, payment, last, err := e.parties(ctx, tid, callID, ext)
		switch {
		case err != nil:
			st.Reason = ScreenUnknown
		case !on:
			st.Reason = ScreenLeft
		case payment:
			st.Reason = ScreenPayment // the event about it may still be on its way
		}
		if st.Reason != ScreenRecording && !last.IsZero() {
			st.Until = &last
		}
	}
	held, err := e.Store.Pauses(ctx, tid, callID)
	if err != nil {
		return st, err
	}
	for _, h := range held {
		if h.End == nil && (st.Until == nil || h.Start.Before(*st.Until)) {
			t := h.Start
			st.Until = &t
			if !sc.live {
				continue // still "ended", so that the browser lets go of the call; a call can end while it is paused
			}
			st.Reason = map[string]string{"payment": ScreenPayment, "agent": ScreenPaused}[h.Kind]
			if st.Reason == "" {
				st.Reason = ScreenStopped
			}
		}
	}
	switch {
	case st.Reason != ScreenRecording:
		return st, nil
	case sc.rec == nil || sc.rec.Status != "recording":
		st.Reason = ScreenNoRecording
		return st, nil
	}
	if s, err := e.Storage(ctx, tid); err != nil || s.Status != "ready" && s.Status != "disabled" {
		st.Reason = ScreenFull
		return st, nil
	}
	st.Record = true
	return st, nil
}

// PartUpload is a part as the browser sent it.
type PartUpload struct {
	ID         string
	Mime       string
	Start, End time.Time
	Size       int64
	Body       io.Reader
}

// ErrPart means a part cannot be taken; the message says why.
var ErrPart = errors.New("screen part refused")

func refused(why string) error { return fmt.Errorf("%w: %s", ErrPart, why) }

// SaveScreenPart stores one part of a person's screen on a call. A part that was stored before is not an error.
func (e *Engine) SaveScreenPart(ctx context.Context, tid, callID, user, ext string, up PartUpload) error {
	if done, err := e.Store.HasScreenPart(ctx, tid, up.ID); err != nil || done {
		return err
	}
	now := e.now()
	switch {
	case up.Size <= 0 || up.Size > MaxScreenPart:
		return refused("size")
	case !up.End.After(up.Start) || up.End.Sub(up.Start) > maxPartLength || up.End.After(now.Add(2*time.Second)):
		return refused("times")
	}
	sc, mine, err := e.screenCall(ctx, tid, callID, ext)
	if err != nil {
		return err
	}
	if !mine || sc.rec == nil {
		return refused(ScreenNoRecording)
	}
	if up.Start.Before(sc.rec.StartedAt.Add(-2 * time.Second)) {
		return refused("times")
	}
	if !sc.live && (sc.ended == nil || now.Sub(*sc.ended) > uploadGrace) {
		return refused(ScreenEnded)
	}
	// Only as long as the phone system said this person was on the call: until its end when they were on it to the
	// end, else until it was last confirmed (the browser asks every second or two, and keeps a part until it has).
	e.mu.Lock()
	limit := e.onCall[key(tid, callID)+"/"+ext].Add(time.Second)
	e.mu.Unlock()
	if !sc.live && sc.ended.Sub(limit) < 4*time.Second {
		limit = sc.ended.Add(2 * time.Second)
	}
	if up.End.After(limit) {
		return refused(ScreenLeft)
	}
	why, err := e.ScreenAllowed(ctx, tid, user, ext, sc.call.QueueID)
	if err != nil {
		return err
	}
	if why != ScreenRecording {
		return refused(why)
	}
	if s, err := e.Storage(ctx, tid); err != nil || s.Status != "ready" && s.Status != "disabled" {
		return ErrCapacity
	}
	dom, err := e.Store.SipDomain(ctx, tid)
	if err != nil {
		return err
	}
	suffix := map[string]string{"video/webm": ".webm", "video/mp4": ".mp4"}[up.Mime]
	rel := dom + "/screen/" + sc.rec.ID + "/" + up.ID + suffix
	if suffix == "" || !SafeRel(rel) {
		return refused("type")
	}
	head := make([]byte, 12)
	if n, err := io.ReadFull(up.Body, head); err != nil || n < 12 || !isVideo(up.Mime, head) {
		return refused("type")
	}

	path := filepath.Join(e.RecordingsDir, rel)
	keyID := e.Keys.Current()
	sum, err := e.writePart(path, rel, io.MultiReader(bytes.NewReader(head), io.LimitReader(up.Body, up.Size-int64(len(head)))), up.Size)
	if err != nil {
		return err
	}
	e.files.Lock()
	defer e.files.Unlock()
	added, err := e.Store.AddScreenPart(ctx, tid, store.ScreenPart{ID: up.ID, RecordingID: sc.rec.ID, CallID: callID, UserID: user, Extension: &ext,
		Path: rel, Mime: up.Mime, StartedAt: up.Start, EndedAt: up.End, SizeBytes: up.Size, SHA256: sum, KeyID: keyID}, pauseMargin)
	if !added {
		if stored, e2 := e.Store.HasScreenPart(ctx, tid, up.ID); e2 != nil || !stored {
			_ = os.Remove(path)
		}
	}
	return err
}

func isVideo(mime string, head []byte) bool {
	if mime == "video/webm" {
		return bytes.HasPrefix(head, []byte{0x1A, 0x45, 0xDF, 0xA3})
	}
	return bytes.Equal(head[4:8], []byte("ftyp"))
}

// writePart writes an encrypted part; nothing readable ever reaches the disk.
func (e *Engine) writePart(path, rel string, r io.Reader, size int64) (sum string, err error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return "", plainErr(err)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return "", plainErr(err)
	}
	h := sha256.New()
	w := bufio.NewWriterSize(f, 128<<10)
	err = e.Keys.Encrypt(w, io.TeeReader(r, h), size, rel)
	if err == nil {
		err = w.Flush()
	}
	if err == nil {
		err = f.Sync()
	}
	if e2 := f.Close(); err == nil {
		err = e2
	}
	if err != nil {
		_ = os.Remove(path)
		return "", plainErr(err)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// OpenScreenPart opens a stored part for playback.
func (e *Engine) OpenScreenPart(p store.ScreenPart) (*recfile.File, error) {
	return e.Keys.Open(filepath.Join(e.RecordingsDir, p.Path), p.Path)
}

// deleteParts removes parts' files and marks them deleted. The caller holds the file lock.
func (e *Engine) deleteParts(ctx context.Context, tid string, parts []store.ScreenPart, reason, actor string) error {
	if len(parts) == 0 {
		return nil
	}
	if e.RecordingsDir == "" {
		return errors.New("recordings volume not mounted")
	}
	for _, p := range parts {
		if !SafeRel(p.Path) {
			return errors.New("stored path is not valid")
		}
		path := filepath.Join(e.RecordingsDir, p.Path)
		for _, f := range []string{tempName(path), path} {
			if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("remove file: %w", plainErr(err))
			}
		}
		_ = os.Remove(filepath.Dir(path)) // only when it is empty
	}
	return e.Store.ScreenPartsDeleted(ctx, tid, parts, reason, actor)
}

// ErrScreenHeld means the call is on legal hold.
var ErrScreenHeld = store.ErrHeld

// DeleteScreen removes a call's screen recording and keeps the call recording.
func (e *Engine) DeleteScreen(ctx context.Context, tid, callID, actor string) (int, error) {
	e.files.Lock()
	defer e.files.Unlock()
	recs, err := e.Store.ByCall(ctx, tid, callID)
	if err != nil {
		return 0, err
	}
	for _, r := range recs {
		if r.LegalHold {
			return 0, ErrScreenHeld
		}
	}
	parts, err := e.Store.ScreenPartsOfCall(ctx, tid, callID)
	if err != nil {
		return 0, err
	}
	return len(parts), e.deleteParts(ctx, tid, parts, "manual", actor)
}

// screenRetention deletes the parts whose time is up.
func (e *Engine) screenRetention(ctx context.Context, tid string) {
	p, err := e.Store.ScreenPolicy(ctx, tid)
	if err != nil || p.Policy.RetentionDays <= 0 || e.RecordingsDir == "" {
		return
	}
	for ctx.Err() == nil {
		n, err := func() (int, error) {
			e.files.Lock()
			defer e.files.Unlock()
			due, err := e.Store.ScreenPartsDue(ctx, tid, p.Policy.RetentionDays, 200)
			if err != nil {
				return 0, err
			}
			return len(due), e.deleteParts(ctx, tid, due, "retention", "retention")
		}()
		if err != nil {
			e.Log.Warn("screen retention", "tenant", tid, "err", err)
		}
		if err != nil || n < 200 {
			return
		}
	}
}

// ---------- pauses ----------

// hold notes that nothing may be recorded from at on, and removes parts that are already stored and touch it.
func (e *Engine) hold(ctx context.Context, tid, callID, kind string, at time.Time, actor string) error {
	if err := e.Store.OpenPause(ctx, tid, callID, kind, at, actor); err != nil {
		return err
	}
	e.files.Lock()
	defer e.files.Unlock()
	parts, err := e.Store.ScreenPartsOfCall(ctx, tid, callID)
	if err != nil || len(parts) == 0 {
		return err
	}
	held, err := e.Store.Pauses(ctx, tid, callID)
	if err != nil {
		return err
	}
	var drop []store.ScreenPart
	for _, p := range parts {
		if slices.ContainsFunc(held, func(h store.Pause) bool { return h.Overlaps(p.StartedAt, p.EndedAt, pauseMargin) }) {
			drop = append(drop, p)
		}
	}
	return e.deleteParts(ctx, tid, drop, "pause", actor)
}

// onPaymentPause handles call.payment_pause: pbx-control has begun or ended a payment step on the call.
func (e *Engine) onPaymentPause(ctx context.Context, ev events.CallEvent) bool {
	at, err := time.Parse(time.RFC3339Nano, ev.Data.At)
	if err != nil {
		at = ev.Time
	}
	if ev.Data.Paused {
		err = e.hold(ctx, ev.TenantID, ev.Data.CallID, "payment", at, "pbx-control")
	} else {
		err = e.Store.ClosePause(ctx, ev.TenantID, ev.Data.CallID, "payment", at, "pbx-control")
	}
	if err == nil && !ev.Data.Paused {
		err = e.unpaused(ctx, ev.TenantID, ev.Data.CallID)
	}
	if err != nil {
		e.Log.Error("payment pause not stored", "call_id", ev.Data.CallID, "paused", ev.Data.Paused, "err", err)
	}
	return err == nil
}

// unpaused corrects a recording that began masked during the payment: nobody paused it, so it runs again now.
func (e *Engine) unpaused(ctx context.Context, tid, callID string) error {
	r := e.liveRecording(ctx, tid, callID)
	if r == nil || r.Status != "paused" {
		return nil
	}
	held, err := e.Store.Pauses(ctx, tid, callID)
	if err != nil || slices.ContainsFunc(held, func(h store.Pause) bool { return h.End == nil }) {
		return err
	}
	rec, err := e.Store.SetLiveStatus(ctx, tid, r.ID, "resumed", "pbx-control", nil)
	if err == nil {
		e.Publish(tid, "resumed", rec, "pbx-control")
	}
	return err
}

// rekeyScreens moves parts to the current key after RECORDING_KEYS got a new first key.
func (e *Engine) rekeyScreens(ctx context.Context, tid string) int {
	n := 0
	for e.EncryptMode == EncryptOn && ctx.Err() == nil {
		parts, err := e.Store.ScreenPartsToRekey(ctx, tid, e.Keys.Current(), 50)
		if err != nil || len(parts) == 0 {
			return n
		}
		for _, p := range parts {
			err := func() error {
				e.files.Lock()
				defer e.files.Unlock()
				if _, _, err := e.rewrite(p.Path, &p.SHA256, e.Keys.Current()); err != nil {
					if _, e2 := os.Lstat(filepath.Join(e.RecordingsDir, p.Path)); errors.Is(e2, os.ErrNotExist) {
						return nil // deleted meanwhile
					}
					return err
				}
				return e.Store.SetScreenPartKey(ctx, tid, p.ID, e.Keys.Current())
			}()
			if err != nil {
				e.Log.Warn("screen part not rekeyed", "part_id", p.ID, "err", err)
				return n
			}
			n++
		}
	}
	return n
}
