// Command reporting is ZenConnect's historical reporting and analytics
// service: report facts built from JetStream events, standard reports, a
// report builder, dashboards, exports, schedules and plain-language questions
// answered through the AI gateway. See services/reporting/README.md.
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
	"syscall"
	"time"
	_ "time/tzdata" // tenant time zones on images without zoneinfo (distroless)

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/reporting/internal/auth"
	"github.com/khuram2025/zenconnect/services/reporting/internal/bus"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/schedule"
	"github.com/khuram2025/zenconnect/services/reporting/internal/server"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(k)); err == nil && n > 0 {
		return n
	}
	return def
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("reporting stopped", "err", err)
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
	st, err := store.Open(ctx, dbURL, int32(envInt("REPORTING_DB_MAX_CONNS", 10)), log)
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

	eng := report.NewEngine(st, envInt("REPORTING_QUERY_SLOTS", 2), time.Duration(envInt("REPORTING_QUERY_TIMEOUT_SECONDS", 15))*time.Second)

	var nc *nats.Conn
	var ing *ingest.Ingester
	var pub schedule.Publisher = bus.LogPublisher{Log: log}
	if url := os.Getenv("NATS_URL"); url != "" {
		nc, err = bus.Connect(url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		defer nc.Drain()
		js, err := jetstream.New(nc)
		if err != nil {
			return err
		}
		ing = &ingest.Ingester{JS: js, DB: st, Log: log, Feeds: ingest.Feeds}
		ing.Start(ctx)
		pub = &bus.Publisher{NC: nc}
	} else {
		log.Warn("NATS_URL not set: no events are ingested, reports show only data already in the database")
	}

	if os.Getenv("REPORTING_CONVERSATIONS") != "off" {
		cb := &ingest.ConversationBuilder{DB: st, Log: log, Batch: envInt("REPORTING_CONVERSATION_BATCH", 2000)}
		go cb.Loop(ctx, time.Minute)
	}

	if os.Getenv("REPORTING_OUTCOME_STORE") != "off" {
		// Migration 109: stored call outcomes keep long report periods fast.
		outcomes := &ingest.OutcomeStore{DB: st, Log: log, Batch: envInt("REPORTING_OUTCOME_BATCH", 20000)}
		go outcomes.Loop(ctx, time.Minute)
	}

	var mailer schedule.Mailer
	if h := os.Getenv("SMTP_HOST"); h != "" {
		mailer = &schedule.SMTPMailer{Host: h, Port: env("SMTP_PORT", "587"), User: os.Getenv("SMTP_USER"),
			Password: os.Getenv("SMTP_PASSWORD"), From: env("SMTP_FROM", "reports@zenconnect.local"),
			Insecure: os.Getenv("SMTP_INSECURE") == "true", Timeout: 30 * time.Second}
	} else {
		log.Warn("SMTP_HOST not set: scheduled reports are kept for download but not e-mailed")
	}
	runner := &schedule.Runner{Engine: eng, Store: st, Mailer: mailer, Pub: pub, Log: log, LinkBase: os.Getenv("REPORT_LINK_BASE")}
	if os.Getenv("REPORTING_SCHEDULER") != "off" {
		go runner.Loop(ctx, time.Minute)
	}

	var asker *nlq.Asker
	if u := os.Getenv("AI_GATEWAY_URL"); u != "" {
		gw := &nlq.HTTPGateway{BaseURL: u, Client: &http.Client{Timeout: 90 * time.Second}}
		if k := os.Getenv("AI_GATEWAY_SIGNING_KEY"); k != "" {
			sign, err := auth.ServiceSigner(k, env("AI_GATEWAY_SIGNING_KID", "reporting"), "reporting", "ai-gateway")
			if err != nil {
				return fmt.Errorf("AI_GATEWAY_SIGNING_KEY: %w", err)
			}
			gw.Sign = sign
		}
		asker = &nlq.Asker{Engine: eng, Store: st, Log: log, Route: env("AI_GATEWAY_ROUTE", "analytics"),
			Narrate: os.Getenv("ANALYTICS_NARRATE") == "true", GW: gw}
	} else if os.Getenv("REPORTING_NLQ_RULES") != "off" {
		log.Warn("AI_GATEWAY_URL not set: plain-language analytics answers only the questions its built-in rules cover")
		asker = &nlq.Asker{Engine: eng, Store: st, Log: log}
	} else {
		log.Warn("AI_GATEWAY_URL not set: plain-language analytics is off")
	}
	if asker != nil {
		// Built-in rules first (P2-16): common questions need no model call; REPORTING_NLQ_RULES=off sends all to the model.
		asker.Rules = os.Getenv("REPORTING_NLQ_RULES") != "off"
	}

	srv := &server.Server{
		Store: st, Engine: eng, Runner: runner, Asker: asker, Log: log,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "reporting")},
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return errors.New("database unreachable")
			}
			if nc != nil && !nc.IsConnected() {
				return errors.New("nats disconnected")
			}
			return nil
		},
	}
	if ing != nil {
		srv.Ingest = ing
	}
	hs := &http.Server{
		Addr: env("REPORTING_ADDR", ":8104"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 120 * time.Second,
		WriteTimeout: 3 * time.Minute, // exports and AI questions can take a while
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("reporting listening", "addr", hs.Addr, "analytics", asker != nil, "nats", nc != nil, "smtp", mailer != nil)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
