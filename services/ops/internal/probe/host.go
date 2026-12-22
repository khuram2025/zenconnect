package probe

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"
)

// The phone system runs on the host network and listens on the host's loopback or on ports the firewall
// closes, so the ops container cannot reach it. The same program runs once more on the host network
// (`ops host-checks`, compose service ops-host): it checks those services and sends the results over the
// event bus every 10 seconds.

// HostSubject carries the helper's reports (core NATS).
const HostSubject = "ops.host.checks"

// HostReportMaxAge is how old a report may be before its results count as unknown (four missed).
const HostReportMaxAge = 45 * time.Second

// HostReport is one round of the helper's checks.
type HostReport struct {
	At     time.Time       `json:"at"`
	Checks []ServiceStatus `json:"checks"`
	Load   *Load           `json:"load,omitempty"`
}

// HostTargets are the checks the helper makes. turnAddr is the media relay's address ("" = not used).
func HostTargets(sipIP, turnAddr string) []Target {
	ts := []Target{
		{Name: "rtpengine", Check: "ng", URL: "127.0.0.1:2223"},
		{Name: "media-gateway", Check: "http", URL: "http://127.0.0.1:8100/healthz"},
		{Name: "pbx-control", Check: "http", URL: "http://127.0.0.1:8099/healthz", Ready: "http://127.0.0.1:8099/readyz"},
		{Name: "pbx-provisioner", Check: "http", URL: "http://127.0.0.1:8098/healthz", Ready: "http://127.0.0.1:8098/readyz"},
	}
	if sipIP != "" {
		ts = append(ts, Target{Name: "freeswitch", Check: "sip", URL: sipIP + ":5070"},
			Target{Name: "kamailio", Check: "sip", URL: sipIP + ":5060"})
	}
	if turnAddr != "" {
		ts = append(ts, Target{Name: "turn", Check: "stun", URL: turnAddr})
	}
	return ts
}

// RunHostChecks checks the targets and the load every interval until ctx ends and hands each report to send.
func RunHostChecks(ctx context.Context, targets []Target, every time.Duration, send func([]byte) error, onErr func(error)) {
	c := &Collector{}
	m := &loadMeter{proc: "/proc", ng: "127.0.0.1:2223"}
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		r := c.HostChecksOnce(ctx, targets)
		var err error
		if r.Load, err = m.read(ctx, time.Now()); err != nil && onErr != nil {
			onErr(fmt.Errorf("load: %w", err))
		}
		b, _ := json.Marshal(r)
		if err := send(b); err != nil && onErr != nil {
			onErr(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// HostChecksOnce makes every check once, side by side.
func (c *Collector) HostChecksOnce(ctx context.Context, targets []Target) HostReport {
	r := HostReport{At: c.now().UTC(), Checks: make([]ServiceStatus, len(targets))}
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r.Checks[i] = c.check(ctx, t, NATS{})
		}()
	}
	wg.Wait()
	return r
}

// HostChecks keeps the helper's latest report.
type HostChecks struct {
	mu   sync.Mutex
	last HostReport
}

// Apply takes one report from the bus.
func (h *HostChecks) Apply(body []byte) {
	var r HostReport
	if json.Unmarshal(body, &r) != nil || r.At.IsZero() {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.At.After(h.last.At) {
		h.last = r
	}
}

// Get returns a service's result; ok is false without a fresh report that has it.
func (h *HostChecks) Get(name string, now time.Time) (st ServiceStatus, ok bool) {
	if h == nil {
		return st, false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if now.Sub(h.last.At) > HostReportMaxAge {
		return st, false
	}
	for _, x := range h.last.Checks {
		if x.Name == name {
			return x, true
		}
	}
	return st, false
}

// Load returns the server's load; nil without a fresh report that has it.
func (h *HostChecks) Load(now time.Time) *Load {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if now.Sub(h.last.At) > HostReportMaxAge {
		return nil
	}
	return h.last.Load
}

// Fresh reports whether the helper is reporting.
func (h *HostChecks) Fresh(now time.Time) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return now.Sub(h.last.At) <= HostReportMaxAge
}

// udpAsk sends one datagram and returns the answer.
func udpAsk(ctx context.Context, addr string, msg []byte) ([]byte, error) {
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := conn.Write(msg); err != nil {
		return nil, err
	}
	buf := make([]byte, 64<<10) // rtpengine's figures are several kilobytes
	n, err := conn.Read(buf)
	if err != nil {
		return nil, err
	}
	return buf[:n], nil
}

// ngPing sends rtpengine's "ping" control command: <cookie> d7:command4:pinge -> <cookie> d6:result4:ponge.
func ngPing(ctx context.Context, addr string) error {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	cookie := hex.EncodeToString(b)
	ans, err := udpAsk(ctx, addr, []byte(cookie+" d7:command4:pinge"))
	if err != nil {
		return err
	}
	if s := string(ans); !strings.HasPrefix(s, cookie+" ") || !strings.Contains(s, "4:pong") {
		return fmt.Errorf("unexpected answer to ping")
	}
	return nil
}

// stunBinding sends a STUN binding request (RFC 8489), which every TURN server answers without a login.
func stunBinding(ctx context.Context, addr string) error {
	msg := make([]byte, 20)
	binary.BigEndian.PutUint16(msg[0:], 0x0001)     // binding request, no attributes
	binary.BigEndian.PutUint32(msg[4:], 0x2112A442) // magic cookie
	_, _ = rand.Read(msg[8:])
	ans, err := udpAsk(ctx, addr, msg)
	if err != nil {
		return err
	}
	if len(ans) < 20 || binary.BigEndian.Uint16(ans) != 0x0101 || string(ans[4:20]) != string(msg[4:20]) {
		return fmt.Errorf("unexpected answer to a STUN request")
	}
	return nil
}
