package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ---- write queue (build plan P3-14, migration 084) -------------------------------------------------
//
// A write that may wait and whose system stays down after the in-request retries is kept here instead
// of failing: the run becomes 'queued', the arguments are encrypted into integration_write_queue, and
// the model gets an answer it can say at once (saved, nothing lost, would you like a person). The worker
// sends it again with the same idempotency key until it goes through, is refused, or the window ends
// (expired: a person follows up). Each change is audited and published:
//   integration.write.queued | integration.write.completed | integration.write.failed

const defaultQueueWindow = 24 * time.Hour

func (s *Server) queueWindow() time.Duration {
	if s.WriteQueueWindow > 0 {
		return s.WriteQueueWindow
	}
	return defaultQueueWindow
}

// queuedAnswer is what the model gets for a write that waits.
func queuedAnswer(writeID, label, say string) map[string]any {
	if say == "" {
		say = unavailableSay(label, true)
	}
	ref := writeID
	if len(ref) > 8 {
		ref = ref[:8]
	}
	return map[string]any{"queued": true, "reference": "W-" + ref, "say": say, "offer_person": true,
		"status": "saved; it goes through as soon as the " + label + " answers again"}
}

// queueWrite keeps a failed write. It returns false (and answers nothing) when it cannot keep it, so
// the caller reports the failure as usual.
func (s *Server) queueWrite(w http.ResponseWriter, r *http.Request, tid string, act Action, detail map[string]any, args json.RawMessage,
	ic invocation, run store.ActionRun, g *grant.Claims, o outcome, q *queueable) bool {
	if !s.Engine.Secrets().Enabled() || ic.DryRun {
		return false
	}
	id := newUUID()
	kid, ct, err := s.Engine.Secrets().Seal(tid, "write_queue/"+id, map[string]string{"args": string(args)})
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	now := time.Now()
	qw, err := s.Store.EnqueueWrite(ctx, store.QueuedWrite{ID: id, TenantID: tid, RunID: run.ID, Tool: act.Name, Target: q.target,
		TargetLabel: q.label, IdempotencyKey: ic.IdempotencyKey, ArgsKeyID: kid, ArgsCipher: ct, NextAttemptAt: now.Add(15 * time.Second),
		ExpiresAt: now.Add(s.queueWindow()), ConversationID: ic.ConversationID, Source: ic.By, LastError: truncate(q.err.Error(), 300)})
	if err != nil {
		s.Log.Error("enqueue write", "tool", act.Name, "err", err)
		return false
	}
	answer := queuedAnswer(qw.ID, q.label, q.say)
	ref := map[string]any{"write_id": qw.ID, "target": q.target}
	for k, v := range o.Ref {
		ref[k] = v
	}
	res, _ := json.Marshal(answer)
	if err := s.Store.FinishActionRun(ctx, tid, run.ID, store.RunFinish{Status: store.RunQueued, ConnectionID: o.ConnectionID,
		Connector: o.Connector, Result: res, Ref: ref, Error: truncate(q.err.Error(), 300)}); err != nil {
		s.Log.Error("mark run queued", "run", run.ID, "err", err)
	}
	for k, v := range ref {
		detail[k] = v
	}
	detail["outcome"], detail["queued"], detail["error"] = "queued", true, truncate(q.err.Error(), 300)
	s.auditAction(r, tid, "ai.action.queued", act.Name, detail)
	s.Engine.Bus().Publish(ctx, tid, "integration.write.queued", correlationID(r), "write/"+qw.ID, map[string]any{
		"write_id": qw.ID, "run_id": run.ID, "tool": act.Name, "target": q.target, "target_label": q.label,
		"conversation_id": ic.ConversationID, "expires_at": qw.ExpiresAt.UTC().Format(time.RFC3339),
	})
	out := map[string]any{"result": answer, "run_id": run.ID, "queued": true, "write_id": qw.ID}
	if g != nil {
		out["grant_id"] = g.ID
	}
	writeJSON(w, 200, out)
	return true
}

// RunWriteQueue sends kept writes until ctx ends.
func (s *Server) RunWriteQueue(ctx context.Context, every time.Duration) {
	if every <= 0 {
		every = 2 * time.Second
	}
	t := time.NewTicker(every)
	defer t.Stop()
	purge := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		s.DrainWriteQueue(ctx)
		if time.Since(purge) > time.Hour {
			purge = time.Now()
			if n, err := s.Store.PurgeWrites(ctx, 7*24*time.Hour); err != nil {
				s.Log.Warn("purge write queue", "err", err)
			} else if n > 0 {
				s.Log.Info("purged write queue rows", "rows", n)
			}
		}
	}
}

