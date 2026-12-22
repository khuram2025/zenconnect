// Package predict learns, from a queue's own finished calls, which agent tends to
// get the best result with which kind of caller (ADR 0005 section 14).
//
// The model is additive and small enough to explain: the queue's average, plus
// what is usual for the caller's reason and language and for this caller, plus
// what each agent adds overall, for a reason, for a language and with a caller
// they spoke to before. Every part is pulled towards zero by how little evidence
// there is for it (empirical Bayes), so an agent with five lucky calls does not
// look better than one with five hundred good ones. It needs no AI provider and
// no data leaves the server.
//
// Train also checks the model on calls it has not seen. It is Ready only when
// knowing the agent predicted the newest calls better than not knowing it; until
// then the queue keeps its normal routing.
package predict

import (
	"crypto/md5"
	"encoding/hex"
	"math"
	"sort"
	"strings"
	"time"
)

// Limits below which a queue's history says nothing useful.
const (
	MinSamples      = 500 // finished calls with a known result
	MinAgentSamples = 30  // calls an agent needs to count towards MinAgents
	MinAgents       = 2
	// minZ is how clearly (in standard errors) the agent part must improve the
	// prediction of unseen calls: one-sided 95%.
	minZ   = 1.645
	sweeps = 6
)

// Why a model is or is not used.
const (
	ReasonOK             = "ok"
	ReasonNotEnoughCalls = "not_enough_calls"
	ReasonFewAgents      = "few_agents"
	ReasonNoGain         = "no_gain" // agents make no measurable difference here
)

// Sample is one finished call. Score is its result from 0 (worst) to 1 (best).
type Sample struct {
	At       time.Time
	Agent    string
	Intent   string
	Language string
	Caller   string // CallerKey, or "" when the number is unknown
	Score    float64
}

// Summary describes a training run.
type Summary struct {
	Samples int     `json:"samples"`
	Agents  int     `json:"agents"` // with at least MinAgentSamples calls
	Mean    float64 `json:"mean"`   // average score
	// Gain is the drop in squared error on the newest fifth of the calls from
	// knowing the agent, GainZ the same in standard errors.
	Gain   float64 `json:"gain"`
	GainZ  float64 `json:"gain_z"`
	Ready  bool    `json:"ready"`
	Reason string  `json:"reason"`
}

// The model's parts. The first ones do not depend on the agent.
const (
	segment = iota // intent and language
	caller
	agent
	agentIntent
	agentLanguage
	agentCaller
	levels
)

const sep = "\x1f"

// keys are a call's group in every part; "" leaves the part out.
func keys(agentID, intent, language, callerKey string) [levels]string {
	k := [levels]string{agent: agentID}
	if intent != "" || language != "" {
		k[segment] = intent + sep + language
	}
	if intent != "" {
		k[agentIntent] = agentID + sep + intent
	}
	if language != "" {
		k[agentLanguage] = agentID + sep + language
	}
	if callerKey != "" {
		k[caller], k[agentCaller] = callerKey, agentID+sep+callerKey
	}
	return k
}

// Model is a trained model. It is immutable and safe for concurrent use.
type Model struct {
	Summary
	tenantID string
	expires  time.Time
	effects  [levels]map[string]float64
}

// Train fits a model to samples. The result is always usable for its Summary;
// only a Ready one should route calls. It expires after validFor.
func Train(tenantID string, samples []Sample, now time.Time, validFor time.Duration) *Model {
	m := &Model{tenantID: tenantID, expires: now.Add(validFor)}
	m.Samples = len(samples)
	perAgent := map[string]int{}
	for _, s := range samples {
		perAgent[s.Agent]++
	}
	for _, n := range perAgent {
		if n >= MinAgentSamples {
			m.Agents++
		}
	}
	switch {
	case m.Samples < MinSamples:
		m.Reason = ReasonNotEnoughCalls
		return m
	case m.Agents < MinAgents:
		m.Reason = ReasonFewAgents
		return m
	}
	samples = append([]Sample(nil), samples...)
	sort.SliceStable(samples, func(i, j int) bool { return samples[i].At.Before(samples[j].At) })

	// Learn from the older calls, check on the newest fifth.
	cut := len(samples) * 4 / 5
	without, with := fit(samples[:cut], caller), fit(samples[:cut], agentCaller)
	var sum, sq float64
	n := float64(len(samples) - cut)
	for _, s := range samples[cut:] {
		k := keys(s.Agent, s.Intent, s.Language, s.Caller)
		a, b := s.Score-without.predict(k), s.Score-with.predict(k)
		d := a*a - b*b
		sum += d
		sq += d * d
	}
	m.Gain = sum / n
	if se := math.Sqrt(math.Max(0, sq/n-m.Gain*m.Gain) / n); se > 0 {
		m.GainZ = m.Gain / se
	}
	full := fit(samples, agentCaller)
	m.Mean, m.effects = full.mean, full.effects
	m.Reason = ReasonNoGain
	if m.GainZ >= minZ {
		m.Ready, m.Reason = true, ReasonOK
	}
	return m
}

