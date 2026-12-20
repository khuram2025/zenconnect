package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Kick wakes the call-log worker.
func (e *Engine) Kick() {
	select {
	case e.kick <- struct{}{}:
	default:
	}
}

// RunWorker drives the call-log outbox until ctx ends.
func (e *Engine) RunWorker(ctx context.Context) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	purge := time.NewTicker(time.Hour)
	defer purge.Stop()
	flush := time.NewTicker(10 * time.Second)
	defer flush.Stop()
	for {
		e.ProcessDue(ctx)
		select {
		case <-ctx.Done():
			fctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			e.FlushActivity(fctx)
			cancel()
			return
		case <-flush.C:
			e.FlushActivity(ctx)
		case <-tick.C:
		case <-e.kick:
		case <-purge.C:
			if n, err := e.opt.Store.PurgeCallLogs(ctx, e.opt.CallLogRetention); err != nil {
				e.log.Warn("purge call logs", "err", err)
			} else if n > 0 {
				e.log.Info("purged finished call logs", "rows", n)
			}
			if n, err := e.opt.Store.PurgeActivity(ctx, 35*24*time.Hour); err != nil {
				e.log.Warn("purge integration activity", "err", err)
			} else if n > 0 {
				e.log.Info("purged integration activity", "rows", n)
			}
			if n, err := e.opt.Store.PurgeActionRuns(ctx, 30*24*time.Hour); err != nil {
				e.log.Warn("purge action runs", "err", err)
			} else if n > 0 {
				e.log.Info("purged finished action runs", "rows", n)
			}
		}
	}
}

// ProcessDue runs every due job once (exported for tests).
func (e *Engine) ProcessDue(ctx context.Context) {
	refs, err := e.opt.Store.DueCallLogs(ctx, 100)
	if err != nil {
		if ctx.Err() == nil {
			e.log.Warn("list due call logs", "err", err)
		}
		return
	}
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for _, r := range refs {
		id, err := strconv.ParseInt(r.ID, 10, 64)
		if err != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(tid string, id int64) {
			defer func() { <-sem; wg.Done() }()
			e.processJob(ctx, tid, id)
		}(r.TenantID, id)
	}
	wg.Wait()
}

// backoff grows 30s, 1m, 2m ... capped at 30m.
func backoff(attempt int) time.Duration {
	d := 30 * time.Second << min(max(attempt-1, 0), 6)
	return min(d, 30*time.Minute)
}

func (e *Engine) processJob(ctx context.Context, tid string, id int64) {
	job, ok, err := e.opt.Store.ClaimCallLog(ctx, tid, id, 2*time.Minute)
	if err != nil || !ok {
		return
	}
	now := e.opt.Now()
	finish := func(status, ext, msg string, next time.Time) {
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := e.opt.Store.FinishCallLog(fctx, tid, id, status, ext, msg, next); err != nil {
			e.log.Warn("finish call log", "id", id, "err", err)
		}
		switch status {
		case store.LogDone:
			e.Count(tid, job.ConnectionID, store.ActWrite, store.ActorSystem)
		case store.LogFailed:
			e.Count(tid, job.ConnectionID, store.ActFailed, store.ActorSystem)
		}
	}
	c, err := e.opt.Store.GetConnection(ctx, tid, job.ConnectionID)
	if errors.Is(err, store.ErrNotFound) {
		return // deleted; the row went with it
	}
	if err != nil {
		finish(store.LogPending, "", "database: "+err.Error(), now.Add(time.Minute))
		return
	}
	if !c.Enabled {
		finish(store.LogSkipped, "", "connection is disabled", now)
		return
	}
	in, err := e.Instance(c)
	if err != nil {
		e.record(c, err)
		finish(store.LogFailed, "", err.Error(), now)
		e.publishLogResult(tid, c, job, "", err)
		return
	}
	if ok, until := e.allow(c.ID); !ok {
		// Wait for the breaker instead of hammering a dead link.
		finish(store.LogPending, "", "waiting: "+c.Connector+" unreachable", until)
		return
	}
	var rec connector.CallRecord
	if err := json.Unmarshal(job.Record, &rec); err != nil {
		finish(store.LogFailed, "", "stored record is unreadable", now)
		return
	}
	jctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// No screen-pop match (the call ended before the lookup, or the
	// service restarted): look the number up now.
	if lu, ok := in.impl.(connector.ContactLookuper); ok && rec.Contact == nil && in.man.Has(connector.CapContactLookup) {
		if p, perr := connector.ParsePhone(rec.RemoteNumber(), e.opt.DefaultCountryCode); perr == nil {
			matches, lerr := lu.LookupContacts(jctx, p)
			if lerr != nil && connector.Retryable(lerr) {
				e.record(c, lerr)
				e.retryOrFail(tid, c, job, rec, lerr, finish)
				return
			}
			if len(matches) > 0 {
				m := matches[0]
				m.ConnectionID, m.Connector = c.ID, c.Connector
				rec.Contact = &m
			}
		}
	}
	if rec.OwnerExternalID == "" {
		rec.OwnerExternalID = e.ownerFor(jctx, c, rec.Extension)
	}
	var ext string
	if lg, ok := in.impl.(connector.CallLogger); ok && wantsLog(in, rec) {
		ext, err = lg.LogCall(jctx, rec)
	}
	if err == nil {
		if nt, ok := in.impl.(connector.MissedCallNotifier); ok && in.man.Has(connector.CapMissedCallNotify) &&
			rec.Direction == connector.DirInbound && rec.Outcome == connector.OutcomeMissed {
			err = nt.NotifyMissedCall(jctx, rec)
		}
	}
	e.record(c, err)
	if err != nil {
		e.retryOrFail(tid, c, job, rec, err, finish)
		return
	}
	finish(store.LogDone, ext, "", e.opt.Now())
	e.publishLogResult(tid, c, job, ext, nil)
}

