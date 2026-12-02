// Command dialersim runs campaigns against the simulated network, phone
// system and ACD (internal/sim) and prints what each dialing mode achieves.
// Nothing real is dialed. Example:
//
//	go run ./cmd/dialersim -agents 50 -hours 6 -human 0.3 -amd
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"text/tabwriter"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/sim"
)

func main() {
	p := sim.DefaultParams()
	agents := flag.Int("agents", p.Agents, "agents logged in to the campaign queue")
	hours := flag.Float64("hours", 6, "simulated hours")
	human := flag.Float64("human", p.HumanRate, "share of dials a person answers")
	machine := flag.Float64("machine", p.MachineRate, "share of dials a machine answers")
	talk := flag.Duration("talk", p.MeanTalk, "mean talk time")
	amd := flag.Bool("amd", false, "answering-machine detection on (1.2 s, 10% of machines called human)")
	limit := flag.Float64("limit", 0, "campaign abandon limit in percent (0 = the GB pack's 3%)")
	lines := flag.Float64("lines", 2, "lines per agent in power mode")
	seed := flag.Int64("seed", 1, "random seed")
	flag.Parse()
	p.Agents, p.HumanRate, p.MachineRate, p.MeanTalk, p.Seed = *agents, *human, *machine, *talk, *seed
	if *amd {
		p.AMDDelay, p.AMDFalseHuman = 1200*time.Millisecond, 0.1
	}
	d := time.Duration(*hours * float64(time.Hour))
	tw := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', tabwriter.AlignRight)
	fmt.Fprintln(tw, "mode\tdials\tlive\tconnected\tabandoned\trate %\tmax rate %\tutilisation %\tconnects/agent/h\t")
	for _, mode := range []string{"progressive", "power", "predictive"} {
		st := campaign.NewMemStore()
		c := &campaign.Campaign{ID: "sim", Name: "sim", Mode: mode, Status: campaign.StatusRunning, QueueID: "q", QueueNumber: "8050",
			CallerIDNumber: "+441130000000", DefaultCountry: "GB", AbandonPrompt: "abandon", AMD: campaign.AMD{Enabled: *amd}}
		c.Pacing.LinesPerAgent = *lines
		c.Restrictions.MaxAbandonRatePct = *limit
		c.ApplyDefaults()
		st.Campaigns[c.ID] = c
		start := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
		for i := 0; i < 200000; i++ {
			_ = st.SaveRecord(context.Background(), "t", &campaign.Record{ID: fmt.Sprintf("r%07d", i), CampaignID: c.ID,
				Phone: fmt.Sprintf("+4477%08d", i), Status: campaign.RecPending, NextAttemptAt: start.Add(-time.Hour)})
		}
		e := &campaign.Engine{TID: "t", Store: st}
		w := sim.New(p, e, "q", start)
		if err := e.Load(context.Background()); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		w.Run(d, c.ID)
		s, _ := e.Stats(c.ID)
		fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%d\t%.2f\t%.2f\t%.1f\t%.1f\t\n", mode, w.Dials, s.Abandon.LiveAnswers, w.Connected,
			s.Abandon.Abandoned, s.Abandon.RatePct, w.MaxRatePct, 100*w.Utilization(d), float64(w.Connected)/float64(p.Agents)/d.Hours())
	}
	_ = tw.Flush()
	fmt.Println("\nSimulated only: no SIP, carriers or real answering-machine detection. Max rate is the highest rolling-window rate after 100 live answers.")
}
