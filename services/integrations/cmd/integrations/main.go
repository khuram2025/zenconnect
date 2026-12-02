// Command integrations is ZenConnect's connector framework service: CRM and
// third-party integrations (screen-pop, call logging, click-to-dial,
// presence). See services/integrations/README.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/auth"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/hubspot"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/salesforce"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/teams"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/webhook"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/server"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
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
	eng := engine.New(engine.Options{
		Store: st, Registry: Registry(), Secrets: box, Bus: bus, Log: log,
		HTTP:               netguard.Client(netguard.Options{AllowPrivate: allowPrivate}),
		DefaultCountryCode: os.Getenv("INTEGRATIONS_DEFAULT_COUNTRY_CODE"),
	})

	srv := &server.Server{
		Store: st, Engine: eng, Log: log,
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
	if nbus != nil {
		go func() {
			if err := nbus.ConsumeCalls(ctx, 32, eng.HandleCallEvent); err != nil && ctx.Err() == nil {
				log.Error("call event consumer stopped", "err", err)
			}
		}()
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
