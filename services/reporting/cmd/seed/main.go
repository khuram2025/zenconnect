// Command seed loads simulated contact center activity into a tenant's
// report tables, for demos and for building report screens without live
// traffic. It uses the tenant's real ACD queues and agents (at least one of
// each must exist) and writes through the same code as event ingestion.
//
//	DATABASE_URL=postgres://zen_app:...@127.0.0.1:5432/zenconnect \
//	  go run ./cmd/seed -tenant <tenant uuid> -days 30
//
// Never run it against a production tenant: the data is made up.
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/sim"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

func main() {
	tenant := flag.String("tenant", "", "tenant id (required)")
	days := flag.Int("days", 14, "days of activity ending yesterday")
	seed := flag.Uint64("seed", 1, "random seed")
	flag.Parse()
	if err := run(*tenant, *days, *seed); err != nil {
		fmt.Fprintln(os.Stderr, "seed:", err)
		os.Exit(1)
	}
}

func run(tid string, days int, seed uint64) error {
	if tid == "" || os.Getenv("DATABASE_URL") == "" {
		return fmt.Errorf("set DATABASE_URL and -tenant")
	}
	ctx := context.Background()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	st, err := store.Open(ctx, os.Getenv("DATABASE_URL"), 4, log)
	if err != nil {
		return err
	}
	defer st.Close()
	qs, as, err := st.Entities(ctx, tid)
	if err != nil {
		return err
	}
	if len(qs) == 0 || len(as) == 0 {
		return fmt.Errorf("tenant needs at least one ACD queue and one agent (it has %d and %d)", len(qs), len(as))
	}
	cfg := sim.Config{TenantID: tid, Days: days, Seed: seed, ShiftStart: 5 * time.Hour, ShiftLength: 9 * time.Hour,
		Start: time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -days), AbandonPerAg: 0.15, MissRate: 0.05,
		AIShare: 0.5, QAShare: 0.2, CallsWithCDRs: true}
	for i, q := range qs {
		sq := sim.Queue{ID: q.ID, Name: q.Name, Display: q.Label, Number: q.Extra, SLASeconds: 20, ShortAbandonSeconds: 5}
		if i == 0 && len(qs) > 1 {
			sq.MaxWaitSeconds, sq.OverflowTo = 90, qs[1].ID
		}
		cfg.Queues = append(cfg.Queues, sq)
	}
	for _, a := range as {
		cfg.Agents = append(cfg.Agents, sim.Agent{ID: a.ID, Extension: a.Name, Name: a.Label})
	}
	res := sim.Run(cfg)
	for i, ev := range res.Events {
		env, err := ingest.Parse(ev.Subject, ev.Body())
		if err != nil {
			return err
		}
		if err := st.InTenant(ctx, tid, func(tx pgx.Tx) error { return ingest.Apply(ctx, tx, env) }); err != nil {
			return fmt.Errorf("event %d (%s): %w", i, ev.Env.Type, err)
		}
	}
	fmt.Printf("loaded %d events: %d queue visits, %d AI sessions, %d evaluations over %d days\n",
		len(res.Events), len(res.Truth.Legs), sum(res.Truth.AI), len(res.Truth.QA), days)
	fmt.Println("call detail reads cdrs, which only the phone system writes; it stays empty for seeded data")
	return nil
}

func sum(m map[string]int) int {
	n := 0
	for _, v := range m {
		n += v
	}
	return n
}
