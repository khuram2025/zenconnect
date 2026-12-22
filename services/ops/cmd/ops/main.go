// Command ops watches a ZenConnect appliance (System status, alerts, central logs, support bundle),
// keeps its offline licence, and serves the settings change history with revert and configuration
// export/import. See services/ops/README.md.
//
//	ops                          run the service
//	ops healthcheck              exit 0 when the local service answers /healthz (container health check)
//	ops host-checks              check the phone system from the host network and report over the event bus
//	ops host-checks alive        exit 0 while that program is reporting (container health check of ops-host)
//	ops licence keygen  --id <key id> --out <dir>                       new licence signing key pair
//	ops licence sign    --key <private> --in <licence.json> --out <file> sign a licence (offline machine)
//	ops licence inspect <file> [--trust <dir>]                          show and verify a licence file
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/auth"
	"github.com/khuram2025/zenconnect/services/ops/internal/cfgsync"
	"github.com/khuram2025/zenconnect/services/ops/internal/events"
	"github.com/khuram2025/zenconnect/services/ops/internal/history"
	"github.com/khuram2025/zenconnect/services/ops/internal/licence"
	"github.com/khuram2025/zenconnect/services/ops/internal/logs"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/server"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

var version = "dev"

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func main() {
	if len(os.Args) > 1 {
		var err error
		switch os.Args[1] {
		case "healthcheck":
			err = healthcheck()
		case "licence", "license":
			err = licenceCmd(os.Args[2:])
		case "host-checks":
			if len(os.Args) > 2 && os.Args[2] == "alive" {
				err = hostChecksAlive(hostReportFile, time.Now())
			} else {
				err = hostChecks()
			}
		default:
			err = fmt.Errorf("unknown command %q (healthcheck, host-checks, licence)", os.Args[1])
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "ops:", err)
			os.Exit(1)
		}
		return
	}
	logStore := &logs.Store{Dir: os.Getenv("OPS_LOG_DIR")}
	if n, err := strconv.Atoi(os.Getenv("OPS_LOG_RETENTION_DAYS")); err == nil && n > 0 {
		logStore.RetentionDays = n
	}
	log := slog.New(slog.NewJSONHandler(multi{os.Stdout, logs.Writer{S: logStore, Service: "ops"}}, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log, logStore); err != nil {
		log.Error("ops stopped", "err", err)
		os.Exit(1)
	}
}

type multi []interface{ Write([]byte) (int, error) }

func (m multi) Write(p []byte) (int, error) {
	for _, w := range m {
		_, _ = w.Write(p)
	}
	return len(p), nil
}

func healthcheck() error {
	addr := env("OPS_ADDR", ":8110")
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	c := http.Client{Timeout: 2 * time.Second}
	res, err := c.Get("http://" + addr + "/healthz")
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("status %d", res.StatusCode)
	}
	return nil
}

// hostReportFile is touched with every report ops-host sends; it has no web server to ask.
var hostReportFile = filepath.Join(os.TempDir(), "ops-host-report")

// hostChecksAlive returns an error when the last report is too old, or there was none.
func hostChecksAlive(file string, now time.Time) error {
	st, err := os.Stat(file)
	if err != nil {
		return err
	}
	if age := now.Sub(st.ModTime()); age > probe.HostReportMaxAge {
		return fmt.Errorf("the last report was sent %s ago", age.Round(time.Second))
	}
	return nil
}

