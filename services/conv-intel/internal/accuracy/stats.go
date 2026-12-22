package accuracy

import (
	"math"
	"math/rand/v2"
	"slices"
)

// Rate is a share in percent with its 95% interval.
type Rate struct {
	Pct  float64 `json:"pct"`
	Low  float64 `json:"low_pct"`
	High float64 `json:"high_pct"`
	N    int     `json:"n"`
}

func round1(x float64) float64 { return math.Round(x*10) / 10 }

// Share is k of n with the Wilson interval, which stays honest for small n.
func Share(k, n int) Rate {
	if n == 0 {
		return Rate{}
	}
	const z = 1.96
	p, m := float64(k)/float64(n), float64(n)
	mid, half := (p+z*z/(2*m))/(1+z*z/m), z*math.Sqrt(p*(1-p)/m+z*z/(4*m*m))/(1+z*z/m)
	return Rate{Pct: round1(100 * p), Low: round1(100 * max(0, mid-half)), High: round1(100 * min(1, mid+half)), N: n}
}

// ErrorRate is all errors over all words of a set of utterances. The interval draws whole utterances again
// (bootstrap, fixed seed), because the errors inside one utterance come together.
func ErrorRate(errs, total []int) Rate {
	n := len(errs)
	sum := func(x []int) (s int) {
		for _, v := range x {
			s += v
		}
		return s
	}
	if n == 0 || sum(total) == 0 {
		return Rate{}
	}
	const rounds = 1000
	r := rand.New(rand.NewPCG(1, 2))
	draws := make([]float64, 0, rounds)
	for range rounds {
		e, t := 0, 0
		for range n {
			i := r.IntN(n)
			e, t = e+errs[i], t+total[i]
		}
		if t > 0 {
			draws = append(draws, float64(e)/float64(t))
		}
	}
	slices.Sort(draws)
	at := func(q float64) float64 { return round1(100 * draws[int(q*float64(len(draws)-1))]) }
	return Rate{Pct: round1(100 * float64(sum(errs)) / float64(sum(total))), Low: at(0.025), High: at(0.975), N: n}
}

func percentile(ms []int64, q float64) int64 {
	if len(ms) == 0 {
		return 0
	}
	s := slices.Sorted(slices.Values(ms))
	return s[int(q*float64(len(s)-1))]
}
