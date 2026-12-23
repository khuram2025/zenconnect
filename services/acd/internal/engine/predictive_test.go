package engine

import (
	"fmt"
	"math"
	"math/rand"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/predict"
)

// Predictive routing (ADR 0005 section 14). Synthetic data only.

// table predicts from a map of agent and intent.
type table struct {
	score   map[string]float64
	expires time.Time
}

func (p table) Predict(agent, intent, _, _ string) float64 { return p.score[agent+"/"+intent] }
func (p table) Expires() time.Time                         { return p.expires }

func predictiveSetup(t *testing.T, change func(*QueueConfig)) (*Engine, *fakeClock, *recSink, *[]RoutingDecision) {
	t.Helper()
	q := baseQueue("q1", "sales", "a1", "a2", "a3")
	q.PredictiveMode, q.PredictiveGoal, q.PredictiveControlPct = PredictiveOn, GoalResolution, 5
	if change != nil {
		change(&q)
	}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2", "a3")})
	var got []RoutingDecision
	e.OnDecision = func(d RoutingDecision) { got = append(got, d) }
	e.SetPredictor("q1", GoalResolution, table{expires: clk.Now().Add(time.Hour), score: map[string]float64{
		"a1/": 0.5, "a2/": 0.5, "a3/": 0.8, "a1/billing": 0.9, "a2/billing": 0.5, "a3/billing": 0.6}})
	login(t, e, clk, "a1", "a2", "a3") // longest idle: a1, a2, a3
	return e, clk, s, &got
}

const (
	extA1, extA2, extA3 = "1010", "1020", "1030"
)

func TestPredictiveIsOffByDefault(t *testing.T) {
	for _, mode := range []string{"", PredictiveOff, "bogus"} {
		e, _, s, got := predictiveSetup(t, func(q *QueueConfig) { q.PredictiveMode = mode })
		enqueue(t, e, "c1", "sales")
		if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA1 || len(*got) != 0 || len(e.PredictiveQueues()) != 0 {
			t.Errorf("mode %q: went to %s, decisions %+v", mode, cmd.Data.Target.Value, *got)
		}
	}
}

// arms sends callers one by one to a fresh engine until each arm was seen, and
// returns where the first caller of each went.
func arms(t *testing.T, mode string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for i := 0; i < 400; i++ {
		e, _, s, got := predictiveSetup(t, func(q *QueueConfig) { q.PredictiveMode, q.PredictiveControlPct = mode, 50 })
		enqueue(t, e, fmt.Sprint("c", i), "sales")
		cmd := onlyBridge(t, s)
		if len(*got) != 1 {
			t.Fatalf("decisions: %+v", *got)
		}
		d := (*got)[0]
		if d.NormalAgent != "a1" || d.SuggestedAgent != "a3" || d.Candidates != 3 || d.ContactID != cmd.Data.ContactID {
			t.Fatalf("decision: %+v", d)
		}
		if was, seen := out[d.Arm]; seen && was != cmd.Data.Target.Value {
			t.Fatalf("arm %s went to %s and %s", d.Arm, was, cmd.Data.Target.Value)
		}
		out[d.Arm] = cmd.Data.Target.Value
	}
	return out
}

func TestPredictivePicksTheBestAgentExceptForTheControlShare(t *testing.T) {
	if got := arms(t, PredictiveOn); len(got) != 2 || got[ArmPredictive] != extA3 || got[ArmControl] != extA1 {
		t.Errorf("mode on: %v", got)
	}
	if got := arms(t, PredictiveShadow); len(got) != 1 || got[ArmShadow] != extA1 {
		t.Errorf("mode shadow must not change routing: %v", got)
	}
	n := 0
	for range 20000 {
		if controlShare(NewID()) < 20 {
			n++
		}
	}
	if share := float64(n) / 200; share < 18.5 || share > 21.5 {
		t.Errorf("control share %.1f%%, want 20%%", share)
	}
}

