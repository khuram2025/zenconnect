package probe

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Target is one thing to check.
//
//	http  GET URL (/healthz); if Ready is set, GET it too: 200 + "ok" = up, otherwise degraded
//	bus   the service is connected to NATS under its name (host-network services the ops container
//	      cannot reach directly: pbx-control, pbx-provisioner)
//	sip   a SIP OPTIONS over UDP to URL (host:port) gets any answer (Kamailio, FreeSWITCH)
//	resp  Valkey PING (with AUTH)
//	host  the result of the same name in the host-network helper's last report (host.go)
//	ng    rtpengine's control port answers a ping
//	stun  a STUN/TURN server answers a binding request
type Target struct {
	Name     string `json:"name"`
	Label    string `json:"label"`
	Group    string `json:"group"`
	Check    string `json:"check"`
	URL      string `json:"url,omitempty"`
	Ready    string `json:"ready,omitempty"`
	Optional bool   `json:"optional,omitempty"`
}

// QueueSource returns the latest queue stats (from the bus).
type QueueSource interface{ Queues() []Queue }

// TrunkSource returns the calls in progress per trunk id (from the bus).
type TrunkSource interface{ TrunkUse() map[string]TrunkUse }

// Collector gathers a Snapshot.
type Collector struct {
	Targets        []Target
	HTTP           *http.Client
	DB             *store.DB
	NATSMonitorURL string // http://nats:8222
	ValkeyAddr     string
	ValkeyPassword string
	Disks          []Disk // Name + Path
	CertsDir       string
	Queues         QueueSource
	Trunks         TrunkSource
	Host           *HostChecks // nil: the host-network helper is not used
	PairDir        string      // where the pair's agent writes its status ("" = no standby server)
	Backups        func(ctx context.Context) (Backups, error)
	Licence        func(ctx context.Context) (LicenceInfo, error)
	Now            func() time.Time

	mu     sync.Mutex
	seenUp map[string]bool
	last   *Snapshot
}

// Last returns the latest snapshot (nil before the first).
func (c *Collector) Last() *Snapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.last
}

func (c *Collector) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// Collect checks everything once.
func (c *Collector) Collect(ctx context.Context) *Snapshot {
	s := &Snapshot{At: c.now().UTC()}
	var mu sync.Mutex
	addErr := func(src string, err error) {
		mu.Lock()
		s.CollectErrors = append(s.CollectErrors, src+": "+oneLine(err.Error()))
		mu.Unlock()
	}
	var wg sync.WaitGroup
	go1 := func(f func()) { wg.Add(1); go func() { defer wg.Done(); f() }() }

	go1(func() { s.Postgres = c.postgres(ctx) })
	go1(func() { s.NATS = c.nats(ctx) })
	wg.Wait()

	svcs := make([]ServiceStatus, len(c.Targets))
	for i, t := range c.Targets {
		go1(func() { svcs[i] = c.check(ctx, t, s.NATS) })
	}
	go1(func() { s.Disks = c.disks() })
	go1(func() { s.Certs = c.certs() })
	for _, t := range c.Targets {
		if t.Check == "resp" {
			go1(func() { s.Valkey = valkeyInfo(ctx, t.URL, c.ValkeyPassword) })
			break
		}
	}
	if c.DB != nil && s.Postgres.Up {
		go1(func() {
			if err := c.companyFacts(ctx, s, &mu); err != nil {
				addErr("database", err)
				s.CompaniesUnread = true
			}
		})
	} else {
		s.CompaniesUnread = true
	}
	if c.Host != nil && !c.Host.Fresh(c.now()) {
		addErr("host checks", fmt.Errorf("the ops-host helper has sent no report for %s", HostReportMaxAge))
	}
	s.Load = c.Host.Load(c.now())
	if c.PairDir != "" {
		p, err := ReadPair(c.PairDir)
		if err != nil {
			addErr("standby server", err)
			s.PairUnread = true
		}
		s.Pair = p
	}
	if c.Backups != nil {
		go1(func() {
			b, err := c.Backups(ctx)
			if err != nil {
				addErr("backups", err)
			}
			s.Backups = b
		})
	}
	if c.Licence != nil {
		go1(func() {
			l, err := c.Licence(ctx)
			if err != nil {
				addErr("licence", err)
				return
			}
			s.Licence = l
		})
	}
	wg.Wait()
	if c.Queues != nil {
		s.Queues = c.Queues.Queues()
	}
	if c.Trunks != nil {
		use := c.Trunks.TrunkUse()
		for i := range s.Trunks {
			if u, ok := use[s.Trunks[i].ID]; ok {
				at := u.At
				s.Trunks[i].In, s.Trunks[i].Out, s.Trunks[i].UsageAt = u.In, u.Out, &at
			}
		}
	}
	c.mu.Lock()
	if c.seenUp == nil {
		c.seenUp = map[string]bool{}
	}
	for i := range svcs {
		if svcs[i].State == Up || svcs[i].State == Degraded {
			c.seenUp[svcs[i].Name] = true
		}
		svcs[i].SeenUp = c.seenUp[svcs[i].Name]
	}
	s.Services = svcs
	sort.Strings(s.CollectErrors)
	c.last = s
	c.mu.Unlock()
	return s
}

