// Command recordings runs the call recording service (ADR 0021): recording
// policy, start / pause / stop on live calls, the recording index, legal
// hold and retention.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/auth"
	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
	"github.com/khuram2025/zenconnect/services/recordings/internal/events"
	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/server"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})).With("service", "recordings")
	if len(os.Args) > 1 {
		if err := export(os.Args[1:]); err != nil {
			fmt.Fprintln(os.Stderr, "recordings:", err)
			os.Exit(1)
		}
		return
	}
	if err := run(log); err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		return errors.New("DATABASE_URL is required (PostgreSQL with migration 021_recordings applied)")
	}
	st, err := store.Open(ctx, dbURL)
	if err != nil {
		return err
	}
	defer st.Pool.Close()

	ver := &auth.Verifier{Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "recordings")}
	switch {
	case os.Getenv("AUTH_JWKS_FILE") != "":
		keys, err := auth.LoadJWKSFile(os.Getenv("AUTH_JWKS_FILE"))
		if err != nil {
			return fmt.Errorf("AUTH_JWKS_FILE: %w", err)
		}
		ver.Keys = keys
	case os.Getenv("AUTH_JWKS_URL") != "":
		ver.Keys = &auth.RemoteJWKS{URL: os.Getenv("AUTH_JWKS_URL")}
	default:
		return errors.New("AUTH_JWKS_URL or AUTH_JWKS_FILE is required")
	}

	eng := &engine.Engine{Store: st, Log: log, RecordingsDir: os.Getenv("RECORDINGS_DIR")}
	if eng.Keys, err = recfile.ParseKeys(os.Getenv("RECORDING_KEYS")); err != nil {
		return err
	}
	switch eng.EncryptMode = env("RECORDING_ENCRYPTION", engine.EncryptOff); eng.EncryptMode {
	case engine.EncryptOff, engine.EncryptReverse:
	case engine.EncryptOn:
		if eng.Keys.Current() == "" {
			// Calls are still recorded, as plain files; the console shows administrators that encryption is not running.
			log.Error("RECORDING_ENCRYPTION=on needs RECORDING_KEYS: recordings are stored unencrypted")
		}
	default:
		return errors.New("RECORDING_ENCRYPTION must be off, on or decrypt")
	}
	quota, qerr := strconv.ParseInt(env("RECORDING_QUOTA_BYTES", "0"), 10, 64)
	reserve, rerr := strconv.ParseInt(env("RECORDING_RESERVE_BYTES", "0"), 10, 64)
	if qerr != nil || rerr != nil || quota < 0 || reserve < 0 {
		return errors.New("recording quota and reserve must be nonnegative byte counts")
	}
	if quota > 0 || reserve > 0 {
		if eng.RecordingsDir == "" {
			return errors.New("recording capacity checks require RECORDINGS_DIR")
		}
		eng.Capacity = &engine.Capacity{QuotaBytes: quota, ReserveBytes: reserve}
	}
	var bus *events.Bus
	if u := os.Getenv("NATS_URL"); u != "" {
		bus, err = events.Connect(ctx, u, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		defer bus.Close()
		bus.Start(ctx)
		eng.Pub, eng.Cmd = bus, bus
		bus.ConsumeCalls(ctx, func(ev events.CallEvent) bool {
			hctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			return eng.HandleCall(hctx, ev)
		})
	} else {
		eng.Pub = events.LogPublisher{Log: log}
		log.Warn("NATS_URL not set: no call events in, nothing is recorded automatically")
	}
	if eng.RecordingsDir == "" {
		log.Warn("RECORDINGS_DIR not set: no checksums, and retention cannot delete files")
	}
	every, err := time.ParseDuration(env("RETENTION_INTERVAL", "1h"))
	if err != nil || every < time.Minute {
		return errors.New("RETENTION_INTERVAL must be a duration of at least 1m")
	}
	go eng.Run(ctx, every)
	go eng.RunEncryption(ctx)

	srv := &server.Server{Store: st, Engine: eng, Verifier: ver, Log: log, Ready: func(ctx context.Context) error {
		if err := st.Ping(ctx); err != nil {
			return fmt.Errorf("database: %w", err)
		}
		if bus != nil && !bus.Ready() {
			return errors.New("nats not connected")
		}
		return nil
	}}
	addr := env("RECORDINGS_ADDR", "127.0.0.1:8108")
	hs := &http.Server{Addr: addr, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("listening", "addr", addr, "nats", bus != nil, "recordings_dir", eng.RecordingsDir != "")
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// export writes one recording as plain audio to standard output, for a restore without the service or its database:
// recordings-svc export <path on the recordings volume>.
func export(args []string) error {
	if len(args) != 2 || args[0] != "export" || !engine.SafeRel(args[1]) {
		return errors.New("usage: recordings-svc export <company domain>/<day>/<file>  (needs RECORDINGS_DIR and RECORDING_KEYS)")
	}
	keys, err := recfile.ParseKeys(os.Getenv("RECORDING_KEYS"))
	if err != nil {
		return err
	}
	f, err := keys.Open(filepath.Join(os.Getenv("RECORDINGS_DIR"), args[1]), args[1])
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(os.Stdout, f)
	return err
}
