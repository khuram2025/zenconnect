package forecast

import "math"

// Staffing rules for one queue (workforce plan, ADR 0163).
type Staffing struct {
	TargetPct       float64 // calls answered within SLASeconds, 50 to 99
	SLASeconds      float64
	MaxOccupancyPct float64 // share of working time on calls and wrap-up, 50 to 100
	ShrinkagePct    float64 // unplanned absence on top of the breaks in the shifts, 0 to 60
}

// MinCalls is the forecast for a half hour below which nobody is planned: fewer than two calls in eight weeks.
const MinCalls = 0.25

// erlangC is the chance that a call has to wait with n agents and a load of a erlangs (n > a).
func erlangC(n int, a float64) float64 {
	b := 1.0
	for i := 1; i <= n; i++ {
		b = a * b / (float64(i) + a*b)
	}
	rho := a / float64(n)
	return b / (1 - rho*(1-b))
}

// serviceLevel is the share of calls answered within t seconds (Erlang C: nobody hangs up while waiting).
func serviceLevel(n int, a, aht, t float64) float64 {
	if a <= 0 {
		return 1
	}
	if float64(n) <= a {
		return 0
	}
	return 1 - erlangC(n, a)*math.Exp(-(float64(n)-a)*t/aht)
}

// Agents is how many people must be answering for calls in one half hour of aht seconds each to meet the target
// without going over the occupancy limit, and how many to schedule once shrinkage is added.
func (s Staffing) Agents(calls, aht float64) (answering, scheduled int) {
	if calls < MinCalls || aht <= 0 {
		return 0, 0
	}
	a := calls * aht / slotSeconds
	n := int(math.Floor(a)) + 1
	if m := int(math.Ceil(a/(s.MaxOccupancyPct/100) - 1e-9)); m > n {
		n = m
	}
	for serviceLevel(n, a, aht, s.SLASeconds) < s.TargetPct/100 {
		n++
	}
	return n, int(math.Ceil(float64(n)/(1-s.ShrinkagePct/100) - 1e-9))
}