func oneLine(s string) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

func (c *Collector) client() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 3 * time.Second}
}

func (c *Collector) check(ctx context.Context, t Target, n NATS) ServiceStatus {
	st := ServiceStatus{Name: t.Name, Label: t.Label, Group: t.Group, Check: t.Check, Optional: t.Optional, State: Unknown}
	if st.Label == "" {
		st.Label = t.Name
	}
	t0 := time.Now()
	defer func() { st.LatencyMS = float64(time.Since(t0).Microseconds()) / 1000 }()
	switch t.Check {
	case "http":
		code, body, err := c.get(ctx, t.URL)
		switch {
		case err != nil:
			st.State, st.Detail = Down, shortErr(err)
		case code >= 300:
			st.State, st.Detail = Down, fmt.Sprintf("health check answered %d", code)
		default:
			st.State = Up
			if t.Ready != "" {
				rc, rb, err := c.get(ctx, t.Ready)
				if err != nil || rc != 200 || !strings.Contains(strings.ToLower(rb), "ok") {
					st.State = Degraded
					st.Detail = readyDetail(rc, rb, err)
				}
			}
		}
		_ = body
	case "bus":
		if !n.Up {
			st.State, st.Detail = Unknown, "event bus unavailable"
			break
		}
		for _, name := range n.Clients {
			if name == t.Name {
				st.State = Up
				break
			}
		}
		if st.State != Up {
			st.State, st.Detail = Down, "not connected to the event bus"
		} else if h, ok := c.Host.Get(t.Name, c.now()); ok && h.State != Up {
			// connected, but its own health or readiness check fails (seen by the host-network helper)
			st.State, st.Detail = Degraded, h.Detail
		}
	case "host":
		if h, ok := c.Host.Get(t.Name, c.now()); ok {
			st.State, st.Detail = h.State, h.Detail
		} else {
			st.Detail = "not checked: the ops-host helper is not reporting"
		}
	case "ng":
		if err := ngPing(ctx, t.URL); err != nil {
			st.State, st.Detail = Down, shortErr(err)
		} else {
			st.State = Up
		}
	case "stun":
		if err := stunBinding(ctx, t.URL); err != nil {
			st.State, st.Detail = Down, shortErr(err)
		} else {
			st.State = Up
		}
	case "sip":
		if err := sipOptions(ctx, t.URL); err != nil {
			st.State, st.Detail = Down, shortErr(err)
		} else {
			st.State = Up
		}
	case "resp":
		if err := respPing(ctx, t.URL, c.ValkeyPassword); err != nil {
			st.State, st.Detail = Down, shortErr(err)
		} else {
			st.State = Up
		}
	}
	return st
}

func shortErr(err error) string {
	s := err.Error()
	switch {
	case strings.Contains(s, "connection refused"):
		return "connection refused"
	case strings.Contains(s, "no such host"):
		return "not running (name not found)"
	case strings.Contains(s, "deadline exceeded") || strings.Contains(s, "timeout"):
		return "no answer (timeout)"
	}
	return oneLine(s)
}

