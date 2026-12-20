// Package engine runs the connector framework: it builds connector
// instances from stored connections, fans phone lookups out to them within
// a time budget, turns call events into screen-pops, call-log jobs and
// presence updates, and drives the call-log outbox with retries.
//
// Offline behaviour (on-site appliance without internet): every remote call
// goes through a per-connection circuit breaker. Once a connection fails to
// connect three times in a row it is skipped (lookups answer immediately
// with that source marked unreachable, so screen-pop never waits on a dead
// link) and call logs stay queued in Postgres until it answers again.
package engine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Options configure an Engine.
type Options struct {
	Store    store.Store
	Registry *connector.Registry
	Secrets  *secrets.Box
	Bus      events.Bus
	HTTP     *http.Client
	Log      *slog.Logger
	// DefaultCountryCode applies to numbers without an international prefix ("966").
	DefaultCountryCode string
	// LookupBudget bounds a screen-pop lookup across all connections (default 900ms).
	LookupBudget time.Duration
	// CallLogMaxAge is how long a call log keeps retrying (default 72h).
	CallLogMaxAge time.Duration
	// CallLogRetention keeps finished outbox rows this long (default 30 days).
	CallLogRetention time.Duration
	// PresenceInterval is the Teams presence poll period (default 30s).
	PresenceInterval time.Duration
	// HealthInterval is how often every enabled connection is checked
	// (default 30s, so a broken connection shows well within a minute even when a
	// check waits 10s for an answer; negative turns the check off). A status change is
	// stored and published as integration.connection.status_changed.
	HealthInterval time.Duration
	Now            func() time.Time
}

// Engine is safe for concurrent use.
type Engine struct {
	opt Options
	log *slog.Logger

	mu        sync.Mutex
	instances map[string]*instance

	actMu    sync.Mutex
	act      map[store.ActivityKey]int // activity not yet written (P3-11)
	breakers map[string]*breaker
	calls    *ttlCache[*callState]
	lookups  *ttlCache[LookupResult]
	// presence[tenant][extension] from remote systems (Teams).
	presence map[string]map[string]PresenceEntry
	// onCall[tenant|extension] = set of active call ids.
	onCall map[string]map[string]bool

	kick chan struct{}
}

