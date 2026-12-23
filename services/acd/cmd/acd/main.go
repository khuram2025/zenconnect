// Command acd is ZenConnect's contact center router: queues, skills-based
// routing and agent states. See services/acd/README.md and ADR 0005.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/auth"
	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/natsio"
	"github.com/khuram2025/zenconnect/services/acd/internal/runtime"
	"github.com/khuram2025/zenconnect/services/acd/internal/server"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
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
		log.Error("acd stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		return errors.New("DATABASE_URL is required (postgres://zen_app:...@127.0.0.1:5432/zenconnect)")
	}
	st, err := store.Open(ctx, dbURL, log)
	if err != nil {
		return err
	}
	defer st.Close()
	writer := store.NewWriter(context.WithoutCancel(ctx), st, 20000)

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

	m := &runtime.Manager{Configs: st, Persister: writer, Log: log, OnDecision: writer.SaveDecision}
	var bus *natsio.Bus
	if url := os.Getenv("NATS_URL"); url != "" {
		bus, err = natsio.Connect(ctx, url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		defer bus.Close()
		bus.Start(ctx)
		m.Publisher, m.Commander, m.Calls = bus, bus, bus
	} else {
		log.Warn("NATS_URL not set: events go to the log and calls cannot be bridged")
		m.Publisher, m.Commander = natsio.LogPublisher{Log: log}, natsio.NoCommander{}
	}

	if err := m.LoadAll(ctx); err != nil {
		return err
	}
	go m.Run(ctx, 250*time.Millisecond)
	go (&runtime.Trainer{Manager: m, Data: st}).Run(ctx, time.Minute)
	if bus != nil {
		if _, err := bus.ServeCommands(ctx, m); err != nil {
			return err
		}
		bus.ConsumeCallEvents(ctx, m)
		bus.ConsumeConversationEvents(ctx, m)
		go m.RunCallChecks(ctx, engine.CallCheckInterval)
	}

	srv := &server.Server{
		Store: st, Engines: m, Log: log,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "acd")},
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
	hs := &http.Server{
		Addr: env("ACD_ADDR", ":8093"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 120 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
		_ = writer.Flush(sctx)
	}()
	log.Info("acd listening", "addr", hs.Addr, "tenants", len(m.Tenants()))
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
