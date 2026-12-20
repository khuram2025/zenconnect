// Package webhooks sends a company's events to its webhook subscriptions (build plan P3-13, ADR 0028):
// signed per the Standard Webhooks spec (webhook-id, webhook-timestamp, webhook-signature: v1,<base64
// HMAC-SHA256 of "<id>.<timestamp>.<body>">), retried with backoff for 24 hours, with delivery
// statistics. Each event is delivered at most once per subscription (unique subscription + event id),
// and the body is the event's CloudEvents envelope, so its id stays the same on every retry.
//
// Events reach the dispatcher two ways: integration events this service publishes (TeeBus) and other
// services' events from JetStream (calls from ZC_CALL, callback requests from ZC_CALLBACK).
package webhooks

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// EventType is one event a subscription can ask for.
type EventType struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Group       string `json:"group"`
}

// EventTypes is the public catalogue (names without the zc. prefix).
var EventTypes = []EventType{
	{"call.started", "A call started (inbound, outbound or internal).", "Calls"},
	{"call.answered", "A call was answered.", "Calls"},
	{"call.ended", "A call ended, with its outcome and durations.", "Calls"},
	{"callback.requested", "A callback was requested through the API.", "Callbacks"},
	{"callback.cancelled", "A requested callback was cancelled.", "Callbacks"},
	{"integration.action.executed", "An AI agent, the copilot or a person ran an action in a connected system.", "Actions"},
	{"integration.write.queued", "A write was kept because its system was down.", "Actions"},
	{"integration.write.completed", "A kept write went through.", "Actions"},
	{"integration.write.failed", "A kept write was refused or expired; a person needs to follow up.", "Actions"},
	{"integration.connection.status_changed", "A connected system became reachable or unreachable.", "Systems"},
	{"webhook.test", "A test event sent from the console.", "Webhooks"},
}

// Known reports whether name is in the catalogue.
func Known(name string) bool {
	return slices.ContainsFunc(EventTypes, func(e EventType) bool { return e.Name == name })
}

// NewSecret returns a new signing secret ("whsec_" + base64 of 24 random bytes).
func NewSecret() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return "whsec_" + base64.StdEncoding.EncodeToString(b)
}

// Hint is the part of a secret the console shows.
func Hint(secret string) string {
	rest := strings.TrimPrefix(secret, "whsec_")
	if len(rest) < 4 {
		return "whsec_" + strings.Repeat("A", 4)
	}
	return "whsec_" + rest[:4]
}

// Sign returns the webhook-signature header value for secret ("whsec_<base64>").
func Sign(secret, msgID string, ts int64, body []byte) (string, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(secret, "whsec_"))
	if err != nil || len(key) < 16 {
		return "", errors.New("signing secret is not whsec_ followed by base64 of at least 16 bytes")
	}
	m := hmac.New(sha256.New, key)
	m.Write([]byte(msgID + "." + strconv.FormatInt(ts, 10) + "."))
	m.Write(body)
	return "v1," + base64.StdEncoding.EncodeToString(m.Sum(nil)), nil
}

// Verify checks a signature header (any of its space-separated v1 values) and the timestamp (5 min).
func Verify(secret, msgID, tsHeader, sigHeader string, body []byte, now time.Time) bool {
	ts, err := strconv.ParseInt(tsHeader, 10, 64)
	if err != nil || now.Sub(time.Unix(ts, 0)).Abs() > 5*time.Minute {
		return false
	}
	want, err := Sign(secret, msgID, ts, body)
	if err != nil {
		return false
	}
	for _, s := range strings.Fields(sigHeader) {
		if hmac.Equal([]byte(s), []byte(want)) {
			return true
		}
	}
	return false
}

// Store is what the dispatcher needs.
type Store interface {
	store.Webhooks
}

// Dispatcher fans events out and delivers them.
type Dispatcher struct {
	Store   Store
	Secrets *secrets.Box
	// Client returns the company's guarded HTTP client (egress allow-list, no redirects).
	Client func(ctx context.Context, tenantID string) (*http.Client, error)
	Log    *slog.Logger
	// Window is how long a delivery keeps retrying (default 24h).
	Window time.Duration
	Now    func() time.Time

	mu    sync.Mutex
	cache map[string]cachedSubs
}

type cachedSubs struct {
	subs []store.WebhookSub
	at   time.Time
}