func readyDetail(code int, body string, err error) string {
	if err != nil {
		return "readiness: " + shortErr(err)
	}
	var m map[string]any
	if json.Unmarshal([]byte(body), &m) == nil {
		var bad []string
		for k, v := range m {
			if b, ok := v.(bool); ok && !b {
				bad = append(bad, k)
			}
		}
		sort.Strings(bad)
		if len(bad) > 0 {
			return "not ready: " + strings.Join(bad, ", ")
		}
	}
	return fmt.Sprintf("readiness answered %d", code)
}

func (c *Collector) get(ctx context.Context, url string) (int, string, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	res, err := c.client().Do(req)
	if err != nil {
		return 0, "", err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	return res.StatusCode, string(b), nil
}

func (c *Collector) postgres(ctx context.Context) Postgres {
	var p Postgres
	if c.DB == nil {
		return p
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	err := c.DB.Pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int,
		current_setting('max_connections')::int, pg_database_size(current_database())`).Scan(&p.Connections, &p.MaxConnections, &p.SizeBytes)
	p.Up = err == nil
	return p
}

func (c *Collector) nats(ctx context.Context) NATS {
	var n NATS
	if c.NATSMonitorURL == "" {
		return n
	}
	code, body, err := c.get(ctx, c.NATSMonitorURL+"/healthz")
	if err != nil || code != 200 {
		return n
	}
	_ = body
	n.Up = true
	if code, body, err := c.get(ctx, c.NATSMonitorURL+"/jsz"); err == nil && code == 200 {
		var j struct {
			Storage         int64 `json:"storage"`
			ReservedStorage int64 `json:"reserved_storage"`
			Config          struct {
				MaxStorage int64 `json:"max_storage"`
			} `json:"config"`
		}
		if json.Unmarshal([]byte(body), &j) == nil {
			n.JetStream = true
			n.StorageUsed = j.Storage
			n.StorageReserved = j.Config.MaxStorage
			if j.ReservedStorage > 0 && j.ReservedStorage < n.StorageReserved {
				n.StorageReserved = j.ReservedStorage
			}
		}
	}
	if code, body, err := c.get(ctx, c.NATSMonitorURL+"/connz?limit=1024"); err == nil && code == 200 {
		var cz struct {
			NumConnections int `json:"num_connections"`
			Connections    []struct {
				Name string `json:"name"`
			} `json:"connections"`
		}
		if json.Unmarshal([]byte(body), &cz) == nil {
			n.Connections = cz.NumConnections
			seen := map[string]bool{}
			for _, x := range cz.Connections {
				if x.Name != "" && !seen[x.Name] {
					seen[x.Name] = true
					n.Clients = append(n.Clients, x.Name)
				}
			}
			sort.Strings(n.Clients)
		}
	}
	return n
}

func (c *Collector) disks() []Disk {
	var out []Disk
	for _, d := range c.Disks {
		var fs syscall.Statfs_t
		if err := syscall.Statfs(d.Path, &fs); err != nil {
			continue
		}
		d.TotalBytes = fs.Blocks * uint64(fs.Bsize)
		d.FreeBytes = fs.Bavail * uint64(fs.Bsize)
		out = append(out, d)
	}
	return out
}

func (c *Collector) certs() []Cert {
	if c.CertsDir == "" {
		return nil
	}
	files, _ := filepath.Glob(filepath.Join(c.CertsDir, "*.crt"))
	pems, _ := filepath.Glob(filepath.Join(c.CertsDir, "*.pem"))
	files = append(files, pems...)
	sort.Strings(files)
	var out []Cert
	for _, f := range files {
		name := filepath.Base(f)
		if strings.Contains(name, "key") {
			continue
		}
		cert := Cert{Name: name}
		b, err := os.ReadFile(f)
		if err != nil {
			cert.Error = "cannot read the file"
			out = append(out, cert)
			continue
		}
		blk, _ := pem.Decode(b)
		if blk == nil || blk.Type != "CERTIFICATE" {
			continue // not a certificate (a key or a bundle of something else)
		}
		x, err := x509.ParseCertificate(blk.Bytes)
		if err != nil {
			cert.Error = "not a valid certificate"
		} else {
			cert.Subject, cert.NotAfter = x.Subject.CommonName, x.NotAfter
		}
		out = append(out, cert)
	}
	return out
}

// companyFacts reads trunks, connectors, AI providers and audit checks of every company under its
// own row-level security, plus the site's AI provider keys.
func (c *Collector) companyFacts(ctx context.Context, s *Snapshot, mu *sync.Mutex) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cs, err := c.DB.Companies(ctx)
	if err != nil {
		return err
	}
	var trunks []Trunk
	var conns []Connector
	var ais []AIProvider
	var audits []AuditCheck
	for _, co := range cs {
		err := c.DB.Tx(ctx, store.Scope{Tenant: co.ID}, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, `SELECT t.id::text, t.name,
				coalesce(s.state, 'unknown'), coalesce(s.last_error, ''), coalesce(m.state, 'unknown'), coalesce(m.detail, ''), m.link,
				(SELECT max(c.start_stamp) FROM cdrs c WHERE c.tenant_id = t.tenant_id AND c.trunk_id = t.id
					AND c.start_stamp > now() - interval '24 hours' AND (c.direction = 'inbound' OR c.answer_stamp IS NOT NULL)),
				(SELECT max(u.at) FROM trunk_samples u WHERE u.tenant_id = t.tenant_id AND u.trunk_id = t.id
					AND u.state = 'up' AND u.at > now() - interval '7 days'),
				coalesce(s.updated_at, t.created_at), coalesce(t.max_channels, 0), coalesce(t.max_outbound, 0)
				FROM sip_trunks t LEFT JOIN sip_trunk_status s ON s.trunk_id = t.id
				LEFT JOIN LATERAL (SELECT x.state, x.detail, x.link FROM trunk_samples x
					WHERE x.tenant_id = t.tenant_id AND x.trunk_id = t.id AND x.at > now() - interval '3 minutes'
					ORDER BY x.at DESC LIMIT 1) m ON true
				WHERE t.enabled ORDER BY t.name`)
			if err != nil {
				return fmt.Errorf("trunks: %w", err)
			}
			for rows.Next() {
				t := Trunk{TenantID: co.ID}
				var f trunkFacts
				if err := rows.Scan(&t.ID, &t.Name, &f.gateway, &f.gatewayError, &f.check, &f.checkDetail, &f.link, &f.lastCall, &f.lastUp,
					&t.Since, &t.MaxChannels, &t.MaxOutbound); err != nil {
					return err
				}
				t.State, t.Detail = f.judge()
				trunks = append(trunks, t)
			}
			rows.Close()
			rows, err = tx.Query(ctx, `SELECT id::text, name, connector, status, coalesce(status_detail, '') FROM integration_connections WHERE enabled ORDER BY name`)
			if err != nil {
				return fmt.Errorf("connections: %w", err)
			}
			for rows.Next() {
				x := Connector{TenantID: co.ID}
				if err := rows.Scan(&x.ID, &x.Name, &x.Kind, &x.Status, &x.Detail); err != nil {
					return err
				}
				x.Detail = oneLine(x.Detail)
				conns = append(conns, x)
			}
			rows.Close()
			rows, err = tx.Query(ctx, `SELECT id::text, name, provider, status, coalesce(status_detail, '') FROM ai_credentials WHERE tenant_id IS NOT NULL ORDER BY name`)
			if err != nil {
				return fmt.Errorf("ai providers: %w", err)
			}
			for rows.Next() {
				x := AIProvider{TenantID: co.ID}
				if err := rows.Scan(&x.ID, &x.Name, &x.Provider, &x.Status, &x.Detail); err != nil {
					return err
				}
				x.Detail = oneLine(x.Detail)
				ais = append(ais, x)
			}
			rows.Close()
			var a AuditCheck
			err = tx.QueryRow(ctx, `SELECT ok, at, coalesce(problem, '') FROM audit_checks WHERE tenant_id = $1 ORDER BY at DESC LIMIT 1`, co.ID).Scan(&a.OK, &a.At, &a.Problem)
			if err == nil {
				a.TenantID = co.ID
				audits = append(audits, a)
			} else if err != pgx.ErrNoRows {
				return fmt.Errorf("audit checks: %w", err)
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	// The site's own AI keys (019: visible with app.ai_scope = 'platform'; status columns only).
	err = c.DB.Tx(ctx, store.Scope{Extra: map[string]string{"app.ai_scope": "platform"}}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, name, provider, status, coalesce(status_detail, '') FROM ai_credentials WHERE tenant_id IS NULL ORDER BY name`)
		if err != nil {
			return fmt.Errorf("site ai providers: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var x AIProvider
			if err := rows.Scan(&x.ID, &x.Name, &x.Provider, &x.Status, &x.Detail); err != nil {
				return err
			}
			x.Detail = oneLine(x.Detail)
			ais = append(ais, x)
		}
		return rows.Err()
	})
	if err != nil {
		return err
	}
	mu.Lock()
	s.Trunks, s.Connectors, s.AIProviders, s.AuditChecks = trunks, conns, ais, audits
	mu.Unlock()
	return nil
}

