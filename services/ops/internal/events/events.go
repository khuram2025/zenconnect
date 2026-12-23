// Package events connects services/ops to the event bus: it follows the queue router's stats
// (zc.<tid>.queue.stats_updated, core NATS) for the queue alerts, the phone system's calls per trunk
// (zc.<tid>.pbx.trunk.usage) and the host-network helper's checks (probe.HostSubject), and publishes alert
// transitions as zc.<tid>.ops.alert_fired / alert_resolved in the CloudEvents envelope (ADR 0003).
package events

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Envelope is the CloudEvents envelope every ZenConnect event uses.
type Envelope struct {
	SpecVersion     string          `json:"specversion"`
	ID              string          `json:"id"`
	Source          string          `json:"source"`
	Type            string          `json:"type"`
	Subject         string          `json:"subject,omitempty"`
	Time            time.Time       `json:"time"`
	DataContentType string          `json:"datacontenttype"`
	DataSchema      string          `json:"dataschema,omitempty"`
	TenantID        string          `json:"tenantid"`
	Data            json.RawMessage `json:"data"`
}

// Queues keeps the latest stats of every queue.
type Queues struct {
	mu sync.Mutex
	m  map[string]probe.Queue
}

// Queues returns a copy (implements probe.QueueSource).
func (q *Queues) Queues() []probe.Queue {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := make([]probe.Queue, 0, len(q.m))
	for _, v := range q.m {
		out = append(out, v)
	}
	return out
}

// Apply takes one stats event.
func (q *Queues) Apply(subject string, body []byte) {
	parts := strings.Split(subject, ".")
	if len(parts) < 4 || !store.IsUUID(parts[1]) {
		return
	}
	var env Envelope
	if json.Unmarshal(body, &env) != nil {
		return
	}
	var d struct {
		QueueID            string `json:"queue_id"`
		Name               string `json:"name"`
		DisplayName        string `json:"display_name"`
		Waiting            int    `json:"waiting"`
		LongestWaitSeconds int    `json:"longest_wait_seconds"`
		Agents             struct {
			LoggedIn int `json:"logged_in"`
		} `json:"agents"`
		BelowTarget []string  `json:"below_target"`
		At          time.Time `json:"at"`
	}
	if json.Unmarshal(env.Data, &d) != nil || d.QueueID == "" {
		return
	}
	at := d.At
	if at.IsZero() {
		at = env.Time
	}
	if at.IsZero() {
		at = time.Now()
	}
	name := d.DisplayName
	if name == "" {
		name = d.Name
	}
	q.mu.Lock()
	if q.m == nil {
		q.m = map[string]probe.Queue{}
	}
	q.m[parts[1]+"/"+d.QueueID] = probe.Queue{TenantID: parts[1], ID: d.QueueID, Name: name, Waiting: d.Waiting,
		LongestWait: d.LongestWaitSeconds, AgentsLoggedIn: d.Agents.LoggedIn, BelowTarget: d.BelowTarget, At: at.UTC()}
	q.mu.Unlock()
}

// Trunks keeps the calls in progress on every trunk.
type Trunks struct {
	mu sync.Mutex
	m  map[string]probe.TrunkUse
}

// TrunkUse returns a copy by trunk id (implements probe.TrunkSource).
func (t *Trunks) TrunkUse() map[string]probe.TrunkUse {
	t.mu.Lock()
	defer t.mu.Unlock()
	return maps.Clone(t.m)
}

// Apply takes one usage event.
func (t *Trunks) Apply(body []byte) {
	var env Envelope
	if json.Unmarshal(body, &env) != nil {
		return
	}
	var d struct {
		Trunks []struct {
			ID  string `json:"trunk_id"`
			In  int    `json:"in"`
			Out int    `json:"out"`
		} `json:"trunks"`
	}
	if json.Unmarshal(env.Data, &d) != nil {
		return
	}
	at := env.Time
	if at.IsZero() {
		at = time.Now()
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m == nil {
		t.m = map[string]probe.TrunkUse{}
	}
	for _, x := range d.Trunks {
		t.m[x.ID] = probe.TrunkUse{In: x.In, Out: x.Out, At: at.UTC()}
	}
}

// Bus is the NATS connection.
type Bus struct {
	NC *nats.Conn
}

// Connect connects with the app credentials under the given client name, retrying in the background.
func Connect(url, name, user, pass string) (*Bus, error) {
	opts := []nats.Option{nats.Name(name), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second), nats.RetryOnFailedConnect(true)}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, err
	}
	return &Bus{NC: nc}, nil
}

// FollowQueues subscribes to queue stats.
func (b *Bus) FollowQueues(q *Queues) error {
	_, err := b.NC.Subscribe("zc.*.queue.stats_updated", func(m *nats.Msg) { q.Apply(m.Subject, m.Data) })
	return err
}

// FollowTrunks subscribes to the calls per trunk.
func (b *Bus) FollowTrunks(t *Trunks) error {
	_, err := b.NC.Subscribe("zc.*.pbx.trunk.usage", func(m *nats.Msg) { t.Apply(m.Data) })
	return err
}

// FollowHost subscribes to the host-network helper's reports.
func (b *Bus) FollowHost(h *probe.HostChecks) error {
	_, err := b.NC.Subscribe(probe.HostSubject, func(m *nats.Msg) { h.Apply(m.Data) })
	return err
}

// newID returns a UUIDv4.
func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// Publish sends zc.<tid>.<typ> (core NATS; alerts are also kept in the database).
func (b *Bus) Publish(_ context.Context, tenantID, typ, subject string, data any) error {
	if b == nil || b.NC == nil {
		return nil
	}
	d, err := json.Marshal(data)
	if err != nil {
		return err
	}
	env := Envelope{SpecVersion: "1.0", ID: newID(), Source: "service/ops", Type: "zc." + typ, Subject: subject,
		Time: time.Now().UTC(), DataContentType: "application/json", DataSchema: "zc." + typ + "/v1", TenantID: tenantID, Data: d}
	body, _ := json.Marshal(env)
	return b.NC.Publish("zc."+tenantID+"."+typ, body)
}

// Connected reports the connection state.
func (b *Bus) Connected() bool { return b != nil && b.NC != nil && b.NC.IsConnected() }
