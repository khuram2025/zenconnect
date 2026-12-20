// Command ai-gateway is ZenConnect's provider-neutral AI gateway with
// deterministic guardrails. See services/ai-gateway/README.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/auth"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/events"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/features"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/grant"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/permissions"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/providers"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/router"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/secrets"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/server"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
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
	// The mock answers with fake text. On an installation without keys that must surface as
	// 503 providers_unavailable (callers then use their fallback), so it is opt-in.
	enableMock := os.Getenv("AI_GATEWAY_ENABLE_MOCK_PROVIDER") == "1"
	if !enableMock {
		providers.DropMocks(cfg.Providers, provs, missing)
	}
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
	_, remote := keys.(*auth.RemoteJWKS)
	// Keys in the shared JWKS that belong to one service (ADR 0025), e.g. voice-agent=service:voice-agent.
	if b := os.Getenv("AUTH_BOUND_KEYS"); b != "" {
		subjects, err := auth.ParseBoundKeys(b)
		if err != nil {
			return fmt.Errorf("AUTH_BOUND_KEYS: %w", err)
		}
		keys = auth.Bound{KeySource: keys, Subjects: subjects}
	}
	// Internal callers that sign their own service tokens, one <service>.json per service; each key
	// signs only for service:<service>. Re-read on change, so key rotation needs no restart.
	if dir := os.Getenv("AUTH_JWKS_DIR"); dir != "" {
		callers := &auth.CallerDir{Dir: dir, OnError: func(err error) { log.Error("caller keys: reload failed, keeping the last good set", "err", err) }}
		if err := callers.Load(); err != nil {
			return fmt.Errorf("AUTH_JWKS_DIR: %w", err)
		}
		if !remote {
			dup, err := auth.Overlap(ctx, keys, callers)
			if err != nil {
				return err
			}
			if len(dup) > 0 {
				return fmt.Errorf("AUTH_JWKS_DIR: key ids %v are also in the shared JWKS", dup)
			}
		}
		n, _ := callers.Keys(ctx)
		keys = auth.Merged{keys, callers}
		log.Info("caller keys loaded", "dir", dir, "keys", len(n))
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

	// Keys and model choices from the admin console (migration 019). Without a
	// database the policy file alone decides routing, as before.
	cat := catalog.MustLoad()
	var svc *settings.Service
	if dbURL := os.Getenv("DATABASE_URL"); dbURL != "" {
		store, err := settings.Open(ctx, dbURL)
		if err != nil {
			return err
		}
		defer store.Pool.Close()
		spec := os.Getenv("AI_GATEWAY_SECRETS_KEYS")
		if f := os.Getenv("AI_GATEWAY_SECRETS_KEYS_FILE"); f != "" {
			b, err := os.ReadFile(f)
			if err != nil {
				return err
			}
			spec = strings.TrimSpace(string(b))
		}
		var keys *secrets.Keyring
		if spec != "" {
			if keys, err = secrets.Parse(spec); err != nil {
				return err
			}
		} else {
			log.Warn("AI_GATEWAY_SECRETS_KEYS not set: provider keys cannot be saved or used from the console")
		}
		svc = &settings.Service{
			Store: store, Keys: keys, Catalog: cat, Events: pub, Log: log,
			AllowPrivateTenantURLs: os.Getenv("AI_GATEWAY_ALLOW_PRIVATE_URLS") == "1",
			EnableMock:             enableMock,
		}
	} else {
		log.Warn("DATABASE_URL not set: AI settings from the console are off; the policy file decides routing")
	}

	// Catalog list prices price console-chosen models; the policy file wins.
	prices := map[string]config.Price{}
	for k, p := range cat.Prices() {
		prices[k] = config.Price{InputPerMTok: p.InputPerMTok, OutputPerMTok: p.OutputPerMTok}
	}
	for k, p := range cfg.Pricing {
		prices[k] = p
	}
	m := meter.New(prices)
	// Durable usage and daily budgets (P2-19, migration 095): flushed about once a second and on shutdown.
	if svc != nil {
		m.UseStore(settings.UsageStore{Store: svc.Store}, func(tid string, h meter.Hit) {
			pub.Publish(context.Background(), tid, "budget."+h.Kind, "", "budget/"+h.Budget.Scope+"/"+h.Budget.ScopeID, map[string]any{
				"day": h.Day, "scope": h.Budget.Scope, "scope_id": h.Budget.ScopeID, "daily_usd": h.Budget.DailyUSD,
				"spent_usd": h.Budget.SpentUSD, "action": h.Budget.Action, "warn_pct": h.Budget.WarnPct, "stopped": h.Budget.Stopped,
			})
			log.Warn("AI budget "+h.Kind, "tenant_id", tid, "scope", h.Budget.Scope, "scope_id", h.Budget.ScopeID, "spent_usd", h.Budget.SpentUSD, "daily_usd", h.Budget.DailyUSD)
		}, func(what string, err error) {
			if err != nil {
				log.Warn("AI usage store: "+what, "err", err)
			}
		})
		flushed := make(chan struct{})
		go func() { m.Run(ctx, time.Second); close(flushed) }()
		defer func() { <-flushed }()
	} else {
		log.Warn("DATABASE_URL not set: AI usage is kept in memory only and daily budgets are off")
	}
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

	// Action grants (ADR 0023): the gateway's own key; its public half goes to integrations only.
	var grants *grant.Signer
	switch kid := env("AI_GATEWAY_GRANT_KID", "ai-gateway"); {
	case os.Getenv("AI_GATEWAY_GRANT_KEY") != "":
		if grants, err = grant.SignerFromHex(os.Getenv("AI_GATEWAY_GRANT_KEY"), kid); err != nil {
			return fmt.Errorf("AI_GATEWAY_GRANT_KEY: %w", err)
		}
	case os.Getenv("AI_GATEWAY_GRANT_KEY_FILE") != "":
		if grants, err = grant.LoadSigner(os.Getenv("AI_GATEWAY_GRANT_KEY_FILE"), kid); err != nil {
			return err
		}
	}
	if grants != nil {
		log.Info("action grants on", "kid", grants.Kid)
	} else {
		log.Warn("AI_GATEWAY_GRANT_KEY not set: no action grants, so integrations refuses AI write actions")
	}

	// AI off switches (ADR 0024): the appliance's own list works with no database.
	off, unknown := features.Parse(os.Getenv("AI_GATEWAY_FEATURES_OFF"))
	if len(unknown) > 0 {
		return fmt.Errorf("AI_GATEWAY_FEATURES_OFF: unknown feature(s) %s", strings.Join(unknown, ", "))
	}
	sw := &features.Switches{Appliance: off}
	if svc != nil {
		sw.Source = settings.FeatureSource{Store: svc.Store}
	}
	if len(off) > 0 {
		log.Warn("AI features turned off for the whole appliance", "features", strings.Join(off, ","))
	}

	// Company AI action permissions (P3-03): cached 30 s, so a change applies within a minute everywhere.
	perms := &permissions.Set{}
	if svc != nil {
		perms.Source = server.PermissionSource{Store: svc.Store}
	}

	srv := &server.Server{Grants: grants, Features: sw, Permissions: perms,
		Cfg: cfg, Router: router.New(provs, missing, cfg.Providers), Meter: m, Events: pub, Log: log, Ready: ready, Settings: svc,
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
