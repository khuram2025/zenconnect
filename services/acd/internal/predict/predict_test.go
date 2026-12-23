package predict

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

var now = time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)

// history makes n synthetic calls, one a minute. p is the true chance that a call goes well.
func history(rng *rand.Rand, n, agents int, p func(agent, intent int) float64) []Sample {
	out := make([]Sample, n)
	for i := range out {
		a, in := rng.Intn(agents), rng.Intn(3)
		s := Sample{At: now.Add(-time.Duration(n-i) * time.Minute), Agent: fmt.Sprint("a", a),
			Intent: fmt.Sprint("i", in), Language: []string{"ar", "en"}[rng.Intn(2)]}
		if rng.Float64() < p(a, in) {
			s.Score = 1
		}
		out[i] = s
	}
	return out
}

func train(s []Sample) *Model { return Train(tid, s, now, time.Hour) }

func TestLearnsWhoSuitsWhichReason(t *testing.T) {
	// a0 is good with i0 and poor with i1, a1 the other way round; on average they are equal.
	m := train(history(rand.New(rand.NewSource(1)), 6000, 4, func(a, in int) float64 {
		switch {
		case a == in && a < 2:
			return 0.9
		case a < 2 && in < 2:
			return 0.5
		}
		return 0.7
	}))
	if !m.Ready || m.Reason != ReasonOK {
		t.Fatalf("not ready: %+v", m.Summary)
	}
	if d := m.Predict("a0", "i0", "ar", "") - m.Predict("a1", "i0", "ar", ""); d < 0.25 {
		t.Errorf("i0: a0 should be about 0.4 better than a1, got %.3f", d)
	}
	if d := m.Predict("a1", "i1", "en", "") - m.Predict("a0", "i1", "en", ""); d < 0.25 {
		t.Errorf("i1: a1 should be about 0.4 better than a0, got %.3f", d)
	}
	if d := m.Predict("a0", "i2", "en", "") - m.Predict("a1", "i2", "en", ""); d > 0.06 || d < -0.06 {
		t.Errorf("i2: both are equal, got %.3f", d)
	}
	if v := m.Predict("new", "i9", "fr", "1001"); v != m.Mean {
		t.Errorf("an unknown agent and caller get the average %.3f, got %.3f", m.Mean, v)
	}
}

func TestNoDifferenceMeansNotReady(t *testing.T) {
	// Equal agents: the check on unseen calls should let through about 5% of histories at most.
	ready := 0
	for seed := int64(0); seed < 100; seed++ {
		if train(history(rand.New(rand.NewSource(seed)), 1500, 8, func(int, int) float64 { return 0.7 })).Ready {
			ready++
		}
	}
	if ready > 10 {
		t.Errorf("%d of 100 models of equal agents claim to be ready", ready)
	}
}

func TestLittleHistory(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	p := func(a, _ int) float64 { return []float64{0.2, 0.9}[a%2] }
	if m := train(history(rng, MinSamples-1, 2, p)); m.Ready || m.Reason != ReasonNotEnoughCalls {
		t.Errorf("few calls: %+v", m.Summary)
	}
	if m := train(history(rng, 1000, 1, p)); m.Ready || m.Reason != ReasonFewAgents {
		t.Errorf("one agent: %+v", m.Summary)
	}
	if m := train(nil); m.Ready {
		t.Errorf("no calls: %+v", m.Summary)
	}
}

func TestALuckyFewCallsAreNotTrusted(t *testing.T) {
	s := history(rand.New(rand.NewSource(4)), 4000, 6, func(a, _ int) float64 { return 0.6 + 0.05*float64(a) })
	for i := range 4 {
		s = append(s, Sample{At: now.Add(time.Duration(i) * time.Second), Agent: "lucky", Intent: "i0", Score: 1})
	}
	m := train(s)
	if a, b := m.Predict("lucky", "i0", "", ""), m.Predict("a5", "i0", "", ""); a >= b {
		t.Errorf("four good calls (%.3f) outrank 660 calls at 85%% (%.3f)", a, b)
	}
}

func TestRemembersACallerAndAnAgent(t *testing.T) {
	rng := rand.New(rand.NewSource(5))
	s := history(rng, 6000, 4, func(int, int) float64 { return 0.5 })
	for i := range s {
		c := rng.Intn(100)
		s[i].Caller = CallerKey(tid, fmt.Sprintf("+9665000%05d", c))
		s[i].Score = 0
		if (s[i].Agent == fmt.Sprint("a", c%4)) == (rng.Float64() < 0.9) {
			s[i].Score = 1
		}
	}
	m := train(s)
	// The national form of the number is the same caller.
	if good, other := m.Predict("a3", "", "", "05000000 07"), m.Predict("a2", "", "", "0500000007"); !m.Ready || good-other < 0.3 {
		t.Errorf("caller 7 does best with a3: %.3f against %.3f (%+v)", good, other, m.Summary)
	}
}

func TestCallerKeyMatchesTheDatabase(t *testing.T) {
	// SELECT rpt_contact_key(tid, ...); the integration test compares more forms.
	for _, n := range []string{"", "1001", "abc"} {
		if CallerKey(tid, n) != "" {
			t.Errorf("%q should have no key", n)
		}
	}
	if CallerKey(tid, "+966 50 123 4567") != CallerKey(tid, "0501234567") || CallerKey(tid, "0501234567") == CallerKey("x", "0501234567") {
		t.Error("keys are per number and company")
	}
}

func BenchmarkTrain100k(b *testing.B) {
	s := history(rand.New(rand.NewSource(6)), 100000, 50, func(a, in int) float64 { return 0.6 + 0.01*float64(a%7+in) })
	b.ResetTimer()
	for range b.N {
		train(s)
	}
}