// DrainWriteQueue makes one pass over the due writes.
func (s *Server) DrainWriteQueue(ctx context.Context) {
	due, err := s.Store.DueWrites(ctx, 50)
	if err != nil {
		s.Log.Warn("due writes", "err", err)
		return
	}
	for _, ref := range due {
		if ctx.Err() != nil {
			return
		}
		s.sendQueued(ctx, ref.TenantID, ref.ID)
	}
}

// queueBackoff: 15 s, 30 s, 1 min, 2 min, then every 5 min.
func queueBackoff(attempts int) time.Duration {
	return min(15*time.Second<<min(max(attempts-1, 0), 5), 5*time.Minute)
}

func (s *Server) sendQueued(ctx context.Context, tid, id string) {
	qw, ok, err := s.Store.ClaimWrite(ctx, tid, id, 2*time.Minute)
	if err != nil || !ok {
		if err != nil {
			s.Log.Warn("claim write", "write", id, "err", err)
		}
		return
	}
	act, known := actionByName(qw.Tool)
	pub := func(typ string, data map[string]any) {
		data["write_id"], data["run_id"], data["tool"], data["target_label"], data["conversation_id"] =
			qw.ID, qw.RunID, qw.Tool, qw.TargetLabel, qw.ConversationID
		data["attempts"] = qw.Attempts
		s.Engine.Bus().Publish(ctx, tid, typ, qw.ConversationID, "write/"+qw.ID, data)
	}
	audit := func(action string, detail map[string]any) {
		detail["tool"], detail["write_id"], detail["run_id"], detail["queued"], detail["source"] = qw.Tool, qw.ID, qw.RunID, true, qw.Source
		detail["conversation_id"], detail["attempts"] = qw.ConversationID, qw.Attempts
		if err := s.Store.AppendAudit(ctx, tid, store.AuditEntry{Action: action, Target: "action/" + qw.Tool, Detail: detail}); err != nil {
			s.Log.Error("audit queued write", "err", err)
		}
		s.Engine.Bus().Publish(ctx, tid, "integration.action."+action[len("ai.action."):], qw.ConversationID, "action/"+qw.Tool, detail)
	}
	fail := func(status, reason string) {
		if err := s.Store.FinishWrite(ctx, tid, qw.ID, status, reason, "", time.Now()); err != nil {
			s.Log.Error("finish write", "err", err)
		}
		_ = s.Store.FinishActionRun(ctx, tid, qw.RunID, store.RunFinish{Status: store.RunFailed, Error: reason,
			Ref: map[string]any{"write_id": qw.ID, "target": qw.Target}})
		audit("ai.action.failed", map[string]any{"outcome": "failed", "error": truncate(reason, 300), "write_status": status})
		pub("integration.write.failed", map[string]any{"status": status, "reason": truncate(reason, 300), "needs_person": true})
	}
	if !known {
		fail(store.WriteFailed, "unknown action "+qw.Tool)
		return
	}
	if time.Now().After(qw.ExpiresAt) {
		fail(store.WriteExpired, "the "+qw.TargetLabel+" stayed down until the write expired; a person needs to follow up")
		return
	}
	sec, err := s.Engine.Secrets().Open(tid, "write_queue/"+qw.ID, qw.ArgsKeyID, qw.ArgsCipher)
	if err != nil {
		fail(store.WriteFailed, "the kept request cannot be decrypted: "+err.Error())
		return
	}
	rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ic := invocation{ConversationID: qw.ConversationID, IdempotencyKey: qw.IdempotencyKey, By: qw.Source, Queued: true}
	o, err := act.run(s, rctx, tid, json.RawMessage(sec["args"]), ic)
	if err == nil {
		f := runFinish(act, o, nil)
		if f.Ref == nil {
			f.Ref = map[string]any{}
		}
		f.Ref["write_id"] = qw.ID
		if ferr := s.Store.FinishActionRun(ctx, tid, qw.RunID, f); ferr != nil {
			s.Log.Error("finish queued run", "run", qw.RunID, "err", ferr)
		}
		if ferr := s.Store.FinishWrite(ctx, tid, qw.ID, store.WriteDone, "", "", time.Now()); ferr != nil {
			s.Log.Error("finish write", "write", qw.ID, "err", ferr)
		}
		detail := map[string]any{"outcome": "executed"}
		for k, v := range o.Ref {
			detail[k] = v
		}
		audit("ai.action.executed", detail)
		pub("integration.write.completed", map[string]any{"status": "done", "result": trimForModel(o.Result)})
		s.Engine.Count(tid, o.ConnectionID, store.ActWrite, store.ActorAI)
		return
	}
	if connector.Retryable(err) {
		next := time.Now().Add(queueBackoff(qw.Attempts))
		if next.After(qw.ExpiresAt) {
			next = qw.ExpiresAt.Add(time.Second)
		}
		if ferr := s.Store.FinishWrite(ctx, tid, qw.ID, store.WriteQueued, truncate(err.Error(), 300), "", next); ferr != nil {
			s.Log.Error("reschedule write", "write", qw.ID, "err", ferr)
		}
		return
	}
	reason := err.Error()
	if errors.Is(err, errArgs) {
		reason = "the kept request is no longer valid"
	}
	fail(store.WriteFailed, reason)
}