// sipOptions sends one SIP OPTIONS over UDP to host:port and waits for any SIP answer.
func sipOptions(ctx context.Context, addr string) error {
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	tag := hex.EncodeToString(b)
	local := conn.LocalAddr().String()
	msg := fmt.Sprintf("OPTIONS sip:%s SIP/2.0\r\nVia: SIP/2.0/UDP %s;branch=z9hG4bK%s;rport\r\nMax-Forwards: 1\r\nFrom: <sip:ops@zenconnect.invalid>;tag=%s\r\nTo: <sip:%s>\r\nCall-ID: %s@ops\r\nCSeq: 1 OPTIONS\r\nUser-Agent: zenconnect-ops\r\nContent-Length: 0\r\n\r\n",
		addr, local, tag, tag[:8], addr, tag)
	if _, err := conn.Write([]byte(msg)); err != nil {
		return err
	}
	buf := make([]byte, 2048)
	n, err := conn.Read(buf)
	if err != nil {
		return err
	}
	if !strings.HasPrefix(string(buf[:n]), "SIP/2.0 ") {
		return fmt.Errorf("not a SIP answer")
	}
	return nil
}

// respPing sends AUTH (when a password is set) and PING to a Redis-protocol server.
func respPing(ctx context.Context, addr, password string) error {
	line, err := respAsk(ctx, addr, password, "PING")
	if err != nil {
		return err
	}
	if line != "+PONG" {
		return fmt.Errorf("unexpected answer to PING")
	}
	return nil
}

