package ingest

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nats-io/nats.go/jetstream"
)

// Feed is one stream the service reads.
type Feed struct {
	Stream  string   `json:"stream"`
	Durable string   `json:"consumer"`
	Filters []string `json:"subjects"`
	Owner   string   `json:"owner"`
}

// Feeds are the streams report facts come from. The owners create the streams;
// this service only adds durable consumers, and waits for streams that do not
// exist yet (the voice agent and QA services are newer than the ACD).
var Feeds = []Feed{
	{Stream: "ZC_QUEUE", Durable: "reporting-queue", Filters: []string{"zc.*.queue.contact.>"}, Owner: "acd"},
	{Stream: "ZC_AGENT", Durable: "reporting-agent", Filters: []string{"zc.*.agent.state_changed"}, Owner: "acd"},
	{Stream: "ZC_CALL", Durable: "reporting-call", Filters: []string{"zc.*.call.started", "zc.*.call.answered", "zc.*.call.ended"}, Owner: "pbx-control"},
	{Stream: "ZC_VOICE", Durable: "reporting-voice", Filters: []string{"zc.*.voice.ended"}, Owner: "voice-agent"},
	{Stream: "ZC_INSIGHT", Durable: "reporting-insight", Filters: []string{"zc.*.insight.evaluation_completed"}, Owner: "conv-intel"},
}

// TenantRunner runs fn in a transaction scoped to a tenant (store.InTenant).
type TenantRunner interface {
	InTenant(ctx context.Context, tenantID string, fn func(pgx.Tx) error) error
}

// FeedStatus is reported on /readyz and the status endpoint.
type FeedStatus struct {
	Feed
	State       string     `json:"state"` // waiting_for_stream, consuming, stopped
	Applied     int64      `json:"applied"`
	Rejected    int64      `json:"rejected"`
	Retries     int64      `json:"retries"`
	Pending     uint64     `json:"pending"`
	LastEventAt *time.Time `json:"last_event_at"`
	LastError   string     `json:"last_error,omitempty"`
}

// Ingester consumes every feed.
type Ingester struct {
	JS    jetstream.JetStream
	DB    TenantRunner
	Log   *slog.Logger
	Feeds []Feed
	// RetryEvery is how often to look for missing streams (default 30 s).
	RetryEvery time.Duration

	mu     sync.Mutex
	status map[string]*FeedStatus
}

// Start begins consuming in the background until ctx ends.
func (in *Ingester) Start(ctx context.Context) {
	if in.Feeds == nil {
		in.Feeds = Feeds
	}
	if in.RetryEvery <= 0 {
		in.RetryEvery = 30 * time.Second
	}
	in.mu.Lock()
	in.status = map[string]*FeedStatus{}
	for _, f := range in.Feeds {
		in.status[f.Durable] = &FeedStatus{Feed: f, State: "waiting_for_stream"}
	}
	in.mu.Unlock()
	for _, f := range in.Feeds {
		go in.run(ctx, f)
	}
}

// Status returns a snapshot of every feed.
func (in *Ingester) Status() []FeedStatus {
	in.mu.Lock()
	defer in.mu.Unlock()
	out := make([]FeedStatus, 0, len(in.Feeds))
	for _, f := range in.Feeds {
		if s := in.status[f.Durable]; s != nil {
			out = append(out, *s)
		}
	}
	return out
}

func (in *Ingester) update(durable string, fn func(*FeedStatus)) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if s := in.status[durable]; s != nil {
		fn(s)
	}
}

func (in *Ingester) run(ctx context.Context, f Feed) {
	for {
		cons, err := in.JS.CreateOrUpdateConsumer(ctx, f.Stream, jetstream.ConsumerConfig{
			Durable:        f.Durable,
			FilterSubjects: f.Filters,
			AckPolicy:      jetstream.AckExplicitPolicy,
			// Everything the stream still holds: a new install backfills its retention window.
			DeliverPolicy: jetstream.DeliverAllPolicy,
			AckWait:       30 * time.Second,
			// One message in flight keeps events of a contact or agent in order.
			MaxAckPending: 1,
			MaxDeliver:    -1,
		})
		if err == nil {
			cc, err := cons.Consume(func(msg jetstream.Msg) { in.handle(ctx, f, msg) },
				jetstream.PullMaxMessages(64), jetstream.ConsumeErrHandler(func(_ jetstream.ConsumeContext, err error) {
					in.update(f.Durable, func(s *FeedStatus) { s.LastError = err.Error() })
				}))
			if err == nil {
				in.update(f.Durable, func(s *FeedStatus) { s.State = "consuming"; s.LastError = "" })
				in.Log.Info("consuming report events", "stream", f.Stream, "consumer", f.Durable)
				tick := time.NewTicker(15 * time.Second)
				for {
					select {
					case <-ctx.Done():
						tick.Stop()
						cc.Stop()
						in.update(f.Durable, func(s *FeedStatus) { s.State = "stopped" })
						return
					case <-tick.C:
						ictx, cancel := context.WithTimeout(ctx, 5*time.Second)
						info, err := cons.Info(ictx)
						cancel()
						if err == nil {
							in.update(f.Durable, func(s *FeedStatus) { s.Pending = info.NumPending + uint64(info.NumAckPending) })
						}
					}
				}
			}
		}
		if err != nil {
			msg := err.Error()
			if errors.Is(err, jetstream.ErrStreamNotFound) {
				msg = "stream " + f.Stream + " does not exist yet (created by " + f.Owner + ")"
			}
			in.update(f.Durable, func(s *FeedStatus) { s.State = "waiting_for_stream"; s.LastError = msg })
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(in.RetryEvery):
		}
	}
}

func (in *Ingester) handle(ctx context.Context, f Feed, msg jetstream.Msg) {
	env, err := Parse(msg.Subject(), msg.Data())
	if err == nil {
		err = in.DB.InTenant(ctx, env.TenantID, func(tx pgx.Tx) error { return Apply(ctx, tx, env) })
	}
	switch {
	case err == nil:
		if aerr := msg.Ack(); aerr != nil {
			in.Log.Warn("ack failed", "stream", f.Stream, "err", aerr)
		}
		t := env.Time
		in.update(f.Durable, func(s *FeedStatus) { s.Applied++; s.LastEventAt = &t })
	case errors.Is(err, ErrMalformed):
		in.Log.Warn("rejected report event", "stream", f.Stream, "subject", msg.Subject(), "err", err)
		_ = msg.Term()
		in.update(f.Durable, func(s *FeedStatus) { s.Rejected++; s.LastError = err.Error() })
	default:
		// Database trouble: retry the same message (nothing else is in flight, so order holds).
		in.Log.Error("applying report event failed; will retry", "stream", f.Stream, "err", err)
		_ = msg.NakWithDelay(5 * time.Second)
		in.update(f.Durable, func(s *FeedStatus) { s.Retries++; s.LastError = err.Error() })
	}
}
