// Command device-provisioning runs the desk phone provisioning service:
// the admin API (PROV_ADMIN_ADDR, 8094) and the phone-facing listeners
// (HTTPS PROV_PHONE_HTTPS_ADDR 8096, bootstrap HTTP PROV_PHONE_HTTP_ADDR 8097).
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/auth"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/events"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/pki"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/server"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil {
		return v
	}
	return def
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log); err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	sealer, err := secrets.NewSealer(env("PROVISION_SECRET_KEY_ID", "k1"), os.Getenv("PROVISION_SECRET_KEY"), os.Getenv("PROVISION_SECRET_KEYS_OLD"))
	if err != nil {
		return err
	}
	dbURL := os.Getenv("PROVISION_DATABASE_URL")
	if dbURL == "" {
		return errors.New("PROVISION_DATABASE_URL is required (role zen_provision)")
	}
	st, err := store.Open(ctx, dbURL)
	if err != nil {
		return fmt.Errorf("database: %w", err)
	}
	ca, err := loadOrCreateCA(ctx, st, sealer)
	if err != nil {
		return fmt.Errorf("provisioning CA: %w", err)
	}
	vendors, err := pki.LoadVendorPool(os.Getenv("PROV_VENDOR_CA_DIR"))
	if err != nil {
		return fmt.Errorf("PROV_VENDOR_CA_DIR: %w", err)
	}

	var keys auth.KeySource
	switch {
	case os.Getenv("PROV_JWKS_FILE") != "":
		k, err := auth.LoadJWKSFile(os.Getenv("PROV_JWKS_FILE"))
		if err != nil {
			return fmt.Errorf("PROV_JWKS_FILE: %w", err)
		}
		keys = k
	case os.Getenv("PROV_JWKS_URL") != "":
		keys = &auth.RemoteJWKS{URL: os.Getenv("PROV_JWKS_URL")}
	default:
		return errors.New("set PROV_JWKS_URL (web-admin /api/v1/auth/jwks.json) or PROV_JWKS_FILE")
	}

	publicHost := os.Getenv("PROV_PUBLIC_HOST")
	if publicHost == "" {
		return errors.New("PROV_PUBLIC_HOST is required (address phones use to reach this service)")
	}
	sipCA := ""
	if f := os.Getenv("PROV_SIP_CA_CERT_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return fmt.Errorf("PROV_SIP_CA_CERT_FILE: %w", err)
		}
		if _, err := pki.ParseCertPEM(string(b)); err != nil {
			return fmt.Errorf("PROV_SIP_CA_CERT_FILE: %w", err)
		}
		sipCA = string(b)
	} else {
		log.Warn("PROV_SIP_CA_CERT_FILE not set: phones will not trust the SIP edge's TLS certificate")
	}

	var pub events.Publisher = &events.Memory{Log: log}
	resync := &events.Resyncer{MaxDefer: 2 * time.Hour}
	var ready func(context.Context) error
	if url := os.Getenv("NATS_URL"); url != "" {
		nc, err := events.Connect(url, os.Getenv("NATS_APP_USER"), os.Getenv("NATS_APP_PASSWORD"))
		if err != nil {
			return fmt.Errorf("nats: %w", err)
		}
		defer nc.Drain()
		np, err := events.NewNATS(ctx, nc, log)
		if err != nil {
			return err
		}
		pub = np
		if _, err := resync.SubscribeCalls(nc, log); err != nil {
			return fmt.Errorf("subscribe call events: %w", err)
		}
		ready = func(context.Context) error {
			if !nc.IsConnected() {
				return errors.New("nats")
			}
			return nil
		}
	} else {
		log.Warn("NATS_URL not set: events are only logged and resync commands go nowhere")
	}
	resync.Pub = pub

	srv := &server.Server{
		Cfg: server.Config{
			PublicHost: publicHost, HTTPSPort: envInt("PROV_PUBLIC_HTTPS_PORT", 8096), HTTPPort: envInt("PROV_PUBLIC_HTTP_PORT", 8097),
			SIPHost: env("PROV_SIP_HOST", publicHost), SIPPort: envInt("PROV_SIP_PORT", 5060), SIPPortTLS: envInt("PROV_SIP_TLS_PORT", 5061),
			SIPCACertPEM: sipCA, FirmwareDir: os.Getenv("PROV_FIRMWARE_DIR"),
			ActivationTTL: time.Duration(envInt("PROV_ACTIVATION_TTL_HOURS", 72)) * time.Hour,
			BindGrace:     10 * time.Minute,
		},
		Store: st, Sealer: sealer, CA: ca, Vendors: vendors, Pub: pub, Resync: resync, Log: log, Ready: ready,
		Verifier: &auth.Verifier{Keys: keys, Issuer: "zenconnect", Audience: "device-provisioning"},
	}

	// Phone-facing TLS: an operator certificate (public CA, best for
	// zero-touch) or one issued by the appliance CA.
	var cert tls.Certificate
	if cf, kf := os.Getenv("PROV_TLS_CERT_FILE"), os.Getenv("PROV_TLS_KEY_FILE"); cf != "" && kf != "" {
		if cert, err = tls.LoadX509KeyPair(cf, kf); err != nil {
			return fmt.Errorf("PROV_TLS_CERT_FILE: %w", err)
		}
	} else if cert, err = ca.ServerCert(publicHost); err != nil {
		return err
	}
	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
		ClientAuth:   tls.RequestClientCert, // verified per request: our CA or a vendor factory CA
	}

	servers := []*http.Server{
		{Addr: env("PROV_ADMIN_ADDR", ":8094"), Handler: srv.AdminHandler(), ReadHeaderTimeout: 10 * time.Second},
		{Addr: env("PROV_PHONE_HTTPS_ADDR", ":8096"), Handler: srv.PhoneHandler(true), TLSConfig: tlsCfg,
			ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 10 * time.Minute},
	}
	if a := env("PROV_PHONE_HTTP_ADDR", ":8097"); a != "off" {
		servers = append(servers, &http.Server{Addr: a, Handler: srv.PhoneHandler(false),
			ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 10 * time.Minute})
	}
	errc := make(chan error, len(servers))
	for _, s := range servers {
		go func(s *http.Server) {
			var err error
			if s.TLSConfig != nil {
				err = s.ListenAndServeTLS("", "")
			} else {
				err = s.ListenAndServe()
			}
			if !errors.Is(err, http.ErrServerClosed) {
				errc <- fmt.Errorf("%s: %w", s.Addr, err)
			}
		}(s)
		log.Info("listening", "addr", s.Addr, "tls", s.TLSConfig != nil)
	}
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				resync.Sweep(ctx)
			}
		}
	}()
	log.Info("device-provisioning started", "ca_fingerprint", pki.Fingerprint(ca.Cert), "vendor_cas", vendors.Len())
	select {
	case <-ctx.Done():
	case err := <-errc:
		return err
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, s := range servers {
		_ = s.Shutdown(sctx)
	}
	return nil
}

func loadOrCreateCA(ctx context.Context, st *store.Store, sealer *secrets.Sealer) (*pki.CA, error) {
	row, err := st.LoadCA(ctx)
	if errors.Is(err, store.ErrNotFound) {
		ca, keyPEM, err := pki.NewCA("ZenConnect Appliance Provisioning CA")
		if err != nil {
			return nil, err
		}
		sealed, err := sealer.Seal(keyPEM, secrets.CAKeyAAD())
		if err != nil {
			return nil, err
		}
		if err := st.InsertCA(ctx, store.CARow{CertPEM: ca.CertPEM,
			Key: store.SealedSecret{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, KeyID: sealed.KeyID}}); err != nil {
			return nil, err
		}
		row, err = st.LoadCA(ctx) // another replica may have won the insert
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	keyPEM, err := sealer.Open(secrets.Sealed{Ciphertext: row.Key.Ciphertext, Nonce: row.Key.Nonce, KeyID: row.Key.KeyID}, secrets.CAKeyAAD())
	if err != nil {
		return nil, err
	}
	return pki.LoadCA(row.CertPEM, keyPEM)
}
