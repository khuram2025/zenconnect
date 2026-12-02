// Package bus connects to NATS and publishes the reporting service's own
// events (zc.<tid>.report.<event>, CloudEvents structured mode, ADR 0003).
package bus

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/nats-io/nats.go"
)

const source = "service/reporting"

// Connect opens a NATS connection that reconnects forever.
func Connect(url, user, pass string, log *slog.Logger) (*nats.Conn, error) {
	opts := []nats.Option{nats.Name("reporting"), nats.MaxReconnects(-1), nats.ReconnectWait(time.Second),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) { log.Warn("nats disconnected", "err", err) }),
		nats.ReconnectHandler(func(*nats.Conn) { log.Info("nats reconnected") })}
	if user != "" {
		opts = append(opts, nats.UserInfo(user, pass))
	}
	return nats.Connect(url, opts...)
}

// Envelope is a CloudEvents 1.0 structured-mode event.
type Envelope struct {
	SpecVersion     string          `json:"specversion"`
	ID              string          `json:"id"`
	Type            string          `json:"type"`
	Source          string          `json:"source"`
	Time            time.Time       `json:"time"`
	TenantID        string          `json:"tenantid"`
	Subject         string          `json:"subject,omitempty"`
	DataContentType string          `json:"datacontenttype"`
	DataSchema      string          `json:"dataschema"`
	Data            json.RawMessage `json:"data"`
}

// Publisher publishes events on core NATS (a stream that captures
// zc.*.report.> will store them; this service creates none).
type Publisher struct {
	NC *nats.Conn
}

// Publish sends zc.<tid>.<event>.
func (p *Publisher) Publish(_ context.Context, tenantID, event, subject string, data map[string]any) error {
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	env := Envelope{SpecVersion: "1.0", ID: UUIDv7(), Type: "zc." + event, Source: source, Time: time.Now().UTC(),
		TenantID: tenantID, Subject: subject, DataContentType: "application/json", DataSchema: "zc." + event + "/v1", Data: b}
	body, err := json.Marshal(env)
	if err != nil {
		return err
	}
	msg := &nats.Msg{Subject: "zc." + tenantID + "." + event, Data: body, Header: nats.Header{}}
	msg.Header.Set(nats.MsgIdHdr, env.ID)
	return p.NC.PublishMsg(msg)
}

// LogPublisher logs events when NATS is not configured.
type LogPublisher struct{ Log *slog.Logger }

// Publish logs the event.
func (p LogPublisher) Publish(_ context.Context, tenantID, event, subject string, data map[string]any) error {
	p.Log.Info("event (NATS not configured)", "tenant", tenantID, "type", "zc."+event, "subject", subject, "data", data)
	return nil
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