func TestPredictiveFallsBackToNormalRouting(t *testing.T) {
	cases := map[string]func(e *Engine, clk *fakeClock){
		"no model":  func(e *Engine, _ *fakeClock) { e.SetPredictor("q1", GoalResolution, nil) },
		"old model": func(_ *Engine, clk *fakeClock) { clk.Add(2 * time.Hour) },
		"one agent free": func(e *Engine, _ *fakeClock) {
			e.SetAgentState("a2", Away, "break")
			e.SetAgentState("a3", Away, "break")
		},
		"other goal": func(e *Engine, _ *fakeClock) {
			q := baseQueue("q1", "sales", "a1", "a2", "a3")
			q.PredictiveMode, q.PredictiveGoal = PredictiveOn, GoalSatisfaction
			e.ApplyConfig(Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2", "a3")})
			e.SetPredictor("q1", GoalResolution, table{expires: e.clock.Now().Add(time.Hour)}) // late result of the old goal
		},
	}
	for name, change := range cases {
		e, clk, s, got := predictiveSetup(t, nil)
		change(e, clk)
		enqueue(t, e, "c1", "sales")
		if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA1 || len(*got) != 0 {
			t.Errorf("%s: went to %s, decisions %+v", name, cmd.Data.Target.Value, *got)
		}
	}
}

func TestPredictiveKeepsTheQueuesRules(t *testing.T) {
	// The caller asked for Arabic: a3, the best on paper, does not speak it.
	e, clk, s, _ := predictiveSetup(t, nil)
	q := baseQueue("q1", "sales", "a1", "a2", "a3")
	q.PredictiveMode = PredictiveOn
	agents := agentsFor("a1", "a2", "a3")
	agents[0].Skills, agents[1].Skills = map[string]int{"lang_ar": 1}, map[string]int{"lang_ar": 1}
	e.ApplyConfig(Config{Queues: []QueueConfig{q}, Agents: agents})
	e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "sales", RequiredSkills: []string{"lang_ar"}})
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA1 {
		t.Errorf("skills ignored: %s", cmd.Data.Target.Value)
	}
	// Same-agent routing comes first.
	e, _, s, got := predictiveSetup(t, nil)
	e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "sales", PreferredExtension: extA2, StickySeconds: 30})
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA2 || len(*got) != 0 {
		t.Errorf("same-agent routing ignored: %s", cmd.Data.Target.Value)
	}
	// Whoever waits longest is still served first, whatever the model thinks of the others.
	e, clk, s, _ = predictiveSetup(t, nil)
	for _, a := range []string{"a1", "a2", "a3"} {
		e.SetAgentState(a, Away, "break")
	}
	enqueue(t, e, "c1", "sales")
	clk.Add(time.Second)
	e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "sales", Intent: "billing"})
	e.SetAgentState("a1", Available, "")
	if cmd := onlyBridge(t, s); cmd.Data.CallID != "c1" {
		t.Errorf("%s was served first", cmd.Data.CallID)
	}
}

func TestPredictiveSecondAttemptIsNormal(t *testing.T) {
	// a3 lets it ring and stays available: the model must not send the caller there again and again.
	for i := 0; ; i++ {
		e, _, s, got := predictiveSetup(t, func(q *QueueConfig) { q.NoAnswerAway = false })
		enqueue(t, e, fmt.Sprint("c", i), "sales")
		cmd := onlyBridge(t, s)
		if (*got)[0].Arm != ArmPredictive {
			continue // the control share; try another caller
		}
		if cmd.Data.Target.Value != extA3 {
			t.Fatalf("went to %s", cmd.Data.Target.Value)
		}
		e.BridgeFailed(cmd.Data.CallID, cmd.Data.ContactID, cmd.Data.Attempt, extA3, "no_answer")
		if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA1 || len(*got) != 1 {
			t.Errorf("second attempt went to %s, decisions %+v", cmd.Data.Target.Value, *got)
		}
		return
	}
}

func TestPredictiveDoesNotOverloadTheBest(t *testing.T) {
	e, _, s, got := predictiveSetup(t, nil)
	e.RestoreAnswered(map[string]int{"a1": 10, "a2": 10, "a3": 30}) // average 16.7, limit 28
	enqueue(t, e, "c1", "sales")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != extA1 || (*got)[0].SuggestedAgent != "a1" {
		t.Errorf("went to %s: %+v", cmd.Data.Target.Value, *got)
	}
}

