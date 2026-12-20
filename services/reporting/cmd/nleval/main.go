// Command nleval measures how well a real model answers plain-language report
// questions: it asks every question in evals/questions.json through the AI
// gateway, exactly as the service does, and scores the query the model chose.
//
// It needs a tenant with ACD queues named "sales" and "support" (for example
// one loaded with cmd/seed) and a running AI gateway with a provider key:
//
//	DATABASE_URL=postgres://zen_app:...@127.0.0.1:5432/zenconnect \
//	AI_GATEWAY_URL=http://127.0.0.1:8091 AI_GATEWAY_SIGNING_KEY=<reporting's hex seed> \
//	  go run ./cmd/nleval -tenant <tenant uuid>
//
// Questions are recorded in the tenant's question history like real ones.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/auth"
	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

func main() {
	tenant := flag.String("tenant", "", "tenant id (required)")
	file := flag.String("file", "evals/questions.json", "evaluation set")
	route := flag.String("route", "analytics", "AI gateway route")
	min := flag.Float64("min", 0, "exit 1 when the pass rate (0-100) is below this")
	flag.Parse()
	pct, err := run(*tenant, *file, *route)
	if err != nil {
		fmt.Fprintln(os.Stderr, "nleval:", err)
		os.Exit(2)
	}
	if pct < *min {
		os.Exit(1)
	}
}

func run(tid, file, route string) (float64, error) {
	if tid == "" || os.Getenv("DATABASE_URL") == "" || os.Getenv("AI_GATEWAY_URL") == "" {
		return 0, fmt.Errorf("set DATABASE_URL, AI_GATEWAY_URL, AI_GATEWAY_SIGNING_KEY and -tenant")
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return 0, err
	}
	var es []nlq.Expect
	if err := json.Unmarshal(b, &es); err != nil {
		return 0, err
	}
	ctx := context.Background()
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	st, err := store.Open(ctx, os.Getenv("DATABASE_URL"), 4, log)
	if err != nil {
		return 0, err
	}
	defer st.Close()
	sign, err := auth.ServiceSigner(os.Getenv("AI_GATEWAY_SIGNING_KEY"), envOr("AI_GATEWAY_SIGNING_KID", "reporting"), "reporting", "ai-gateway")
	if err != nil {
		return 0, fmt.Errorf("AI_GATEWAY_SIGNING_KEY: %w", err)
	}
	a := &nlq.Asker{Engine: report.NewEngine(st, 2, 30*time.Second), Store: st, Log: log, Route: route,
		GW: &nlq.HTTPGateway{BaseURL: os.Getenv("AI_GATEWAY_URL"), Sign: sign, Client: &http.Client{Timeout: 2 * time.Minute}}}
	pass := 0
	var model string
	var total time.Duration
	for i, e := range es {
		t0 := time.Now()
		ans, err := a.Ask(ctx, tid, "nleval", "", e.Question, "")
		total += time.Since(t0)
		if ans == nil {
			return 0, err
		}
		if ans.Model != "" {
			model = ans.Provider + "/" + ans.Model
		}
		ok, why := nlq.Score(e, ans)
		mark := "FAIL"
		if ok {
			pass++
			mark = "ok  "
		}
		q, _ := json.Marshal(ans.Query)
		fmt.Printf("%2d %s %q\n", i+1, mark, e.Question)
		if !ok {
			fmt.Printf("        %s\n        query: %s\n", why, q)
		}
	}
	pct := 100 * float64(pass) / float64(len(es))
	fmt.Printf("\n%d of %d passed (%.0f%%), model %s, average %.1f s per question\n", pass, len(es), pct, model,
		total.Seconds()/float64(len(es)))
	return pct, nil
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