func (d *Dispatcher) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

// Forget drops a company's cached subscriptions (after a change).
func (d *Dispatcher) Forget(tenantID string) {
	d.mu.Lock()
	delete(d.cache, tenantID)
	d.mu.Unlock()
}

func (d *Dispatcher) subs(ctx context.Context, tid string) ([]store.WebhookSub, error) {
	d.mu.Lock()
	if c, ok := d.cache[tid]; ok && d.now().Sub(c.at) < 30*time.Second {
		d.mu.Unlock()
		return c.subs, nil
	}
	d.mu.Unlock()
	all, err := d.Store.ListWebhooks(ctx, tid)
	if err != nil {
		return nil, err
	}
	on := all[:0:0]
	for _, s := range all {
		if s.Enabled {
			on = append(on, s)
		}
	}
	d.mu.Lock()
	if d.cache == nil {
		d.cache = map[string]cachedSubs{}
	}
	d.cache[tid] = cachedSubs{subs: on, at: d.now()}
	d.mu.Unlock()
	return on, nil
}

// PublicType turns an envelope type ("zc.call.ended") into the catalogue name ("call.ended").
func PublicType(t string) string { return strings.TrimPrefix(t, "zc.") }

// Offer queues env for every enabled subscription of the company that asked for its type.
func (d *Dispatcher) Offer(ctx context.Context, tenantID string, env events.Envelope) error {
	typ := PublicType(env.Type)
	if !Known(typ) || env.ID == "" {
		return nil
	}
	subs, err := d.subs(ctx, tenantID)
	if err != nil {
		return err
	}
	var ds []store.Delivery
	var payload []byte
	for _, s := range subs {
		if !slices.Contains(s.Events, typ) {
			continue
		}
		if payload == nil {
			if payload, err = json.Marshal(env); err != nil {
				return err
			}
			if len(payload) > 60000 {
				d.Log.Warn("event too large for a webhook; skipped", "type", typ, "bytes", len(payload))
				return nil
			}
		}
		ds = append(ds, store.Delivery{SubscriptionID: s.ID, EventID: env.ID, EventType: typ, Payload: payload})
	}
	if len(ds) == 0 {
		return nil
	}
	_, err = d.Store.EnqueueDeliveries(ctx, tenantID, ds)
	return err
}

// HandleEvent is an events.Handler for JetStream consumers.
func (d *Dispatcher) HandleEvent(ctx context.Context, subject string, env events.Envelope) error {
	tid := events.TenantFromSubject(subject)
	if tid == "" || (env.TenantID != "" && env.TenantID != tid) {
		return nil
	}
	return d.Offer(ctx, tid, env)
}

// Run delivers due deliveries until ctx ends.
func (d *Dispatcher) Run(ctx context.Context, every time.Duration) {
	if every <= 0 {
		every = time.Second
	}
	t := time.NewTicker(every)
	defer t.Stop()
	purge := d.now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		d.Drain(ctx)
		if d.now().Sub(purge) > time.Hour {
			purge = d.now()
			if _, err := d.Store.PurgeWebhooks(ctx, 7*24*time.Hour); err != nil {
				d.Log.Warn("purge webhook deliveries", "err", err)
			}
		}
	}
}

