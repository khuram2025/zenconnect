// Command channels is ZenConnect's digital channels service: web chat (with an
// embeddable widget), WhatsApp and email conversations routed to agents through
// the ACD. See services/channels/README.md and docs/adr/0009-digital-channels.md.
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/email"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/meta"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/sms"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/telegram"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/webchat"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/whatsapp"
	"github.com/khuram2025/zenconnect/services/channels/internal/agents"
	"github.com/khuram2025/zenconnect/services/channels/internal/auth"
	"github.com/khuram2025/zenconnect/services/channels/internal/bot"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/secrets"
	"github.com/khuram2025/zenconnect/services/channels/internal/server"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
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
		log.Error("channels stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	box, err := secrets.Parse(os.Getenv("CHANNELS_SECRET_KEYS"))
	if err != nil {
		return err
	}
	if !box.Enabled() {
		log.Warn("CHANNELS_SECRET_KEYS is empty: WhatsApp and email accounts cannot store credentials")
	}
	dsn := env("CHANNELS_DATABASE_URL", os.Getenv("DATABASE_URL"))
	if dsn == "" {
		return errors.New("CHANNELS_DATABASE_URL is required")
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

	var bus events.Bus = &events.LogBus{Log: log}
	if url := os.Getenv("NATS_URL"); url != "" {
		nb, err := events.Connect(ctx, url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		bus = nb
	} else {
		log.Warn("no NATS_URL: events are only logged and the ACD cannot be reached; conversations wait in the backlog")
	}
	defer bus.Close()

	var visitorKey []byte
	if v := os.Getenv("CHANNELS_VISITOR_KEY"); v != "" {
		if visitorKey, err = base64.StdEncoding.DecodeString(v); err != nil || len(visitorKey) < 32 {
			return errors.New("CHANNELS_VISITOR_KEY must be at least 32 bytes, base64")
		}
	} else {
		log.Warn("no CHANNELS_VISITOR_KEY: web chat visitors lose their session when the service restarts")
	}

	wa := &whatsapp.Adapter{Client: &whatsapp.Client{}}
	publicURL := env("CHANNELS_PUBLIC_URL", "http://127.0.0.1:8100")
	fb := &meta.Adapter{}
	tg := &telegram.Adapter{PublicURL: publicURL}
	tx := &sms.Adapter{PublicURL: publicURL}
	smtp := &email.Sender{}
	svc := &core.Service{
		Store: st, Bus: bus, Box: box, Log: log,
		Adapters: map[string]core.Adapter{
			model.ChannelChat: webchat.Adapter{}, model.ChannelWhatsApp: wa, model.ChannelEmail: smtp,
			model.ChannelMessenger: fb, model.ChannelInstagram: fb, model.ChannelTelegram: tg, model.ChannelSMS: tx,
		},
	}
	registry := &agents.Registry{Log: log}
	svc.Agents = registry
	if u := os.Getenv("AI_GATEWAY_URL"); u != "" {
		// Own short-lived tokens (ADR 0025): service-keys.sh writes the key; the gateway trusts
		// secrets/ai-gateway-callers/channels.json for subject service:channels only.
		seed, kid := os.Getenv("AI_GATEWAY_SIGNING_KEY"), env("AI_GATEWAY_SIGNING_KID", "channels")
		sign, err := auth.ServiceSigner(seed, kid, "channels", "ai-gateway")
		if err != nil {
			return fmt.Errorf("AI_GATEWAY_URL is set but AI_GATEWAY_SIGNING_KEY is not usable: %w", err)
		}
		b := &bot.Client{BaseURL: u, Token: sign}
		// The AI agent's actions (ADR 0023, 0030): integrations trusts the same key for service:channels only
		// (AUTH_JWKS_DIR_ONLY includes channels), conv-intel's knowledge search when it is configured to.
		if iu := os.Getenv("CHANNELS_INTEGRATIONS_URL"); iu != "" {
			if b.IntegrationsToken, err = auth.ServiceSigner(seed, kid, "channels", "integrations"); err != nil {
				return err
			}
			b.IntegrationsURL = iu
		}
		if ku := os.Getenv("CHANNELS_KNOWLEDGE_URL"); ku != "" {
			if b.KnowledgeToken, err = auth.ServiceSigner(seed, kid, "channels", "conv-intel"); err != nil {
				return err
			}
			b.KnowledgeURL = ku
		}
		svc.Bot = b
	} else {
		log.Info("no AI_GATEWAY_URL: bots are off; conversations go straight to agents")
	}
	if nb, ok := bus.(*events.NATSBus); ok {
		// The companies' AI agents (ADR 0026): the same key-value bucket the voice agent follows.
		if err := registry.Follow(ctx, nb.JetStream()); err != nil {
			log.Warn("AI agent registry unavailable: accounts that name an AI agent hand customers to people", "err", err)
		}
	}
	svc.Background(ctx)

	hub := &webchat.Hub{}
	if err := bus.Watch(ctx, hub.Feed); err != nil {
		return err
	}
	inboxHub := &server.InboxHub{}
	if err := bus.Watch(ctx, inboxHub.Feed); err != nil {
		return err
	}
	trust, _ := strconv.ParseBool(os.Getenv("CHANNELS_TRUST_PROXY"))
	poller := &email.Poller{Svc: svc, Log: log}
	srv := &server.Server{
		Svc: svc, Log: log, PublicURL: publicURL, Inbox: inboxHub,
		Verifier: &auth.Verifier{Keys: keys, Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "channels")},
		Webchat:  &webchat.Handler{Svc: svc, Tokens: webchat.NewTokens(visitorKey), Hub: hub, Log: log, TrustProxy: trust},
		WhatsApp: &whatsapp.Handler{Svc: svc, Log: log},
		Hooks:    hooks(svc, log, tx),
		Checkers: map[string]server.Checker{
			model.ChannelWhatsApp: wa.Check, model.ChannelEmail: poller.Check,
			model.ChannelMessenger: fb.Check, model.ChannelInstagram: fb.Check, model.ChannelTelegram: tg.Check, model.ChannelSMS: tx.Check,
		},
		Media: func(ctx context.Context, a model.Account, sec map[string]string, ref string) ([]byte, string, error) {
			return wa.FetchMedia(ctx, a, sec, ref)
		},
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return errors.New("database unreachable")
			}
			return bus.Ready()
		},
	}

	go func() {
		if err := bus.Serve(ctx, svc.HandleCommand); err != nil && ctx.Err() == nil {
			log.Error("conversation command server stopped", "err", err)
		}
	}()
	go svc.RunOutbox(ctx, 5*time.Second)
	go svc.RunReminders(ctx, 5*time.Second)
	go svc.RunTimers(ctx, 2*time.Second)
	go poller.Run(ctx, time.Minute)

	hs := &http.Server{
		Addr: env("CHANNELS_ADDR", "127.0.0.1:8100"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 60 * time.Second,
		IdleTimeout: 2 * time.Minute,
	}
	errc := make(chan error, 1)
	go func() { errc <- hs.ListenAndServe() }()
	log.Info("channels listening", "addr", hs.Addr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err = hs.Shutdown(sctx)
	svc.Wait()
	return err
}

// hooks are the webhook routes of the channels added in 029.
func hooks(svc *core.Service, log *slog.Logger, tx *sms.Adapter) map[string]http.HandlerFunc {
	fb := &meta.Handler{Svc: svc, Log: log, Channel: model.ChannelMessenger}
	ig := &meta.Handler{Svc: svc, Log: log, Channel: model.ChannelInstagram}
	tg := &telegram.Handler{Svc: svc, Log: log}
	sm := &sms.Handler{Svc: svc, Log: log, Adapter: tx}
	return map[string]http.HandlerFunc{
		"GET /webhooks/messenger/{key}":   fb.Verify,
		"POST /webhooks/messenger/{key}":  fb.Receive,
		"GET /webhooks/instagram/{key}":   ig.Verify,
		"POST /webhooks/instagram/{key}":  ig.Receive,
		"POST /webhooks/telegram/{key}":   tg.Receive,
		"POST /webhooks/sms/{key}":        sm.Inbound,
		"POST /webhooks/sms/{key}/status": sm.Status,
	}
}