// hostChecks runs the helper on the host network (compose service ops-host, probe/host.go) until it is stopped.
func hostChecks() error {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	bus, err := events.Connect(env("NATS_URL", "nats://127.0.0.1:4222"), "ops-host", os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"))
	if err != nil {
		return err
	}
	defer bus.NC.Close()
	targets := probe.HostTargets(os.Getenv("OPS_SIP_IP"), os.Getenv("OPS_TURN_ADDR"))
	log.Info("host checks started", "targets", len(targets))
	probe.RunHostChecks(ctx, targets, 10*time.Second,
		func(b []byte) error {
			// FlushTimeout waits for the server, so a report that only sits in the client's buffer does not count.
			if err := errors.Join(bus.NC.Publish(probe.HostSubject, b), bus.NC.FlushTimeout(5*time.Second)); err != nil {
				return err
			}
			return os.WriteFile(hostReportFile, nil, 0o600)
		},
		func(err error) { log.Warn("send host checks", "err", err) })
	return nil
}

// mailCompany picks the company whose mail account sends the appliance's own alerts: the named one (by id, or
// by the short name web-admin uses), or on a one-company appliance its company. Never one of several customers.
func mailCompany(cs []store.Company, id, slug, deployment string) string {
	if id != "" {
		return id
	}
	if slug != "" {
		for _, c := range cs {
			if c.Slug == slug {
				return c.ID
			}
		}
		return ""
	}
	if deployment == "multi" || len(cs) == 0 {
		return ""
	}
	return cs[0].ID
}

// DefaultTargets are the compose stack's services (deploy/compose/docker-compose.yml). With host, the services
// on the host network are included, with the results the ops-host helper reports; turn adds the media relay.
func DefaultTargets(sipIP string, host, turn bool) []probe.Target {
	h := func(name, label, group string, port int, ready bool, optional bool) probe.Target {
		t := probe.Target{Name: name, Label: label, Group: group, Check: "http", URL: fmt.Sprintf("http://%s:%d/healthz", name, port), Optional: optional}
		if ready {
			t.Ready = fmt.Sprintf("http://%s:%d/readyz", name, port)
		}
		return t
	}
	ts := []probe.Target{
		{Name: "valkey", Label: "Session store (Valkey)", Group: "data", Check: "resp", URL: "valkey:6379"},
		h("web-admin", "Web console", "apps", 8090, true, false),
		h("acd", "Queues and routing", "contact_center", 8093, true, false),
		h("dialer", "Outbound dialer", "contact_center", 8105, true, false),
		h("ivr-studio", "IVR studio", "contact_center", 8092, false, false),
		h("channels", "Messaging channels", "contact_center", 8100, false, false),
		h("reporting", "Reporting", "contact_center", 8104, false, false),
		h("recordings", "Call recording", "telephony", 8108, false, false),
		h("device-provisioning", "Desk phones", "telephony", 8094, false, false),
		h("ai-gateway", "AI gateway", "ai", 8091, false, false),
		h("conv-intel", "Copilot and quality", "ai", 8102, false, false),
		h("voice-agent", "AI voice agents", "ai", 8101, false, false),
		h("integrations", "Integrations", "apps", 8095, false, false),
		h("collab", "Team chat and presence", "apps", 8107, false, false),
		{Name: "livekit", Label: "Meetings (LiveKit)", Group: "apps", Check: "http", URL: "http://livekit:7880/"},
		{Name: "pbx-control", Label: "Call control", Group: "telephony", Check: "bus"},
		{Name: "pbx-provisioner", Label: "Phone system configuration", Group: "telephony", Check: "bus"},
	}
	if host {
		ts = append(ts,
			probe.Target{Name: "freeswitch", Label: "Calls and voicemail (FreeSWITCH)", Group: "telephony", Check: "host"},
			probe.Target{Name: "kamailio", Label: "SIP edge (Kamailio)", Group: "telephony", Check: "host"},
			probe.Target{Name: "rtpengine", Label: "Call audio relay (RTPEngine)", Group: "telephony", Check: "host"},
			probe.Target{Name: "media-gateway", Label: "Call audio to AI (media gateway)", Group: "telephony", Check: "host"})
		if turn {
			ts = append(ts, probe.Target{Name: "turn", Label: "Browser audio relay (TURN)", Group: "telephony", Check: "host"})
		}
	} else if sipIP != "" {
		ts = append(ts, probe.Target{Name: "kamailio", Label: "SIP edge (Kamailio)", Group: "telephony", Check: "sip", URL: sipIP + ":5060", Optional: true})
	}
	return ts
}

func run(log *slog.Logger, logStore *logs.Store) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dbURL := os.Getenv("OPS_DATABASE_URL")
	if dbURL == "" {
		return errors.New("OPS_DATABASE_URL is required")
	}
	db, err := store.Open(ctx, dbURL)
	if err != nil {
		return err
	}
	defer db.Close()

	keys, err := loadVerifierKeys()
	if err != nil {
		return err
	}
	ver := &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "ops")}

	if logStore.Dir != "" {
		if err := os.MkdirAll(logStore.Dir, 0o750); err != nil {
			return err
		}
	}
	if addr := os.Getenv("OPS_SYSLOG_ADDR"); addr != "" && addr != "off" {
		go func() {
			if err := logStore.ListenUDP(ctx, addr); err != nil {
				log.Error("syslog receiver", "err", err)
			}
		}()
	}

	var bus *events.Bus
	queues, trunks := &events.Queues{}, &events.Trunks{}
	var host *probe.HostChecks
	if os.Getenv("OPS_HOST_CHECKS") == "1" {
		host = &probe.HostChecks{}
	}
	if url := os.Getenv("NATS_URL"); url != "" {
		bus, err = events.Connect(url, "ops", os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"))
		if err != nil {
			log.Warn("event bus", "err", err)
		} else {
			defer bus.NC.Close()
			if err := bus.FollowQueues(queues); err != nil {
				log.Warn("queue stats", "err", err)
			}
			if err := bus.FollowTrunks(trunks); err != nil {
				log.Warn("trunk usage", "err", err)
			}
			if host != nil {
				if err := bus.FollowHost(host); err != nil {
					log.Warn("host checks", "err", err)
				}
			}
		}
	}

	kr := licence.BuiltIn()
	if err := licence.LoadTrustDir(os.Getenv("OPS_LICENCE_TRUST_DIR"), kr); err != nil {
		log.Warn("licence trust keys", "err", err)
	}
	appID := os.Getenv("OPS_APPLIANCE_ID")
	if appID == "" {
		appID = licence.ApplianceIDFrom(env("OPS_MACHINE_ID_FILE", "/host/machine-id"))
	}
	lic := &licence.Manager{DB: db, Keys: kr, ApplianceID: appID}
	backups := &probe.BackupSource{DB: db, Dir: os.Getenv("OPS_BACKUP_STATUS_DIR")}

	var targets []probe.Target
	if f := os.Getenv("OPS_TARGETS_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(b, &targets); err != nil {
			return fmt.Errorf("%s: %w", f, err)
		}
	} else {
		targets = DefaultTargets(os.Getenv("OPS_SIP_IP"), host != nil, os.Getenv("OPS_TURN_ADDR") != "")
	}
	var disks []probe.Disk
	for _, d := range strings.Split(env("OPS_DISKS", "data=/"), ",") {
		if name, path, ok := strings.Cut(strings.TrimSpace(d), "="); ok {
			disks = append(disks, probe.Disk{Name: name, Path: path})
		}
	}
	col := &probe.Collector{
		Targets: targets, DB: db, NATSMonitorURL: os.Getenv("OPS_NATS_MONITOR_URL"),
		ValkeyPassword: os.Getenv("VALKEY_PASSWORD"), Disks: disks, CertsDir: os.Getenv("OPS_CERTS_DIR"), Queues: queues,
		Trunks: trunks, Host: host,
		Backups: backups.Summary, PairDir: backups.Dir,
		Licence: func(ctx context.Context) (probe.LicenceInfo, error) {
			st, err := lic.Status(ctx)
			if err != nil {
				return probe.LicenceInfo{}, err
			}
			info := probe.LicenceInfo{State: st.State, DaysLeft: st.DaysLeft}
			if len(st.Warnings) > 0 {
				info.Message = st.Warnings[0].Message
			}
			return info, nil
		},
	}
	pg := &alerts.PGStore{DB: db}
	hostname, _ := os.Hostname()
	if h := os.Getenv("OPS_HOSTNAME"); h != "" {
		hostname = h
	}
	var pub alerts.Publisher
	if bus != nil {
		pub = bus
	}
	deployment := env("ZC_DEPLOYMENT", "appliance")
	notifier := &alerts.ChannelNotifier{DB: db, Bus: pub, Log: log, Hostname: hostname, ConsoleURL: os.Getenv("OPS_CONSOLE_URL"),
		MailCompany: func(ctx context.Context) string {
			cs, _ := db.Companies(ctx)
			return mailCompany(cs, os.Getenv("ZC_SITE_COMPANY_ID"), os.Getenv("ZC_SITE_COMPANY"), deployment)
		},
		Site: func(ctx context.Context) []string {
			cs, _ := db.Companies(ctx)
			ids := make([]string, 0, len(cs))
			for _, c := range cs {
				ids = append(ids, c.ID)
			}
			return ids
		}}
	th := alerts.DefaultThresholds()
	if v, err := strconv.ParseFloat(os.Getenv("OPS_DISK_LOW_PCT"), 64); err == nil && v > 0 {
		th.DiskLowPct = v
	}
	if v, err := strconv.Atoi(os.Getenv("OPS_QUEUE_WAITING")); err == nil && v > 0 {
		th.QueueWaiting = v
	}
	engine := &alerts.Engine{Rules: alerts.Rules(), T: th, Store: pg, Notifier: notifier}

	interval := 15 * time.Second
	if d, err := time.ParseDuration(os.Getenv("OPS_INTERVAL")); err == nil && d >= time.Second {
		interval = d
	}
	recorder, statusPage := &history.Recorder{DB: db}, &history.Status{DB: db}
	var checked atomic.Bool
	var lastDur atomic.Int64
	go func() {
		t := time.NewTicker(interval)
		defer t.Stop()
		lastPurge := time.Time{}
		for {
			t0 := time.Now()
			snap := col.Collect(ctx)
			lastDur.Store(int64(time.Since(t0)))
			if _, err := engine.Evaluate(ctx, snap); err != nil {
				log.Warn("alert evaluation", "err", err)
			}
			if err := recorder.Add(ctx, snap); err != nil {
				log.Warn("metrics history", "err", err)
			}
			statusPage.Observe(snap)
			checked.Store(true)
			if time.Since(lastPurge) > 24*time.Hour {
				lastPurge = time.Now()
				if _, err := pg.Purge(ctx); err != nil {
					log.Warn("alert purge", "err", err)
				}
				if _, err := db.Pool.Exec(ctx, "SELECT cfg_purge()"); err != nil {
					log.Warn("history purge", "err", err)
				}
				logStore.Prune()
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()

	own := []string{"ai-gateway", "voice-agent"}
	srv := &server.Server{
		Verifier: ver, DB: db, Collector: col, Engine: engine, Alerts: pg, Logs: logStore, Licence: lic, Backups: backups,
		Config: &cfgsync.Service{DB: db}, StatusPage: statusPage, Log: log, Version: env("ZC_VERSION", version), Hostname: hostname,
		Deployment: deployment, SiteCompany: os.Getenv("ZC_SITE_COMPANY_ID"),
		MetricsToken: os.Getenv("OPS_METRICS_TOKEN"), OwnMetrics: own,
		Ready: checked.Load, LastCollect: func() time.Duration { return time.Duration(lastDur.Load()) },
	}
	hs := &http.Server{Addr: env("OPS_ADDR", ":8110"), Handler: srv.Routes(), ReadHeaderTimeout: 10 * time.Second, WriteTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("ops listening", "addr", hs.Addr, "targets", len(targets), "appliance_id", appID, "licence_keys", len(kr))
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func loadVerifierKeys() (auth.KeySource, error) {
	if f := os.Getenv("AUTH_JWKS_FILE"); f != "" {
		return auth.LoadJWKSFile(f)
	}
	if u := os.Getenv("AUTH_JWKS_URL"); u != "" {
		return &auth.RemoteJWKS{URL: u}, nil
	}
	return nil, errors.New("AUTH_JWKS_FILE or AUTH_JWKS_URL is required")
}

func licenceCmd(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: ops licence keygen|sign|inspect ...")
	}
	switch args[0] {
	case "keygen":
		fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
		id := fs.String("id", "", "key id (letters, digits, . _ -)")
		out := fs.String("out", ".", "directory for <id>.key (private, 600) and <id>.pub")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		pub, priv, err := licence.GenerateKey(*id)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(*out, *id+".key"), licence.EncodePrivate(*id, priv), 0o600); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(*out, *id+".pub"), []byte(pub), 0o644); err != nil {
			return err
		}
		fmt.Printf("wrote %s.key (keep offline) and %s.pub\n", *id, *id)
		return nil
	case "sign":
		fs := flag.NewFlagSet("sign", flag.ContinueOnError)
		key := fs.String("key", "", "private key file")
		in := fs.String("in", "", "licence JSON (the \"licence\" object)")
		out := fs.String("out", "", "licence file to write")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		kb, err := os.ReadFile(*key)
		if err != nil {
			return err
		}
		id, priv, err := licence.DecodePrivate(kb)
		if err != nil {
			return err
		}
		lb, err := os.ReadFile(*in)
		if err != nil {
			return err
		}
		var l licence.Licence
		dec := json.NewDecoder(strings.NewReader(string(lb)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&l); err != nil {
			return fmt.Errorf("%s: %w", *in, err)
		}
		if l.IssuedAt.IsZero() {
			l.IssuedAt = time.Now().UTC().Truncate(time.Second)
		}
		f, err := licence.Sign(l, id, priv)
		if err != nil {
			return err
		}
		b, _ := json.MarshalIndent(f, "", "  ")
		if *out == "" {
			fmt.Println(string(b))
			return nil
		}
		return os.WriteFile(*out, append(b, '\n'), 0o644)
	case "inspect":
		fs := flag.NewFlagSet("inspect", flag.ContinueOnError)
		trust := fs.String("trust", "", "directory of trusted *.pub keys")
		if len(args) < 2 {
			return errors.New("usage: ops licence inspect <file> [--trust <dir>]")
		}
		if err := fs.Parse(args[2:]); err != nil {
			return err
		}
		b, err := os.ReadFile(args[1])
		if err != nil {
			return err
		}
		kr := licence.BuiltIn()
		if err := licence.LoadTrustDir(*trust, kr); err != nil {
			return err
		}
		f, err := licence.Parse(b, kr)
		if err != nil {
			return err
		}
		o, _ := json.MarshalIndent(f.Licence, "", "  ")
		fmt.Printf("valid signature (key %s)\n%s\n", f.KeyID, o)
		return nil
	}
	return fmt.Errorf("unknown licence command %q", args[0])
}
