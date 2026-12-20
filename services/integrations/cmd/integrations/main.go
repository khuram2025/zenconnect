// Command integrations is ZenConnect's connector framework service: CRM and
// third-party integrations (screen-pop, call logging, click-to-dial,
// presence). See services/integrations/README.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/auth"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/hubspot"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/salesforce"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/sandbox"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/teams"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/webhook"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/server"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/webhooks"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// envDuration reads a Go duration ("1m", "45s"); "off" turns the feature off
// (a negative value), empty gives def.
func envDuration(k string, def time.Duration) time.Duration {
	v := os.Getenv(k)
	if v == "" {
		return def
	}
	if v == "off" {
		return -1
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < time.Second {
		return def
	}
	return d
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("integrations stopped", "err", err)
		os.Exit(1)
	}
}

// Registry returns every built-in connector.
func Registry() *connector.Registry {
	r := connector.NewRegistry()
	salesforce.Register(r)
	hubspot.Register(r)
	teams.Register(r)
	webhook.Register(r)
	// Synthetic records for trying AI actions (P3-02); no outside traffic. INTEGRATIONS_SANDBOX=0 hides it.
	if os.Getenv("INTEGRATIONS_SANDBOX") != "0" {
		sandbox.Register(r)
	}
	return r
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	box, err := secrets.Parse(os.Getenv("INTEGRATIONS_SECRET_KEYS"))
	if err != nil {
		return err
	}
	if !box.Enabled() {
		log.Warn("INTEGRATIONS_SECRET_KEYS is empty: connections that need secrets cannot be saved")
	}

	var st store.Store
	if dsn := env("INTEGRATIONS_DATABASE_URL", os.Getenv("DATABASE_URL")); dsn != "" {
		pg, err := store.OpenPostgres(ctx, dsn)
		if err != nil {
			return err
		}
		st = pg
	} else {
		log.Warn("no INTEGRATIONS_DATABASE_URL: using an in-memory store (dev only; nothing survives a restart)")
		st = store.NewMemory()
	}
	defer st.Close()

	var keys auth.KeySource
	if f := os.Getenv("AUTH_JWKS_FILE"); f != "" {
		k, err := auth.LoadJWKSFile(f)
		if err != nil {
			return err
		}
		keys = k
	} else {
		keys = &auth.RemoteJWKS{URL: env("AUTH_JWKS_URL", "http://127.0.0.1:8090/api/v1/auth/jwks.json")}
	}
	// Services that sign their own tokens (ADR 0025), one <service>.json per service; each key signs only for
	// service:<service>. Only the services in AUTH_JWKS_DIR_ONLY (default conv-intel: the copilot runs
	// agent-started actions with its own key, P2-11) are read from the shared directory.
	if dir := os.Getenv("AUTH_JWKS_DIR"); dir != "" {
		var only []string
		for _, n := range strings.Split(env("AUTH_JWKS_DIR_ONLY", "conv-intel"), ",") {
			if n = strings.TrimSpace(n); n != "" {
				only = append(only, n)
			}
		}
		callers := &auth.CallerDir{Dir: dir, Only: only, OnError: func(err error) { log.Error("caller keys: reload failed, keeping the last good set", "err", err) }}
		if err := callers.Load(); err != nil {
			return fmt.Errorf("AUTH_JWKS_DIR: %w", err)
		}
		if st, ok := keys.(auth.StaticKeys); ok {
			if dup, err := auth.Overlap(ctx, st, callers); err != nil {
				return err
			} else if len(dup) > 0 {
				return fmt.Errorf("AUTH_JWKS_DIR: key ids %v are also in the shared JWKS", dup)
			}
		}
		keys = auth.Merged{keys, callers}
	}

	var bus events.Bus = &events.LogBus{Log: log}
	var nbus *events.NATSBus
	if url := os.Getenv("NATS_URL"); url != "" {
		nbus, err = events.Connect(ctx, url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		bus = nbus
	} else {
		log.Warn("no NATS_URL: events are only logged and call events are not consumed")
	}
	defer bus.Close()

	allowPrivate, _ := strconv.ParseBool(os.Getenv("INTEGRATIONS_ALLOW_PRIVATE_NETWORKS"))
	// Webhook subscriptions (P3-13): integration events this service publishes are offered to them
	// directly (TeeBus); call and callback events come from JetStream below.
	egress := &netguard.Egress{UseProxy: true}
	var srv *server.Server
	hooks := &webhooks.Dispatcher{Store: st, Secrets: box, Log: log,
		Client: func(ctx context.Context, tid string) (*http.Client, error) { return srv.EgressClient(ctx, tid) }}
	if os.Getenv("INTEGRATIONS_WEBHOOKS") == "off" {
		hooks = nil
	}
	pubBus := bus
	if hooks != nil {
		pubBus = webhooks.TeeBus{Bus: bus, D: hooks}
	}
	eng := engine.New(engine.Options{
		Store: st, Registry: Registry(), Secrets: box, Bus: pubBus, Log: log,
		HTTP:               netguard.Client(netguard.Options{AllowPrivate: allowPrivate}),
		DefaultCountryCode: os.Getenv("INTEGRATIONS_DEFAULT_COUNTRY_CODE"),
		HealthInterval:     envDuration("INTEGRATIONS_HEALTH_INTERVAL", 0),
	})

	// AI action grants (ADR 0023): the AI gateway's grant key only, never the bearer-token keys.
	var grants *grant.Verifier
	if f := os.Getenv("INTEGRATIONS_GRANT_JWKS_FILE"); f != "" {
		gk, err := auth.LoadJWKSFile(f)
		if err != nil {
			return err
		}
		grants = &grant.Verifier{Keys: gk}
		log.Info("action grants checked", "keys", len(gk))
	} else {
		log.Warn("INTEGRATIONS_GRANT_JWKS_FILE not set: AI write actions are refused")
	}
	requireReads, _ := strconv.ParseBool(os.Getenv("INTEGRATIONS_REQUIRE_GRANT_FOR_READS"))

	srv = &server.Server{
		Store: st, Engine: eng, Log: log, Grants: grants, RequireGrantForReads: requireReads,
		Egress: egress, Hooks: hooks, WriteQueueWindow: envDuration("INTEGRATIONS_WRITE_QUEUE_WINDOW", 0),
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "integrations")},
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return errors.New("database unreachable")
			}
			return bus.Ready()
		},
	}

	go eng.RunWorker(ctx)
	go eng.RunBackground(ctx)
	go eng.RunHealth(ctx)
	if every := envDuration("INTEGRATIONS_WRITE_QUEUE_INTERVAL", 2*time.Second); every > 0 {
		go srv.RunWriteQueue(ctx, every)
	}
	if hooks != nil {
		go hooks.Run(ctx, time.Second)
	}
	if nbus != nil {
		go func() {
			if err := nbus.ConsumeCalls(ctx, 32, eng.HandleCallEvent); err != nil && ctx.Err() == nil {
				log.Error("call event consumer stopped", "err", err)
			}
		}()
		if hooks != nil {
			go func() {
				subj := []string{"zc.*.call.started", "zc.*.call.answered", "zc.*.call.ended"}
				if err := nbus.ConsumeStream(ctx, "ZC_CALL", "integrations-webhooks-calls", subj, 8, hooks.HandleEvent); err != nil && ctx.Err() == nil {
					log.Error("webhook call consumer stopped", "err", err)
				}
			}()
			go func() {
				subj := []string{"zc.*.callback.requested", "zc.*.callback.cancelled"}
				if err := nbus.ConsumeStream(ctx, "ZC_CALLBACK", "integrations-webhooks-callbacks", subj, 8, hooks.HandleEvent); err != nil && ctx.Err() == nil {
					log.Error("webhook callback consumer stopped", "err", err)
				}
			}()
		}
	}

	hs := &http.Server{
		Addr: env("INTEGRATIONS_ADDR", "127.0.0.1:8095"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second,
	}
	errc := make(chan error, 1)
	go func() { errc <- hs.ListenAndServe() }()
	log.Info("integrations listening", "addr", hs.Addr, "private_networks_allowed", allowPrivate)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return hs.Shutdown(sctx)
}
