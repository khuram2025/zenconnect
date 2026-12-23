// Command conv-intel is ZenConnect's conversation intelligence service:
// live transcripts and the agent copilot for human-handled calls, after-call
// summaries, automatic QA scoring, and the shared speech-to-text endpoint.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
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

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/auth"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/media"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/recfile"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/server"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envInt(k string, d int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v >= 0 {
		return v
	}
	return d
}

func main() {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})).With("service", "conv-intel")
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
		return errors.New("DATABASE_URL is required (PostgreSQL with migration 011_insight applied)")
	}
	st, err := store.Open(ctx, dbURL)
	if err != nil {
		return err
	}
	defer st.Pool.Close()

	// Auth (ADR 0003 section 5).
	ver := &auth.Verifier{Issuer: env("AUTH_ISSUER", "zenconnect"), Audience: env("AUTH_AUDIENCE", "conv-intel")}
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

	// Events.
	var pub events.Publisher = events.LogPublisher{Log: log}
	var bus *events.Bus
	if u := os.Getenv("NATS_URL"); u != "" {
		bus, err = events.Connect(ctx, u, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"), log)
		if err != nil {
			return err
		}
		defer bus.Close()
		bus.Start(ctx)
		pub = bus
	} else {
		log.Warn("NATS_URL not set: no call events in, insight events go to the log only")
	}

	// Speech providers, in order.
	eng := engine.New(st, pub, log)
	// Topic surge check (P2-14): seconds between checks, 0 = off.
	if v, err := strconv.Atoi(env("INSIGHT_TOPIC_CHECK_SECONDS", "300")); err == nil {
		eng.TopicCheckEvery = time.Duration(v) * time.Second
	}
	router := &speech.Router{OnPremOnly: eng.OnPremOnly}
	for _, name := range strings.Split(env("SPEECH_PROVIDERS", "mock"), ",") {
		switch strings.TrimSpace(name) {
		case "deepgram":
			if k := os.Getenv("DEEPGRAM_API_KEY"); k != "" {
				router.Providers = append(router.Providers, &speech.Deepgram{APIKey: k, Model: os.Getenv("DEEPGRAM_MODEL"),
					OnError: func(err error) { log.Warn("deepgram", "err", err) }})
			} else {
				log.Warn("deepgram listed in SPEECH_PROVIDERS but DEEPGRAM_API_KEY is not set: skipped")
			}
		case "whisper":
			if u := os.Getenv("WHISPER_URL"); u != "" {
				loc := speech.Local
				if os.Getenv("WHISPER_LOCALITY") == "cloud" {
					loc = speech.Cloud
				}
				router.Providers = append(router.Providers, &speech.Whisper{BaseURL: u, Model: os.Getenv("WHISPER_MODEL"),
					APIKey: os.Getenv("WHISPER_API_KEY"), Loc: loc, PartialText: os.Getenv("WHISPER_PARTIAL_TEXT") == "1",
					OnError: func(err error) { log.Warn("whisper", "err", err) }})
			} else {
				log.Warn("whisper listed in SPEECH_PROVIDERS but WHISPER_URL is not set: skipped")
			}
		case "mock":
			mock := speech.NewMock(nil)
			mock.ScriptFile = os.Getenv("SPEECH_MOCK_SCRIPT")
			router.Providers = append(router.Providers, mock)
		case "":
		default:
			return fmt.Errorf("SPEECH_PROVIDERS: unknown provider %q", name)
		}
	}
	if len(router.Providers) == 0 {
		return errors.New("SPEECH_PROVIDERS left no usable provider")
	}
	eng.Speech = router

	// AI gateway.
	if u := os.Getenv("AI_GATEWAY_URL"); u != "" {
		gw := &gateway.Client{BaseURL: u}
		switch {
		case os.Getenv("AI_GATEWAY_SIGNING_KEY") != "":
			ts, err := gateway.SigningKeyHex(os.Getenv("AI_GATEWAY_SIGNING_KEY"), env("AI_GATEWAY_SIGNING_KID", "conv-intel"))
			if err != nil {
				return fmt.Errorf("AI_GATEWAY_SIGNING_KEY: %w", err)
			}
			gw.Token = ts
		case os.Getenv("AI_GATEWAY_SIGNING_KEY_FILE") != "":
			ts, err := gateway.SigningKey(os.Getenv("AI_GATEWAY_SIGNING_KEY_FILE"), env("AI_GATEWAY_SIGNING_KID", "conv-intel"))
			if err != nil {
				return fmt.Errorf("AI_GATEWAY_SIGNING_KEY_FILE: %w", err)
			}
			gw.Token = ts
		default:
			log.Warn("AI_GATEWAY_URL is set but no AI_GATEWAY_SIGNING_KEY: model calls will be refused (service-keys.sh writes the key)")
		}
		eng.Gateway = gw
		// Speech keys picked in the console (AI settings) come first; tenants without
		// picks use SPEECH_PROVIDERS. Needs conv-intel's own gateway token.
		if gw.Token != nil && env("SPEECH_FROM_AI_SETTINGS", "1") != "0" {
			router.Providers = append([]speech.Recognizer{&speech.Settings{
				Fetch: gw.SpeechTargets, OnPremOnly: eng.OnPremOnly,
				OnError: func(err error) { log.Warn("speech settings", "err", err) },
			}}, router.Providers...)
			eng.RecordingSpeech = router.Providers[0]
		}
	} else {
		log.Warn("AI_GATEWAY_URL not set: summaries are extractive, AI scorecard questions need human review, no model suggestions")
	}

	// Copilot actions (P2-11): the action catalogue and runs in services/integrations, signed with the
	// same key as the gateway calls (integrations trusts it for service:conv-intel only, AUTH_JWKS_DIR).
	var acts *actions.Client
	if u := os.Getenv("INTEGRATIONS_URL"); u != "" {
		if seed := os.Getenv("AI_GATEWAY_SIGNING_KEY"); seed != "" && eng.Gateway != nil {
			ts, err := gateway.SigningKeyHexFor(seed, env("AI_GATEWAY_SIGNING_KID", "conv-intel"), "integrations")
			if err != nil {
				return fmt.Errorf("AI_GATEWAY_SIGNING_KEY: %w", err)
			}
			acts = &actions.Client{BaseURL: u, Token: ts}
			eng.Actions = acts
		} else {
			log.Warn("INTEGRATIONS_URL is set but no AI gateway or AI_GATEWAY_SIGNING_KEY: copilot actions are off")
		}
	}

	// Media streams from the phone system.
	key := os.Getenv("MEDIA_TOKEN_KEY")
	if key == "" {
		b := make([]byte, 32)
		_, _ = rand.Read(b)
		key = hex.EncodeToString(b)
		log.Info("MEDIA_TOKEN_KEY not set: using a random key (tokens do not survive a restart)")
	}
	eng.TokenKey = []byte(key)
	if eng.RecordingKeys, err = recfile.ParseKeys(os.Getenv("RECORDING_KEYS")); err != nil {
		return err
	}
	eng.MediaURL = os.Getenv("MEDIA_STREAM_URL")
	eng.RecordingsDir = os.Getenv("RECORDINGS_DIR")
	eng.VoicemailDir = os.Getenv("VOICEMAIL_DIR")
	eng.VoicemailSpeech = realSpeech(router)
	eng.RecordingTenant = os.Getenv("RECORDING_AI_TENANT")
	if eng.RecordingTenant != "" {
		from, parseErr := time.Parse(time.RFC3339, os.Getenv("RECORDING_AI_FROM"))
		if parseErr != nil || eng.RecordingSpeech == nil || eng.RecordingsDir == "" {
			panic("recording AI requires a start time, recording mount and signed gateway access")
		}
		eng.RecordingFrom = from
	}
	if bus != nil && eng.MediaURL != "" {
		eng.Media = natsMedia{bus: bus}
	}
	if bus != nil {
		bus.ConsumeCalls(ctx, func(ev events.CallEvent) bool {
			hctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			return eng.OnCallEvent(hctx, ev)
		})
		bus.ConsumeConversations(ctx, func(ev events.ConversationEvent) bool {
			hctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			return eng.OnConversationEvent(hctx, ev)
		})
		bus.ConsumeVoice(ctx, func(ev events.VoiceEvent) bool {
			hctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			return eng.OnVoiceEvent(hctx, ev)
		})
	}
	if bus != nil && eng.VoicemailDir != "" {
		err := bus.Serve(ctx, "voicemail_transcribe", 2, func(hctx context.Context, tid string, data json.RawMessage) any {
			hctx, cancel := context.WithTimeout(hctx, 5*time.Minute)
			defer cancel()
			return eng.TranscribeVoicemail(hctx, tid, data)
		})
		if err != nil {
			return err
		}
	}
	go eng.Run(ctx)

	// Knowledge base (ADR 0028): the deterministic mock embedder until a multilingual model is chosen
	// (an open owner decision; it will be reached through the AI gateway behind kbtext.Embedder).
	var embedder kbtext.Embedder = kbtext.HashEmbedder{}
	if m := env("KB_EMBEDDINGS", "mock"); m != "mock" {
		return fmt.Errorf("KB_EMBEDDINGS=%q: only the mock embedder is available in this build", m)
	}
	st.Embedder = embedder
	if v, err := strconv.ParseFloat(os.Getenv("KB_MIN_SIMILARITY"), 64); err == nil && v > 0 && v < 1 {
		store.MinSimilarity = v
	}
	indexer := &knowledge.Indexer{Store: st, Embedder: embedder, Log: log}
	if os.Getenv("KB_INDEXER") != "off" {
		go indexer.Run(ctx)
	}
	var allowHosts []string
	for _, h := range strings.Split(os.Getenv("KB_WEB_ALLOW_HOSTS"), ",") {
		if h = strings.TrimSpace(h); h != "" {
			allowHosts = append(allowHosts, h)
		}
	}

	maxStreams, _ := strconv.Atoi(env("MAX_MEDIA_STREAMS", "200"))
	srv := &server.Server{
		Store: st, Engine: eng, Actions: acts, Pub: pub, Verifier: ver, Log: log,
		Media: &media.Handler{Engine: eng, Speech: router, Log: log, MaxStreams: maxStreams},
		STT:   &media.STT{Speech: router, Log: log},
		KB:    indexer, FetchPolicy: knowledge.FetchPolicy{AllowHosts: allowHosts},
		// An agent's copilot action that needs a supervisor waits this long for one (0 turns routing off).
		ApprovalWait: time.Duration(envInt("COPILOT_APPROVAL_WAIT_S", 120)) * time.Second,
		Ready: func(ctx context.Context) error {
			if err := st.Ping(ctx); err != nil {
				return fmt.Errorf("database: %w", err)
			}
			if bus != nil && !bus.Ready() {
				return errors.New("nats not connected")
			}
			return nil
		},
	}
	if srv.ApprovalWait > 0 {
		go srv.ExpireLoop(ctx, 10*time.Second)
	}
	addr := env("CONV_INTEL_ADDR", "127.0.0.1:8102")
	hs := &http.Server{Addr: addr, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("listening", "addr", addr, "speech", router.Name(), "gateway", eng.Gateway != nil, "nats", bus != nil)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// realSpeech is the chain without the offline mock, whose placeholder text must never reach a mailbox.
func realSpeech(r *speech.Router) speech.Recognizer {
	out := &speech.Router{OnPremOnly: r.OnPremOnly}
	for _, p := range r.Providers {
		if _, mock := p.(*speech.Mock); !mock {
			out.Providers = append(out.Providers, p)
		}
	}
	if len(out.Providers) == 0 {
		return nil
	}
	return out
}

// natsMedia sends call.cmd.media_stream_start / stop to pbx-control.
type natsMedia struct{ bus *events.Bus }

type cmdReply struct {
	OK       bool   `json:"ok"`
	StreamID string `json:"stream_id"`
	Code     string `json:"code"`
	Message  string `json:"message"`
}

func (m natsMedia) StartMedia(ctx context.Context, tid, callID, url, token string) (string, error) {
	var r cmdReply
	err := m.bus.Request(ctx, tid, "media_stream_start", callID, map[string]any{
		"call_id": callID, "mode": "listen", "legs": "both", "sample_rate": 16000, "url": url, "token": token,
	}, &r)
	if err != nil {
		return "", err
	}
	if !r.OK {
		return "", fmt.Errorf("%s: %s", r.Code, r.Message)
	}
	return r.StreamID, nil
}

func (m natsMedia) StopMedia(ctx context.Context, tid, callID, streamID string) error {
	var r cmdReply
	err := m.bus.Request(ctx, tid, "media_stream_stop", callID, map[string]any{"call_id": callID, "stream_id": streamID}, &r)
	if err == nil && !r.OK {
		err = fmt.Errorf("%s: %s", r.Code, r.Message)
	}
	return err
}
