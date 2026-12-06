// Command collab is ZenConnect's presence and internal team chat service for
// agents and staff. See services/collab/README.md and
// docs/adr/0015-presence-and-team-chat.md.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/collab/internal/api"
	"github.com/khuram2025/zenconnect/services/collab/internal/auth"
	"github.com/khuram2025/zenconnect/services/collab/internal/events"
	"github.com/khuram2025/zenconnect/services/collab/internal/hub"
	"github.com/khuram2025/zenconnect/services/collab/internal/presence"
	"github.com/khuram2025/zenconnect/services/collab/internal/store"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func main() {
	// Container health check (the image has no shell or curl): collab -healthcheck
	if len(os.Args) > 1 && os.Args[1] == "-healthcheck" {
		os.Exit(healthcheck())
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("collab stopped", "err", err)
		os.Exit(1)
	}
}

func healthcheck() int {
	addr := env("COLLAB_ADDR", "127.0.0.1:8107")
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	c := &http.Client{Timeout: 2 * time.Second}
	res, err := c.Get("http://" + addr + "/healthz")
	if err != nil {
		return 1
	}
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		return 1
	}
	return 0
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dsn := env("COLLAB_DATABASE_URL", os.Getenv("DATABASE_URL"))
	if dsn == "" {
		return errors.New("COLLAB_DATABASE_URL is required")
	}
	st, err := store.Open(ctx, dsn)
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

	var bus events.Bus = &events.MemBus{Log: log}
	if url := os.Getenv("NATS_URL"); url != "" {
		nb, err := events.Connect(url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		bus = nb
	} else {
		log.Warn("no NATS_URL: presence does not see calls or queue states, and no collab events are published")
	}
	defer bus.Close()

	h := &hub.Hub{}
	eng := &presence.Engine{Loader: st, Log: log}
	srv := &api.Server{
		Store: st, Presence: eng, Hub: h, Bus: bus, Log: log,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "collab")},
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return errors.New("database unreachable")
			}
			return bus.Ready()
		},
	}
	eng.Registrations = func(ctx context.Context, tid string) ([]string, error) {
		raw, err := bus.Request(ctx, tid, "pbx.cmd.registrations", map[string]any{})
		if err != nil {
			return nil, err
		}
		var rep struct {
			OK         bool     `json:"ok"`
			Code       string   `json:"code"`
			Extensions []string `json:"extensions"`
		}
		if err := json.Unmarshal(raw, &rep); err != nil {
			return nil, err
		}
		if !rep.OK {
			return nil, fmt.Errorf("pbx-control: %s", rep.Code)
		}
		return rep.Extensions, nil
	}
	eng.OnChange = srv.PresenceChanged
	eng.OnExtension = srv.ExtensionChanged
	if err := bus.Watch(func(tid, typ string, env events.Envelope) {
		eng.HandleEvent(ctx, tid, typ, env.Data)
	}); err != nil {
		return err
	}

	go func() {
		tk := time.NewTicker(5 * time.Second)
		defer tk.Stop()
		clean := time.NewTicker(time.Hour)
		defer clean.Stop()
		// Registrations are pushed as they change; a full list now and then repairs missed events.
		resync := time.NewTicker(3 * time.Minute)
		defer resync.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				eng.Tick()
			case <-resync.C:
				go eng.Resync(ctx)
			case <-clean.C:
				if n, err := st.DeleteUnsentFiles(ctx, 24*time.Hour); err != nil {
					log.Warn("remove unsent files", "err", err)
				} else if n > 0 {
					log.Info("removed unsent files", "count", n)
				}
			}
		}
	}()

	hs := &http.Server{
		Addr: env("COLLAB_ADDR", "127.0.0.1:8107"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 60 * time.Second,
		// No WriteTimeout: live streams stay open; ordinary handlers finish quickly.
		IdleTimeout: 2 * time.Minute,
	}
	errc := make(chan error, 1)
	go func() {
		log.Info("collab listening", "addr", hs.Addr)
		errc <- hs.ListenAndServe()
	}()
	select {
	case <-ctx.Done():
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return hs.Shutdown(sctx)
}