// TestPredictiveSimulation runs the whole loop on made-up calls: a month of normal
// routing, a model trained on it, then a month with the model. Agents really differ
// (each has a strong and a weak reason for calling); the model only sees which calls
// went well. A second company, whose agents are all alike, must stay on normal routing.
func TestPredictiveSimulation(t *testing.T) {
	const agents, calls = 12, 12000
	differ := func(a, intent int) float64 {
		p := 0.70 + 0.02*float64(a%3-1)
		switch intent {
		case a % 4:
			p += 0.12
		case (a + 1) % 4:
			p -= 0.12
		}
		return p
	}
	alike := func(int, int) float64 { return 0.70 }

	run := func(seed int64, quality func(a, intent int) float64, model Predictor) (float64, []predict.Sample, float64, []RoutingDecision) {
		rng := rand.New(rand.NewSource(seed))
		ids := make([]string, agents)
		cfg := Config{}
		num := map[string]int{}
		for i := range ids {
			ids[i] = fmt.Sprintf("a%02d", i)
			num[ids[i]] = i
			cfg.Agents = append(cfg.Agents, agentCfg(ids[i], fmt.Sprint(2000+i), nil))
		}
		q := baseQueue("q1", "sales", ids...)
		q.WrapUpSeconds, q.PredictiveControlPct = 0, 20
		if model != nil {
			q.PredictiveMode = PredictiveOn
		}
		cfg.Queues = []QueueConfig{q}
		e, clk, s := setup(t, cfg)
		var decisions []RoutingDecision
		e.OnDecision = func(d RoutingDecision) { decisions = append(decisions, d) }
		e.SetPredictor("q1", GoalResolution, model)
		login(t, e, clk, ids...)

		type active struct {
			call, contact string
			until         time.Time
		}
		var live []active
		var samples []predict.Sample
		var sum float64
		answered := map[string]int{}
		for i := range calls {
			clk.Add(time.Duration(rng.ExpFloat64()*40) * time.Second) // 12 agents, about 6 busy
			rest := live[:0]
			for _, c := range live {
				if c.until.After(clk.Now()) {
					rest = append(rest, c)
					continue
				}
				e.CallEnded(c.call, c.contact, "")
			}
			live = rest
			intent := rng.Intn(4)
			good, talk := rng.Float64(), time.Duration(30+rng.ExpFloat64()*210)*time.Second
			e.Enqueue(EnqueueRequest{CallID: fmt.Sprint("c", i), QueueName: "sales", Intent: fmt.Sprint("i", intent)})
			for _, cmd := range s.takeCommands() {
				if cmd.Action != "bridge" {
					continue
				}
				var n int
				_, _ = fmt.Sscan(cmd.Data.Target.Value, &n)
				a := n - 2000
				e.CallBridged(cmd.Data.CallID, cmd.Data.ContactID, cmd.Data.Attempt, cmd.Data.Target.Value)
				live = append(live, active{cmd.Data.CallID, cmd.Data.ContactID, clk.Now().Add(talk)})
				p := quality(a, intent)
				if cmd.Data.CallID != fmt.Sprint("c", i) {
					continue // a caller who had to wait: left out of the comparison
				}
				sum += p
				answered[ids[a]]++
				smp := predict.Sample{At: clk.Now(), Agent: ids[a], Intent: fmt.Sprint("i", intent)}
				if good < p {
					smp.Score = 1
				}
				samples = append(samples, smp)
			}
		}
		most := 0
		for _, n := range answered {
			most = max(most, n)
		}
		return sum / float64(len(samples)), samples, float64(most) * agents / float64(len(samples)), decisions
	}

	normal, history, _, none := run(1, differ, nil)
	if len(none) != 0 {
		t.Fatalf("%d decisions with the mode off", len(none))
	}
	m := predict.Train(tid, history, time.Now(), 1000*time.Hour)
	lasting := evergreen{m}
	if !m.Ready {
		t.Fatalf("model not ready: %+v", m.Summary)
	}
	baseline, _, _, _ := run(2, differ, nil)
	better, _, share, decisions := run(2, differ, lasting)
	t.Logf("simulated calls that went well: normal %.1f%% (history %.1f%%), predictive %.1f%%; busiest agent %.2f x average; %d decisions; model %+v",
		100*baseline, 100*normal, 100*better, share, len(decisions), m.Summary)
	if better-baseline < 0.03 {
		t.Errorf("predictive routing gained only %.3f", better-baseline)
	}
	if share > 1.6 {
		t.Errorf("the busiest agent gets %.2f times the average", share)
	}
	// Both arms see the same share of disagreements: the comparison is fair.
	differs, all := map[string]float64{}, map[string]float64{}
	for _, d := range decisions {
		all[d.Arm]++
		if d.NormalAgent != d.SuggestedAgent {
			differs[d.Arm]++
		}
	}
	if a, b := differs[ArmPredictive]/all[ArmPredictive], differs[ArmControl]/all[ArmControl]; math.Abs(a-b) > 0.05 {
		t.Errorf("disagreement: predictive %.3f, control %.3f", a, b)
	}

	_, history, _, _ = run(3, alike, nil)
	if m := predict.Train(tid, history, time.Now(), time.Hour); m.Ready {
		t.Errorf("equal agents, yet the model is ready: %+v", m.Summary)
	}
}

// evergreen is a model that never expires (the simulation runs on a made-up clock).
type evergreen struct{ *predict.Model }

func (evergreen) Expires() time.Time { return time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC) }