// Drain makes one pass over due deliveries, eight at a time.
func (d *Dispatcher) Drain(ctx context.Context) {
	due, err := d.Store.DueDeliveries(ctx, 100)
	if err != nil {
		d.Log.Warn("due webhook deliveries", "err", err)
		return
	}
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for _, r := range due {
		id, err := strconv.ParseInt(r.ID, 10, 64)
		if err != nil {
			continue
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(tid string, id int64) {
			defer func() { <-sem; wg.Done() }()
			d.deliver(ctx, tid, id)
		}(r.TenantID, id)
	}
	wg.Wait()
}

// backoff: 10 s, 30 s, 2 min, 10 min, 30 min, then hourly.
func backoff(attempts int) time.Duration {
	steps := []time.Duration{10 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute, 30 * time.Minute}
	if attempts-1 < len(steps) {
		return steps[max(attempts-1, 0)]
	}
	return time.Hour
}

func (d *Dispatcher) window() time.Duration {
	if d.Window > 0 {
		return d.Window
	}
	return 24 * time.Hour
}

func (d *Dispatcher) deliver(ctx context.Context, tid string, id int64) {
	dl, ok, err := d.Store.ClaimDelivery(ctx, tid, id, time.Minute)
	if err != nil || !ok {
		return
	}
	finish := func(status string, rs, lat *int, msg string, next time.Time) {
		if err := d.Store.FinishDelivery(ctx, tid, id, status, rs, lat, msg, next); err != nil {
			d.Log.Warn("finish webhook delivery", "id", id, "err", err)
		}
	}
	sub, err := d.Store.GetWebhook(ctx, tid, dl.SubscriptionID)
	if err != nil {
		finish(store.DeliveryFailed, nil, nil, "subscription removed", d.now())
		return
	}
	if !sub.Enabled {
		finish(store.DeliveryFailed, nil, nil, "subscription turned off", d.now())
		return
	}
	sec, err := d.Secrets.Open(tid, "webhook/"+sub.ID, sub.SecretKeyID, sub.SecretCipher)
	if err != nil {
		finish(store.DeliveryFailed, nil, nil, "signing secret cannot be decrypted", d.now())
		return
	}
	status, lat, err := d.Send(ctx, tid, sub.URL, sec["secret"], dl.EventID, dl.Payload)
	var rs *int
	if status > 0 {
		rs = &status
	}
	if err == nil {
		finish(store.DeliveryDelivered, rs, &lat, "", d.now())
		return
	}
	next := d.now().Add(backoff(dl.Attempts))
	// Give up after the window, or at once when the receiver refused it for good (4xx other than
	// 408 and 429) or the address is not allowed.
	permanent := connector.KindOf(err) == connector.KindConfig || (status >= 400 && status < 500 && status != 408 && status != 429)
	if permanent || next.After(dl.CreatedAt.Add(d.window())) {
		finish(store.DeliveryFailed, rs, &lat, err.Error(), d.now())
		return
	}
	finish(store.DeliveryPending, rs, &lat, err.Error(), next)
}

// Send posts one signed body. It returns the HTTP status (0 when there was none) and the time taken.
func (d *Dispatcher) Send(ctx context.Context, tid, url, secret, msgID string, body []byte) (int, int, error) {
	client, err := d.Client(ctx, tid)
	if err != nil {
		return 0, 0, err
	}
	ts := d.now().Unix()
	sig, err := Sign(secret, msgID, ts, body)
	if err != nil {
		return 0, 0, connector.Errf(connector.KindConfig, "%v", err)
	}
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(withPlain(rctx, url), http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, 0, connector.Errf(connector.KindConfig, "bad address")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "ZenConnect-Webhooks/1")
	req.Header.Set("webhook-id", msgID)
	req.Header.Set("webhook-timestamp", strconv.FormatInt(ts, 10))
	req.Header.Set("webhook-signature", sig)
	start := d.now()
	resp, err := client.Do(req)
	lat := int(d.now().Sub(start).Milliseconds())
	if err != nil {
		var blocked *connector.BlockedError
		if errors.As(err, &blocked) {
			return 0, lat, connector.Errf(connector.KindConfig, "%s", blocked.Error())
		}
		return 0, lat, connector.Errf(connector.KindUnreachable, "%s", cleanErr(err))
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.StatusCode, lat, nil
	}
	return resp.StatusCode, lat, &connector.Error{Kind: connector.KindUpstream, Status: resp.StatusCode, Msg: "receiver answered HTTP " + strconv.Itoa(resp.StatusCode)}
}

func cleanErr(err error) string {
	s := err.Error()
	if i := strings.Index(s, "?"); i >= 0 {
		s = s[:i]
	}
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

// TeeBus publishes as Bus does and also offers each event to the dispatcher (integration events this
// service publishes, which it does not consume back from JetStream).
type TeeBus struct {
	events.Bus
	D *Dispatcher
}

// Publish implements events.Bus.
func (t TeeBus) Publish(ctx context.Context, tenantID, typ, correlationID, subject string, data any) {
	t.Bus.Publish(ctx, tenantID, typ, correlationID, subject, data)
	if t.D == nil || !Known(typ) {
		return
	}
	env, err := events.New(tenantID, typ, correlationID, subject, data)
	if err != nil {
		return
	}
	go func() {
		octx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := t.D.Offer(octx, tenantID, env); err != nil {
			t.D.Log.Warn("offer event to webhooks", "type", typ, "err", err)
		}
	}()
}