// ---- console API ----------------------------------------------------------------------------------

func (s *Server) listWrites(w http.ResponseWriter, r *http.Request) {
	status := r.URL.Query().Get("status")
	switch status {
	case "", store.WriteQueued, store.WriteSending, store.WriteDone, store.WriteFailed, store.WriteExpired:
	default:
		problem(w, 400, "bad_request", "Unknown status", "")
		return
	}
	limit := 100
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 500 {
			problem(w, 400, "bad_request", "limit must be 1-500", "")
			return
		}
		limit = n
	}
	items, err := s.Store.ListWrites(r.Context(), r.PathValue("tenant_id"), status, limit)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	waiting := 0
	for _, x := range items {
		if x.Status == store.WriteQueued || x.Status == store.WriteSending {
			waiting++
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "waiting": waiting, "next_cursor": nil})
}

func (s *Server) loadWrite(w http.ResponseWriter, r *http.Request) (store.QueuedWrite, bool) {
	id := r.PathValue("write_id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such queued write", "")
		return store.QueuedWrite{}, false
	}
	qw, err := s.Store.GetWrite(r.Context(), r.PathValue("tenant_id"), id)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "No such queued write", "")
		return qw, false
	}
	if err != nil {
		s.internal(w, r, err)
		return qw, false
	}
	return qw, true
}

// retryWrite: a person sends a failed or expired write again (a new window).
func (s *Server) retryWrite(w http.ResponseWriter, r *http.Request) {
	qw, ok := s.loadWrite(w, r)
	if !ok {
		return
	}
	out, err := s.Store.RetryWrite(r.Context(), qw.TenantID, qw.ID, s.queueWindow())
	if errors.Is(err, store.ErrState) {
		problem(w, 409, "not_retryable", "Only a failed or expired write that still has its request can be sent again", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	_ = s.Store.FinishActionRun(r.Context(), qw.TenantID, qw.RunID, store.RunFinish{Status: store.RunQueued,
		Ref: map[string]any{"write_id": qw.ID, "target": qw.Target}})
	s.auditConfig(r, qw.TenantID, "integration.write.retried", "write/"+qw.ID, map[string]any{"tool": qw.Tool})
	writeJSON(w, 200, out)
}

// discardWrite: a person gives up on a waiting write (they handled it another way).
func (s *Server) discardWrite(w http.ResponseWriter, r *http.Request) {
	qw, ok := s.loadWrite(w, r)
	if !ok {
		return
	}
	if qw.Status != store.WriteQueued && qw.Status != store.WriteSending {
		problem(w, 409, "not_waiting", "This write is not waiting", "")
		return
	}
	by := ""
	if c := claimsOf(r); c != nil {
		by = c.Subject
	}
	if err := s.Store.FinishWrite(r.Context(), qw.TenantID, qw.ID, store.WriteFailed, "discarded by a person", by, time.Now()); err != nil {
		s.internal(w, r, err)
		return
	}
	_ = s.Store.FinishActionRun(r.Context(), qw.TenantID, qw.RunID, store.RunFinish{Status: store.RunFailed, Error: "discarded by a person",
		Ref: map[string]any{"write_id": qw.ID, "target": qw.Target}})
	s.auditConfig(r, qw.TenantID, "integration.write.discarded", "write/"+qw.ID, map[string]any{"tool": qw.Tool})
	s.Engine.Bus().Publish(r.Context(), qw.TenantID, "integration.write.failed", correlationID(r), "write/"+qw.ID, map[string]any{
		"write_id": qw.ID, "run_id": qw.RunID, "tool": qw.Tool, "target_label": qw.TargetLabel, "conversation_id": qw.ConversationID,
		"status": "failed", "reason": "discarded by a person", "needs_person": false,
	})
	out, _ := s.Store.GetWrite(r.Context(), qw.TenantID, qw.ID)
	writeJSON(w, 200, out)
}
