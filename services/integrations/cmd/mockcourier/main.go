// Command mockcourier serves the synthetic courier and payments API (internal/mockcourier) for trying
// no-code REST actions (P3-10) and their resilience (P3-14) without an outside account. The phase 3a
// test runs it inside the integrations container (docker compose exec -d integrations /mockcourier).
//
//	MOCK_COURIER_ADDR=127.0.0.1:18096 MOCK_COURIER_TTL=30m mockcourier
//
// It stops on POST /mock/shutdown, or after MOCK_COURIER_TTL (default 2h) so a forgotten one goes away.
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/mockcourier"
)

func main() {
	addr := os.Getenv("MOCK_COURIER_ADDR")
	if addr == "" {
		addr = "127.0.0.1:18096"
	}
	ttl, err := time.ParseDuration(os.Getenv("MOCK_COURIER_TTL"))
	if err != nil || ttl <= 0 {
		ttl = 2 * time.Hour
	}
	stop := make(chan struct{}, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /mock/shutdown", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
		select {
		case stop <- struct{}{}:
		default:
		}
	})
	mux.Handle("/", mockcourier.New())
	hs := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		select {
		case <-stop:
		case <-time.After(ttl):
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = hs.Shutdown(ctx)
	}()
	log.Printf("mock courier listening on %s for up to %s (synthetic data)", addr, ttl)
	if err := hs.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
