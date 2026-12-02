// Command ai-gateway is ZenConnect's provider-neutral AI gateway with
// deterministic guardrails. See services/ai-gateway/README.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/auth"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/events"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/providers"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/router"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/server"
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
		log.Error("ai-gateway stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load(env("AI_GATEWAY_POLICY_FILE", "config/policy.dev.json"))
	if err != nil {
		return err
	}
	provs, missing := providers.Build(cfg.Providers, os.Getenv)
	names := make([]string, 0, len(missing))
	for n := range missing {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		log.Warn("provider disabled", "provider", n, "reason", missing[n])
	}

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

	var pub events.Publisher = &events.LogPublisher{Log: log}
	ready := func() error { return nil }
	if url := os.Getenv("NATS_URL"); url != "" {
		np, err := events.NewNATS(ctx, url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		pub = np
		ready = func() error {
			if !np.Ready() {
				return errors.New("nats disconnected")
			}
			return nil
		}
	} else {
		log.Warn("NATS_URL not set: audit events go to the log only")
	}
	defer pub.Close()

	m := meter.New(cfg.Pricing)
	go func() {
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				m.Sweep(24 * time.Hour)
			}
		}
	}()

	srv := &server.Server{
		Cfg: cfg, Router: router.New(provs, missing, cfg.Providers), Meter: m, Events: pub, Log: log, Ready: ready,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "ai-gateway")},
	}
	hs := &http.Server{
		Addr: env("AI_GATEWAY_ADDR", ":8091"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 120 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("ai-gateway listening", "addr", hs.Addr, "providers", len(provs), "tenants", len(cfg.Tenants))
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