func wantsLog(in *instance, rec connector.CallRecord) bool {
	if !in.man.Has(connector.CapCallLogging) || in.cfg.Values["log_calls"] == false {
		return false
	}
	return rec.Direction != connector.DirInternal || in.cfg.Values["log_internal_calls"] == true
}

func (e *Engine) retryOrFail(tid string, c store.Connection, job store.CallLog, rec connector.CallRecord, err error,
	finish func(status, ext, msg string, next time.Time)) {
	now := e.opt.Now()
	if connector.Retryable(err) && now.Sub(job.CreatedAt) < e.opt.CallLogMaxAge {
		wait := max(backoff(job.Attempts), connector.RetryAfterOf(err))
		finish(store.LogPending, "", err.Error(), now.Add(wait))
		return
	}
	finish(store.LogFailed, "", err.Error(), now)
	e.publishLogResult(tid, c, job, "", err)
	e.log.Warn("call log failed", "connection", c.ID, "connector", c.Connector, "call", rec.CallID, "err", err)
}

func (e *Engine) publishLogResult(tid string, c store.Connection, job store.CallLog, ext string, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	data := map[string]any{"call_id": job.CallID, "connection_id": c.ID, "connector": c.Connector, "call_log_id": strconv.FormatInt(job.ID, 10)}
	if err != nil {
		data["error"] = err.Error()
		data["error_kind"] = string(connector.KindOf(err))
		e.opt.Bus.Publish(ctx, tid, "integration.call_log.failed", job.CallID, "call/"+job.CallID, data)
		return
	}
	data["external_id"] = ext
	e.opt.Bus.Publish(ctx, tid, "integration.call_log.written", job.CallID, "call/"+job.CallID, data)
}