// Expires is when the model is too old to route calls.
func (m *Model) Expires() time.Time { return m.expires }

// Predict is the expected score (0-1) of this caller with this agent.
func (m *Model) Predict(agentID, intent, language, callerNumber string) float64 {
	f := fitted{mean: m.Mean, effects: m.effects}
	return f.predict(keys(agentID, intent, language, CallerKey(m.tenantID, callerNumber)))
}

type fitted struct {
	mean    float64
	effects [levels]map[string]float64
}

func (f *fitted) predict(k [levels]string) float64 {
	v := f.mean
	for l, key := range k {
		if key != "" {
			v += f.effects[l][key]
		}
	}
	return math.Min(1, math.Max(0, v))
}

// fit estimates the parts up to and including last by backfitting: each part in
// turn explains what the others leave over.
func fit(samples []Sample, last int) *fitted {
	n := len(samples)
	f := &fitted{}
	for _, s := range samples {
		f.mean += s.Score
	}
	f.mean /= float64(n)

	// Group numbers per part (-1: none), so the sweeps work on slices.
	var idx [levels][]int32
	var names [levels][]string
	var eff [levels][]float64
	for l := 0; l <= last; l++ {
		idx[l] = make([]int32, n)
		seen := map[string]int32{}
		for i, s := range samples {
			key := keys(s.Agent, s.Intent, s.Language, s.Caller)[l]
			if key == "" {
				idx[l][i] = -1
				continue
			}
			g, ok := seen[key]
			if !ok {
				g = int32(len(names[l]))
				seen[key] = g
				names[l] = append(names[l], key)
			}
			idx[l][i] = g
		}
		eff[l] = make([]float64, len(names[l]))
	}
	rest := make([]float64, n) // what is left after every part
	for i, s := range samples {
		rest[i] = s.Score - f.mean
	}
	for range sweeps {
		for l := 0; l <= last; l++ {
			for i, g := range idx[l] {
				if g >= 0 {
					rest[i] += eff[l][g]
				}
			}
			eff[l] = shrunkMeans(rest, idx[l], len(names[l]))
			for i, g := range idx[l] {
				if g >= 0 {
					rest[i] -= eff[l][g]
				}
			}
		}
	}
	for l := 0; l <= last; l++ {
		f.effects[l] = make(map[string]float64, len(names[l]))
		for g, name := range names[l] {
			if eff[l][g] != 0 {
				f.effects[l][name] = eff[l][g]
			}
		}
	}
	return f
}

// shrunkMeans are the group means of v, each pulled towards zero by k = noise
// variance / variance between groups. When the groups differ no more than
// chance would make them, all are zero.
func shrunkMeans(v []float64, idx []int32, groups int) []float64 {
	out := make([]float64, groups)
	count := make([]float64, groups)
	var n, squares float64
	for i, g := range idx {
		if g >= 0 {
			out[g] += v[i]
			count[g]++
			n++
			squares += v[i] * v[i]
		}
	}
	if n == 0 {
		return out
	}
	var between float64
	for g, c := range count {
		between += out[g] * out[g] / c
	}
	noise := squares / n
	if free := n - float64(groups); free >= 100 {
		noise = (squares - between) / free
	}
	spread := (between - float64(groups)*noise) / n
	for g, c := range count {
		if spread <= 0 {
			out[g] = 0
		} else {
			out[g] /= c + noise/spread
		}
	}
	return out
}

// CallerKey is the database's rpt_contact_key (migration 069): a per-company hash
// of a number's last nine digits, "" for extensions and short codes. The model
// never holds the number itself.
func CallerKey(tenantID, number string) string {
	d := strings.TrimLeft(strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, number), "0")
	if len(d) < 7 {
		return ""
	}
	h := md5.Sum([]byte(tenantID + ":" + d[max(0, len(d)-9):]))
	return hex.EncodeToString(h[:])
}