// New returns an engine.
func New(o Options) *Engine {
	if o.LookupBudget == 0 {
		o.LookupBudget = 900 * time.Millisecond
	}
	if o.CallLogMaxAge == 0 {
		o.CallLogMaxAge = 72 * time.Hour
	}
	if o.CallLogRetention == 0 {
		o.CallLogRetention = 30 * 24 * time.Hour
	}
	if o.PresenceInterval == 0 {
		o.PresenceInterval = 30 * time.Second
	}
	if o.HealthInterval == 0 {
		o.HealthInterval = 30 * time.Second
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Log == nil {
		o.Log = slog.Default()
	}
	return &Engine{
		opt: o, log: o.Log,
		instances: map[string]*instance{}, breakers: map[string]*breaker{},
		calls: newTTLCache[*callState](20000), lookups: newTTLCache[LookupResult](5000),
		presence: map[string]map[string]PresenceEntry{}, onCall: map[string]map[string]bool{},
		kick: make(chan struct{}, 1),
	}
}

// Registry returns the connector registry.
func (e *Engine) Registry() *connector.Registry { return e.opt.Registry }

// Bus returns the event bus.
func (e *Engine) Bus() events.Bus { return e.opt.Bus }

// Secrets returns the secret box.
func (e *Engine) Secrets() *secrets.Box { return e.opt.Secrets }

// DefaultCountryCode returns the configured default country calling code.
func (e *Engine) DefaultCountryCode() string { return e.opt.DefaultCountryCode }

type instance struct {
	updated time.Time
	man     connector.Manifest
	cfg     connector.Config
	impl    connector.Connector
}

// Instance builds (or reuses) the connector for a connection. The cache is
// keyed by updated_at, so an edit takes effect on the next call.
func (e *Engine) Instance(c store.Connection) (*instance, error) {
	e.mu.Lock()
	if in, ok := e.instances[c.ID]; ok && in.updated.Equal(c.UpdatedAt) {
		e.mu.Unlock()
		return in, nil
	}
	e.mu.Unlock()
	man, factory, ok := e.opt.Registry.Get(c.Connector)
	if !ok {
		return nil, connector.Errf(connector.KindConfig, "connector %q is not available in this version", c.Connector)
	}
	sec := map[string]string{}
	if len(c.SecretCipher) > 0 {
		var err error
		if sec, err = e.opt.Secrets.Open(c.TenantID, c.ID, c.SecretKeyID, c.SecretCipher); err != nil {
			return nil, connector.Errf(connector.KindConfig, "cannot decrypt secrets: %v", err)
		}
	}
	cfg := connector.Config{TenantID: c.TenantID, ConnectionID: c.ID, Values: connector.WithDefaults(man, c.Config), Secrets: sec}
	impl, err := factory(cfg, connector.Deps{HTTP: e.opt.HTTP, Log: e.log.With("connection", c.ID), Now: e.opt.Now})
	if err != nil {
		return nil, err
	}
	in := &instance{updated: c.UpdatedAt, man: man, cfg: cfg, impl: impl}
	e.mu.Lock()
	e.instances[c.ID] = in
	e.mu.Unlock()
	return in, nil
}

// ForgetLookups drops a company's cached look-ups. Called when one of its
// connections is added, changed or deleted, so the card and screen-pops never
// show a record from a removed or switched-off system (they were cached 60 s).
func (e *Engine) ForgetLookups(tenantID string) {
	e.lookups.delPrefix(tenantID + "|")
}

// Forget drops a cached instance (after delete).
func (e *Engine) Forget(connectionID string) {
	e.mu.Lock()
	delete(e.instances, connectionID)
	delete(e.breakers, connectionID)
	e.mu.Unlock()
}

// ---- circuit breaker --------------------------------------------------

type breaker struct {
	fails     int
	openUntil time.Time
	status    string // last status written to the store
}

const breakerThreshold = 3

// allow reports whether a remote call may be tried now.
func (e *Engine) allow(connID string) (bool, time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	b := e.breakers[connID]
	if b == nil || b.openUntil.IsZero() || !e.opt.Now().Before(b.openUntil) {
		return true, time.Time{}
	}
	return false, b.openUntil
}

// record notes a remote call's outcome and updates the connection's stored
// status when it changes.
func (e *Engine) record(c store.Connection, err error) {
	e.mu.Lock()
	b := e.breakers[c.ID]
	if b == nil {
		b = &breaker{status: c.Status}
		e.breakers[c.ID] = b
	}
	now := e.opt.Now()
	status, detail := store.StatusOK, ""
	switch kind := connector.KindOf(err); {
	case err == nil:
		b.fails, b.openUntil = 0, time.Time{}
	case kind == connector.KindUnreachable || kind == connector.KindUpstream:
		b.fails++
		if b.fails >= breakerThreshold {
			backoff := 30 * time.Second << min(b.fails-breakerThreshold, 4) // 30s .. 8m
			b.openUntil = now.Add(min(backoff, 5*time.Minute))
		}
		status, detail = store.StatusUnreachable, err.Error()
		if b.fails < breakerThreshold {
			status = b.status // a single blip does not flip the status
		}
	case kind == connector.KindAuth:
		status, detail = store.StatusAuthFailed, err.Error()
	case kind == connector.KindConfig:
		status, detail = store.StatusError, err.Error()
	default:
		// A rejected request (bad data for one call) says nothing about
		// the connection's health.
		e.mu.Unlock()
		return
	}
	changed := status != b.status && status != ""
	if changed {
		b.status = status
	}
	e.mu.Unlock()
	if changed {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := e.opt.Store.SetConnectionStatus(ctx, c.TenantID, c.ID, status, detail, now); err != nil && !errors.Is(err, store.ErrNotFound) {
			e.log.Warn("store connection status", "connection", c.ID, "err", err)
		}
		e.opt.Bus.Publish(ctx, c.TenantID, "integration.connection.status_changed", "", "connection/"+c.ID,
			map[string]string{"connection_id": c.ID, "connector": c.Connector, "status": status})
		e.log.Info("connection status changed", "connection", c.ID, "connector", c.Connector, "status", status)
	}
}

// Check runs a connection's health check and stores the result.
func (e *Engine) Check(ctx context.Context, c store.Connection) (status, detail string, latency time.Duration) {
	start := e.opt.Now()
	in, err := e.Instance(c)
	if err == nil {
		detail, err = in.impl.Check(ctx)
	}
	latency = e.opt.Now().Sub(start)
	status = store.StatusOK
	switch connector.KindOf(err) {
	case connector.KindUnreachable, connector.KindUpstream, connector.KindRateLimited:
		status = store.StatusUnreachable
	case connector.KindAuth:
		status = store.StatusAuthFailed
	case connector.KindConfig, connector.KindInvalid:
		status = store.StatusError
	}
	if err != nil {
		detail = err.Error()
	} else {
		// A successful manual check also closes the breaker.
		e.mu.Lock()
		delete(e.breakers, c.ID)
		e.mu.Unlock()
	}
	if serr := e.opt.Store.SetConnectionStatus(ctx, c.TenantID, c.ID, status, detail, e.opt.Now()); serr != nil {
		e.log.Warn("store connection status", "connection", c.ID, "err", serr)
	}
	e.mu.Lock()
	if b := e.breakers[c.ID]; b != nil {
		b.status = status
	}
	e.mu.Unlock()
	return status, detail, latency
}

// ---- lookup -------------------------------------------------------------

// SourceStatus reports one connection's part in a lookup.
type SourceStatus struct {
	ConnectionID string `json:"connection_id"`
	Connector    string `json:"connector"`
	Name         string `json:"name"`
	// Status: ok, unreachable, timeout, error, auth_failed.
	Status    string `json:"status"`
	Error     string `json:"error,omitempty"`
	LatencyMS int64  `json:"latency_ms"`
	Matches   int    `json:"matches"`
}

// LookupResult is the answer to a phone lookup.
type LookupResult struct {
	Phone   string              `json:"phone"`
	Matches []connector.Contact `json:"matches"`
	Sources []SourceStatus      `json:"sources"`
	Cached  bool                `json:"cached"`
}

// ErrBadPhone is returned for input that is not a phone number.
var ErrBadPhone = connector.ErrBadPhone

// Lookup searches every enabled lookup-capable connection of the tenant in
// parallel and returns within the lookup budget with what it has.
func (e *Engine) Lookup(ctx context.Context, tenantID, raw string) (LookupResult, error) {
	p, err := connector.ParsePhone(raw, e.opt.DefaultCountryCode)
	if err != nil {
		return LookupResult{}, err
	}
	key := tenantID + "|" + p.E164
	if r, ok := e.lookups.get(key, e.opt.Now()); ok {
		r.Cached = true
		return r, nil
	}
	conns, err := e.opt.Store.EnabledConnections(ctx, tenantID)
	if err != nil {
		return LookupResult{}, err
	}
	type job struct {
		c  store.Connection
		lu connector.ContactLookuper
	}
	var jobs []job
	res := LookupResult{Phone: p.E164, Matches: []connector.Contact{}, Sources: []SourceStatus{}}
	for _, c := range conns {
		in, err := e.Instance(c)
		if err != nil {
			if man, _, ok := e.opt.Registry.Get(c.Connector); ok && man.Has(connector.CapContactLookup) {
				res.Sources = append(res.Sources, SourceStatus{ConnectionID: c.ID, Connector: c.Connector, Name: c.Name, Status: "error", Error: err.Error()})
			}
			continue
		}
		lu, ok := in.impl.(connector.ContactLookuper)
		if !ok || !in.man.Has(connector.CapContactLookup) {
			continue
		}
		jobs = append(jobs, job{c, lu})
	}
	lctx, cancel := context.WithTimeout(ctx, e.opt.LookupBudget)
	defer cancel()
	type out struct {
		src     SourceStatus
		matches []connector.Contact
	}
	results := make([]out, len(jobs))
	var wg sync.WaitGroup
	for i, j := range jobs {
		src := SourceStatus{ConnectionID: j.c.ID, Connector: j.c.Connector, Name: j.c.Name}
		if ok, until := e.allow(j.c.ID); !ok {
			src.Status, src.Error = "unreachable", "skipped until "+until.UTC().Format(time.RFC3339)+" after repeated connection failures"
			results[i] = out{src: src}
			continue
		}
		wg.Add(1)
		go func(i int, j job, src SourceStatus) {
			defer wg.Done()
			start := time.Now()
			m, err := j.lu.LookupContacts(lctx, p)
			src.LatencyMS = time.Since(start).Milliseconds()
			switch {
			case err == nil:
				src.Status, src.Matches = "ok", len(m)
			case lctx.Err() != nil && ctx.Err() == nil:
				src.Status, src.Error = "timeout", fmt.Sprintf("no answer within %s", e.opt.LookupBudget)
				err = nil // a slow CRM is not a dead CRM; do not trip the breaker
			case connector.KindOf(err) == connector.KindAuth:
				src.Status, src.Error = "auth_failed", err.Error()
			case connector.KindOf(err) == connector.KindUnreachable:
				src.Status, src.Error = "unreachable", err.Error()
			default:
				src.Status, src.Error = "error", err.Error()
			}
			if src.Status != "timeout" {
				e.record(j.c, err)
			}
			if src.Status == "ok" {
				e.Count(tenantID, j.c.ID, store.ActRead, store.ActorSystem)
			} else {
				e.Count(tenantID, j.c.ID, store.ActFailed, store.ActorSystem)
			}
			for k := range m {
				m[k].ConnectionID, m[k].Connector = j.c.ID, j.c.Connector
			}
			results[i] = out{src: src, matches: m}
		}(i, j, src)
	}
	wg.Wait()
	allOK := true
	for _, r := range results {
		res.Sources = append(res.Sources, r.src)
		res.Matches = append(res.Matches, r.matches...)
		allOK = allOK && r.src.Status == "ok"
	}
	for _, s := range res.Sources {
		allOK = allOK && s.Status == "ok"
	}
	if allOK {
		e.lookups.put(key, res, e.opt.Now().Add(60*time.Second))
	}
	return res, nil
}

// CallMatches returns the screen-pop computed when a call started.
func (e *Engine) CallMatches(tenantID, callID string) (CallScreenPop, bool) {
	st, ok := e.calls.get(tenantID+"|"+callID, e.opt.Now())
	if !ok {
		return CallScreenPop{}, false
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.screenPop(), true
}

// ---- presence ------------------------------------------------------------

// PresenceEntry is a remote presence for one extension.
type PresenceEntry struct {
	Extension      string `json:"extension"`
	ConnectionID   string `json:"connection_id"`
	Connector      string `json:"connector"`
	ExternalUserID string `json:"external_user_id"`
	connector.Presence
	UpdatedAt time.Time `json:"updated_at"`
}

// Presence returns remote presence for a tenant's linked extensions.
func (e *Engine) Presence(tenantID string) []PresenceEntry {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]PresenceEntry, 0, len(e.presence[tenantID]))
	for _, p := range e.presence[tenantID] {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Extension < out[j].Extension })
	return out
}

// ---- helpers -----------------------------------------------------------

func normExt(s string) string {
	s = strings.TrimSpace(s)
	for _, r := range s {
		if r < '0' || r > '9' {
			return ""
		}
	}
	if len(s) < 2 || len(s) > 8 {
		return ""
	}
	return s
}