// respAsk signs in (when a password is set), sends one command and returns its answer: the line itself, or the
// text of a bulk string.
func respAsk(ctx context.Context, addr, password string, args ...string) (string, error) {
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	r := bufio.NewReader(conn)
	cmd := func(args ...string) (string, error) {
		var sb strings.Builder
		fmt.Fprintf(&sb, "*%d\r\n", len(args))
		for _, a := range args {
			fmt.Fprintf(&sb, "$%d\r\n%s\r\n", len(a), a)
		}
		if _, err := conn.Write([]byte(sb.String())); err != nil {
			return "", err
		}
		line, err := r.ReadString('\n')
		if err != nil {
			return "", err
		}
		line = strings.TrimSpace(line)
		size, bulk := strings.CutPrefix(line, "$")
		if !bulk {
			return line, nil
		}
		n, err := strconv.Atoi(size)
		if err != nil || n < 0 || n > 1<<20 {
			return "", fmt.Errorf("unexpected answer")
		}
		b := make([]byte, n)
		_, err = io.ReadFull(r, b)
		return string(b), err
	}
	if password != "" {
		if line, err := cmd("AUTH", password); err != nil || !strings.HasPrefix(line, "+OK") {
			if err == nil {
				err = fmt.Errorf("authentication refused")
			}
			return "", err
		}
	}
	return cmd(args...)
}

// valkeyInfo reads the session store's memory figures (zero values when it does not answer: valkey_down says so).
func valkeyInfo(ctx context.Context, addr, password string) Valkey {
	var v Valkey
	// INFO without a section has the memory and the eviction figures
	info, err := respAsk(ctx, addr, password, "INFO")
	if err != nil {
		return v
	}
	for _, line := range strings.Split(info, "\n") {
		k, val, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		n, _ := strconv.ParseInt(val, 10, 64)
		switch k {
		case "used_memory":
			v.UsedBytes = n
		case "maxmemory":
			v.MaxBytes = n
		case "maxmemory_policy":
			v.Policy = val
		case "evicted_keys":
			v.Evicted = n
		}
	}
	return v
}
