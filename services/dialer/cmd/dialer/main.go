// Command dialer runs ZenConnect's outbound campaigns: preview, progressive,
// power and predictive dialing with per-country compliance packs. See
// services/dialer/README.md and ADR 0012.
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
	_ "time/tzdata" // calling hours need time zones even in a distroless image

	"github.com/khuram2025/zenconnect/services/dialer/internal/auth"
	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/crm"
	"github.com/khuram2025/zenconnect/services/dialer/internal/natsio"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
	"github.com/khuram2025/zenconnect/services/dialer/internal/runtime"
	"github.com/khuram2025/zenconnect/services/dialer/internal/server"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// trunkReserve reads DIALER_TRUNK_RESERVE_PCT: the share of a trunk's lines campaigns leave free (0 = none).
func trunkReserve(v string) (int, error) {
	if v == "" {
		return campaign.DefaultTrunkReservePct, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 || n > 90 {
		return 0, errors.New("DIALER_TRUNK_RESERVE_PCT must be 0 to 90")
	}
	if n == 0 {
		return -1, nil
	}
	return n, nil
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("dialer stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if p := os.Getenv("DIALER_LAB_PREFIX"); p != "" {
		if err := phone.EnableLab(p); err != nil {
			return err
		}
		if err := compliance.EnableLab(); err != nil {
			return err
		}
		log.Warn("lab numbers enabled: test-only country ZZ with a permissive pack; unset DIALER_LAB_PREFIX on a real install", "prefix", p)
	}

	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		return errors.New("DATABASE_URL is required (postgres://zen_app:...@127.0.0.1:5432/zenconnect)")
	}
	st, err := store.Open(ctx, dbURL, log)
	if err != nil {
		return err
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

	reserve, err := trunkReserve(os.Getenv("DIALER_TRUNK_RESERVE_PCT"))
	if err != nil {
		return err
	}
	m := &runtime.Manager{Store: st, Log: log, TrunkReservePct: reserve}
	var bus *natsio.Bus
	if url := os.Getenv("NATS_URL"); url != "" {
		bus, err = natsio.Connect(ctx, url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		defer bus.Close()
		m.Placer, m.Pub, m.Stats = bus, bus, bus
	} else {
		log.Warn("NATS_URL not set: events go to the log and no calls can be placed")
		m.Placer, m.Pub = natsio.NoPlacer{}, natsio.LogPublisher{Log: log}
	}
	if err := m.LoadAll(ctx); err != nil {
		return err
	}
	if bus != nil {
		if err := bus.Consume(ctx, m); err != nil {
			return err
		}
	}
	go m.Run(ctx, 500*time.Millisecond)

	// P4-14: each completed attempt's result to the company's CRM through the action framework (ADR 0023),
	// with the dialer's own signing key (service:dialer), the AI gateway's grant and services/integrations.
	crmOn := false
	if kf, gw, in := os.Getenv("DIALER_SIGNING_KEY_FILE"), os.Getenv("AI_GATEWAY_URL"), os.Getenv("INTEGRATIONS_URL"); kf != "" && gw != "" && in != "" {
		signer, err := crm.LoadSigner(kf, env("DIALER_SIGNING_KEY_ID", "dialer"))
		if err != nil {
			// Dialling does not depend on it: run without, and say how to fix it (deploy/compose/service-keys.sh).
			log.Error("results to CRM off: no usable signing key (run deploy/compose/service-keys.sh)", "file", kf, "err", err)
		} else {
			wr := &crm.Writer{Store: st, Signer: signer, GatewayURL: gw, IntegrationURL: in, Log: log, Publish: m.Pub.Publish}
			go wr.Run(ctx, 2*time.Second)
			crmOn = true
			log.Info("results to CRM enabled", "ai_gateway", gw, "integrations", in)
		}
	} else {
		log.Info("results to CRM off: set DIALER_SIGNING_KEY_FILE, AI_GATEWAY_URL and INTEGRATIONS_URL to enable")
	}

	srv := &server.Server{
		Store: st, Engines: m, Log: log, CRMEnabled: crmOn,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "dialer")},
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return errors.New("database unreachable")
			}
			if bus != nil && !bus.Ready() {
				return errors.New("nats disconnected")
			}
			return nil
		},
	}
	hs := &http.Server{Addr: env("DIALER_ADDR", ":8105"), Handler: srv.Handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 120 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("dialer listening", "addr", hs.Addr)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