// RunBackground polls remote presence and re-probes unreachable
// connections until ctx ends.
func (e *Engine) RunBackground(ctx context.Context) {
	t := time.NewTicker(e.opt.PresenceInterval)
	defer t.Stop()
	for {
		e.PollOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// PollOnce runs one presence poll and probe round (exported for tests).
func (e *Engine) PollOnce(ctx context.Context) {
	refs, err := e.opt.Store.ActiveConnections(ctx)
	if err != nil {
		if ctx.Err() == nil {
			e.log.Warn("list active connections", "err", err)
		}
		return
	}
	for _, r := range refs {
		c, err := e.opt.Store.GetConnection(ctx, r.TenantID, r.ID)
		if err != nil {
			continue
		}
		e.probeIfDue(ctx, c)
		in, err := e.Instance(c)
		if err != nil {
			continue
		}
		rd, ok := in.impl.(connector.PresenceReader)
		if !ok || !in.man.Has(connector.CapPresenceRead) {
			continue
		}
		if ok, _ := e.allow(c.ID); !ok {
			continue
		}
		links, err := e.opt.Store.ListUserLinks(ctx, c.TenantID, c.ID)
		if err != nil || len(links) == 0 {
			continue
		}
		ids := make([]string, 0, len(links))
		for _, l := range links {
			ids = append(ids, l.ExternalUserID)
		}
		pctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		got, err := rd.ReadPresence(pctx, ids)
		cancel()
		e.record(c, err)
		if err != nil {
			continue
		}
		e.applyPresence(ctx, c, links, got)
	}
}

func (e *Engine) applyPresence(ctx context.Context, c store.Connection, links []store.UserLink, got map[string]connector.Presence) {
	now := e.opt.Now()
	var changed []PresenceEntry
	e.mu.Lock()
	m := e.presence[c.TenantID]
	if m == nil {
		m = map[string]PresenceEntry{}
		e.presence[c.TenantID] = m
	}
	for _, l := range links {
		p, ok := got[strings.ToLower(l.ExternalUserID)]
		if !ok {
			continue
		}
		old, had := m[l.Extension]
		entry := PresenceEntry{Extension: l.Extension, ConnectionID: c.ID, Connector: c.Connector,
			ExternalUserID: l.ExternalUserID, Presence: p, UpdatedAt: now}
		m[l.Extension] = entry
		if !had || old.Presence != p {
			changed = append(changed, entry)
		}
	}
	e.mu.Unlock()
	for _, ch := range changed {
		e.opt.Bus.Publish(ctx, c.TenantID, "integration.presence.changed", "", "extension/"+ch.Extension, ch)
	}
}

// probeIfDue re-checks a connection whose breaker has cooled down, so the
// status recovers (and queued call logs flow) without waiting for traffic.
func (e *Engine) probeIfDue(ctx context.Context, c store.Connection) {
	e.mu.Lock()
	b := e.breakers[c.ID]
	due := b != nil && !b.openUntil.IsZero() && !e.opt.Now().Before(b.openUntil)
	e.mu.Unlock()
	if !due {
		return
	}
	in, err := e.Instance(c)
	if err != nil {
		return
	}
	pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	_, err = in.impl.Check(pctx)
	cancel()
	e.record(c, err)
	if err == nil {
		e.Kick()
	}
}

// ---- click-to-dial -------------------------------------------------------

// DialRequest asks telephony to ring an extension and then the number.
type DialRequest struct {
	FromExtension string `json:"from_extension"`
	ToNumber      string `json:"to_number"`
	ConnectionID  string `json:"connection_id,omitempty"`
	RecordID      string `json:"record_id,omitempty"`
}

// DialResult is telephony's answer.
type DialResult struct {
	CallID   string `json:"call_id"`
	ToNumber string `json:"to_number"`
}

// DialError is a refusal from telephony (e.g. no_route).
type DialError struct{ Code, Message string }

func (d *DialError) Error() string { return d.Code + ": " + d.Message }

// ErrTelephonyUnavailable means no originate handler answered.
var ErrTelephonyUnavailable = errors.New("the phone system is not answering click-to-dial requests")

// NormalizeDialTarget accepts an internal extension or a phone number.
func (e *Engine) NormalizeDialTarget(s string) (string, error) {
	if x := normExt(s); x != "" {
		return x, nil
	}
	p, err := connector.ParsePhone(s, e.opt.DefaultCountryCode)
	if err != nil {
		return "", err
	}
	return p.E164, nil
}

// ClickToDial sends zc.<tid>.call.cmd.originate and waits for the reply.
func (e *Engine) ClickToDial(ctx context.Context, tid string, req DialRequest, connectorID, correlationID string) (DialResult, error) {
	to, err := e.NormalizeDialTarget(req.ToNumber)
	if err != nil {
		return DialResult{}, err
	}
	data := map[string]any{"from_extension": req.FromExtension, "to_number": to, "ring_timeout_seconds": 30}
	if connectorID != "" || req.RecordID != "" {
		data["origin"] = map[string]string{"connector": connectorID, "record_id": req.RecordID}
	}
	var reply struct {
		OK      bool   `json:"ok"`
		CallID  string `json:"call_id"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	rctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	err = e.opt.Bus.Request(rctx, tid, "call.cmd.originate", correlationID, data, &reply)
	if errors.Is(err, events.ErrNoResponders) || errors.Is(err, context.DeadlineExceeded) {
		return DialResult{}, ErrTelephonyUnavailable
	}
	if err != nil {
		return DialResult{}, err
	}
	if !reply.OK {
		return DialResult{}, &DialError{Code: first(reply.Code, "originate_failed"), Message: reply.Message}
	}
	return DialResult{CallID: reply.CallID, ToNumber: to}, nil
}
