package server

import (
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/ask"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// "Why" answers of Ask your contact center (build plan P2-16). web-admin routes "why" questions here and
// "what" questions to reporting. The question is matched against the company's own topic list (P2-14) as
// plain text; every number in the answer comes from a query the answer names in its sources, and each
// example conversation can be opened.

type askNumber struct {
	Label  string   `json:"label"`
	Value  *float64 `json:"value"`
	Unit   string   `json:"unit"` // count | percent
	Source string   `json:"source"`
}

type askSource struct {
	ID     string         `json:"id"`
	Kind   string         `json:"kind"` // topic_trend | topic_conversations
	Label  string         `json:"label"`
	Detail string         `json:"detail"`
	Query  map[string]any `json:"query"`
}

type askNextStep struct {
	Kind     string         `json:"kind"` // campaign
	Title    string         `json:"title"`
	Reason   string         `json:"reason"`
	Audience map[string]any `json:"audience"`
}

type askAnswer struct {
	Kind      string             `json:"kind"`   // why
	Status    string             `json:"status"` // answered | clarify
	Mode      string             `json:"mode"`   // topic | movers
	Question  string             `json:"question"`
	Message   string             `json:"message,omitempty"`
	Period    map[string]any     `json:"period"`
	Narrative string             `json:"narrative,omitempty"`
	Topic     *store.TopicRow    `json:"topic,omitempty"`
	Detail    *store.TopicDetail `json:"detail,omitempty"`
	Top       []store.TopicRow   `json:"top,omitempty"`
	Rising    []store.TopicRow   `json:"rising,omitempty"`
	Numbers   []askNumber        `json:"numbers"`
	Sources   []askSource        `json:"sources"`
	NextStep  *askNextStep       `json:"next_step"`
	LatencyMS int                `json:"latency_ms"`
}

func (s *Server) askWhy(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	var in struct {
		Question string `json:"question"`
		TimeZone string `json:"time_zone"`
	}
	if !decode(w, r, &in) {
		return
	}
	q := strings.TrimSpace(in.Question)
	if q == "" || utf8.RuneCountInString(q) > 500 {
		problem(w, 422, "invalid", "Ask a question of 1-500 characters", "")
		return
	}
	loc := time.UTC
	if in.TimeZone != "" {
		l, err := time.LoadLocation(in.TimeZone)
		if err != nil || in.TimeZone == "Local" || len(in.TimeZone) > 64 {
			problem(w, 422, "invalid", "time_zone must be an IANA time zone", "")
			return
		}
		loc = l
	}
	tid := r.PathValue("tenant_id")
	p := ask.PeriodOf(q, time.Now(), loc)
	rows, _, convs, compare, err := s.topicRows(r.Context(), tid, p.From, p.To, "")
	if err != nil {
		s.fail(w, err)
		return
	}
	out := askAnswer{Kind: "why", Question: q, Numbers: []askNumber{}, Sources: []askSource{},
		Period: map[string]any{"from": p.From, "to": p.To, "label": p.Label, "previous_from": p.From.Add(-p.To.Sub(p.From)), "previous_complete": compare}}
	trend := askSource{ID: "topics", Kind: "topic_trend", Label: "Why customers call, " + p.Label,
		Detail: "Contact reasons found in each conversation, folded through the company's topic list, counted for " + p.Label +
			" and the period of the same length before it (Call intelligence).",
		Query: map[string]any{"endpoint": "GET insights/topics", "from": p.From, "to": p.To}}
	if convs == 0 {
		out.Status, out.Mode = "clarify", "movers"
		out.Message = "No conversations with a contact reason in " + p.Label + " yet, so I can't say why customers called."
		out.LatencyMS = int(time.Since(start).Milliseconds())
		writeJSON(w, 200, out)
		return
	}
	cands := make([]ask.Topic, len(rows))
	for i, t := range rows {
		cands[i] = ask.Topic{Key: t.Key, Label: t.Label, MergedFrom: t.MergedFrom, Count: t.Count}
	}
	out.Status = "answered"
	out.Sources = append(out.Sources, trend)
	out.Numbers = append(out.Numbers, askNumber{Label: "Conversations with a contact reason", Value: f(float64(convs)), Unit: "count", Source: "topics"})
	if m, ok := ask.Best(q, cands); ok {
		var row store.TopicRow
		for _, t := range rows {
			if t.Key == m.Topic.Key {
				row = t
			}
		}
		keys := append([]string{row.Key}, row.MergedFrom...)
		d, err := s.Store.TopicConversations(r.Context(), tid, keys, p.From, p.To, 5)
		if err != nil {
			s.fail(w, err)
			return
		}
		out.Mode, out.Topic, out.Detail = "topic", &row, &d
		out.Sources = append(out.Sources, askSource{ID: "conversations", Kind: "topic_conversations",
			Label:  fmt.Sprintf("%d conversations about %s, %s", d.Conversations, row.Label, p.Label),
			Detail: "Conversations whose contact reason is " + row.Label + " (or a topic merged into it). Unhappy: the customer's mood at the end was -0.25 or lower; resolved: the call summary's outcome is resolved; customers: distinct known callers.",
			Query:  map[string]any{"endpoint": "GET insights/topics/{key}/conversations", "key": row.Key, "from": p.From, "to": p.To}})
		out.Numbers = append(out.Numbers,
			askNumber{Label: row.Label + " conversations", Value: f(float64(row.Count)), Unit: "count", Source: "topics"},
			askNumber{Label: "Share of all conversations", Value: row.SharePct, Unit: "percent", Source: "topics"})
		if compare {
			out.Numbers = append(out.Numbers, askNumber{Label: "Previous period", Value: f(float64(row.Previous)), Unit: "count", Source: "topics"},
				askNumber{Label: "Change", Value: row.ChangePct, Unit: "percent", Source: "topics"})
		}
		neg, res := pct(d.Negative, d.WithSentiment), pct(d.Resolved, d.WithSummary)
		out.Numbers = append(out.Numbers,
			askNumber{Label: "Customers unhappy at the end", Value: neg, Unit: "percent", Source: "conversations"},
			askNumber{Label: "Resolved", Value: res, Unit: "percent", Source: "conversations"},
			askNumber{Label: "Customers", Value: f(float64(d.Customers)), Unit: "count", Source: "conversations"})
		out.Narrative = topicNarrative(row, d, convs, compare, p.Label, neg, res)
		out.NextStep = topicStep(row, d, neg, p)
	} else {
		out.Mode = "movers"
		top := append([]store.TopicRow(nil), rows...)
		sort.SliceStable(top, func(i, j int) bool { return top[i].Count > top[j].Count })
		if len(top) > 5 {
			top = top[:5]
		}
		var rising []store.TopicRow
		for _, t := range rows {
			if (t.Signal == "rising" || t.Signal == "new_spike") && t.ChangePct != nil {
				rising = append(rising, t)
			}
		}
		sort.SliceStable(rising, func(i, j int) bool { return *rising[i].ChangePct > *rising[j].ChangePct })
		if len(rising) > 3 {
			rising = rising[:3]
		}
		out.Top, out.Rising = top, rising
		for _, t := range top {
			out.Numbers = append(out.Numbers, askNumber{Label: t.Label, Value: f(float64(t.Count)), Unit: "count", Source: "topics"})
		}
		for _, t := range rising {
			out.Numbers = append(out.Numbers, askNumber{Label: t.Label + " change", Value: t.ChangePct, Unit: "percent", Source: "topics"})
		}
		out.Narrative = moversNarrative(top, rising, convs, compare, p.Label, m, q)
		if len(rising) > 0 {
			d, err := s.Store.TopicConversations(r.Context(), tid, append([]string{rising[0].Key}, rising[0].MergedFrom...), p.From, p.To, 0)
			if err != nil {
				s.fail(w, err)
				return
			}
			out.NextStep = topicStep(rising[0], d, pct(d.Negative, d.WithSentiment), p)
		}
	}
	out.LatencyMS = int(time.Since(start).Milliseconds())
	writeJSON(w, 200, out)
}

// topicConversations lists a topic's conversations in a period: the "open" of an answer's source.
func (s *Server) topicConversations(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	tid, key := r.PathValue("tenant_id"), store.FoldTopic(r.PathValue("key"))
	if key == "" {
		problem(w, 422, "invalid", "A topic is needed", "")
		return
	}
	rows, _, _, _, err := s.topicRows(r.Context(), tid, from, to, "")
	if err != nil {
		s.fail(w, err)
		return
	}
	keys := []string{key}
	for _, t := range rows {
		if t.Key == key {
			keys = append(keys, t.MergedFrom...)
		}
	}
	d, err := s.Store.TopicConversations(r.Context(), tid, keys, from, to, 200)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"key": key, "from": from, "to": to, "detail": d})
}

// topicAudience lists the customers behind a topic in a period who can be called (P4-15: a campaign from an
// insight). Supervisors and admins only: it returns phone numbers.
func (s *Server) topicAudience(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	tid, key := r.PathValue("tenant_id"), store.FoldTopic(r.PathValue("key"))
	if key == "" {
		problem(w, 422, "invalid", "A topic is needed", "")
		return
	}
	lim := 5000
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 50000 {
			problem(w, 400, "invalid", "limit: 1-50000", "")
			return
		}
		lim = n
	}
	rows, _, _, _, err := s.topicRows(r.Context(), tid, from, to, "")
	if err != nil {
		s.fail(w, err)
		return
	}
	keys, label := []string{key}, key
	for _, t := range rows {
		if t.Key == key {
			keys = append(keys, t.MergedFrom...)
			label = t.Label
		}
	}
	total, items, err := s.Store.TopicAudience(r.Context(), tid, keys, from, to, lim)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"key": key, "label": label, "from": from, "to": to, "customers": total,
		"truncated": total > len(items), "items": items})
}

func f(v float64) *float64 { return &v }

func pct(n, of int) *float64 {
	if of == 0 {
		return nil
	}
	v := math.Round(float64(n)*1000/float64(of)) / 10
	return &v
}

func pctText(v *float64) string { return fmt.Sprintf("%.1f%%", *v) }

func topicNarrative(t store.TopicRow, d store.TopicDetail, convs int, compare bool, period string, neg, res *float64) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s was the reason for %d conversations in %s", t.Label, t.Count, period)
	if t.SharePct != nil {
		fmt.Fprintf(&b, " (%s of %d)", pctText(t.SharePct), convs)
	}
	switch {
	case !compare:
		b.WriteString(". There is not enough history to compare with the period before.")
	case t.ChangePct == nil:
		fmt.Fprintf(&b, ", new this period (none in the period before).")
	case *t.ChangePct > 0:
		fmt.Fprintf(&b, ", up %s on the period before (%d).", pctText(t.ChangePct), t.Previous)
	case *t.ChangePct < 0:
		fmt.Fprintf(&b, ", down %.1f%% on the period before (%d).", -*t.ChangePct, t.Previous)
	default:
		fmt.Fprintf(&b, ", the same as the period before (%d).", t.Previous)
	}
	switch t.Signal {
	case "new_spike":
		b.WriteString(" A sudden spike was flagged.")
	case "rising":
		b.WriteString(" It is rising.")
	case "opportunity":
		b.WriteString(" It is marked as a sales opportunity.")
	}
	if neg != nil {
		fmt.Fprintf(&b, " %s of these customers ended the call unhappy", pctText(neg))
		if res != nil {
			fmt.Fprintf(&b, " and %s were resolved", pctText(res))
		}
		b.WriteString(".")
	} else if res != nil {
		fmt.Fprintf(&b, " %s were resolved.", pctText(res))
	}
	if d.TopQueue != nil {
		fmt.Fprintf(&b, " Most came in on %s (%d).", d.TopQueue.Name, d.TopQueue.Conversations)
	}
	if n := len(d.Examples); n > 0 {
		fmt.Fprintf(&b, " %d example conversations are below.", n)
	}
	return b.String()
}

func moversNarrative(top, rising []store.TopicRow, convs int, compare bool, period string, near ask.Match, q string) string {
	var b strings.Builder
	if near.Overlap > 0 {
		fmt.Fprintf(&b, "No contact reason matches the question closely (nearest: %s), so here is what drove calls. ", near.Topic.Label)
	}
	fmt.Fprintf(&b, "%d conversations had a contact reason in %s.", convs, period)
	if len(top) > 0 {
		parts := make([]string, len(top))
		for i, t := range top {
			parts[i] = fmt.Sprintf("%s (%d)", t.Label, t.Count)
		}
		fmt.Fprintf(&b, " The top reasons were %s.", strings.Join(parts, ", "))
	}
	switch {
	case !compare:
		b.WriteString(" There is not enough history to say what is rising.")
	case len(rising) == 0:
		b.WriteString(" No reason rose by 20% or more against the period before.")
	default:
		parts := make([]string, len(rising))
		for i, t := range rising {
			parts[i] = fmt.Sprintf("%s (up %s to %d)", t.Label, pctText(t.ChangePct), t.Count)
		}
		fmt.Fprintf(&b, " Rising most: %s.", strings.Join(parts, ", "))
	}
	return b.String()
}

// topicStep suggests a follow-up campaign to the customers of a topic that is rising, spiking, an
// opportunity, or leaves many customers unhappy.
func topicStep(t store.TopicRow, d store.TopicDetail, neg *float64, p ask.Period) *askNextStep {
	// The audience is the customers with a phone number (P4-15): the campaign wizard loads the same list
	// (insights/topics/{key}/audience with this period), so its count matches this one.
	if d.Callable == 0 {
		return nil
	}
	aud := map[string]any{"topic": t.Key, "label": t.Label, "from": p.From, "to": p.To, "customers": d.Callable}
	switch {
	case t.Signal == "opportunity":
		return &askNextStep{Kind: "campaign", Title: fmt.Sprintf("Offer %s to the %d customers who asked about it", t.Label, d.Callable),
			Reason: t.Label + " is marked as a sales opportunity.", Audience: aud}
	case t.Signal == "rising" || t.Signal == "new_spike":
		return &askNextStep{Kind: "campaign", Title: fmt.Sprintf("Follow up with the %d customers who called about %s", d.Callable, t.Label),
			Reason: t.Label + " is rising; a proactive message can answer the next callers before they call.", Audience: aud}
	case neg != nil && *neg >= 40:
		return &askNextStep{Kind: "campaign", Title: fmt.Sprintf("Follow up with the %d customers who called about %s", d.Callable, t.Label),
			Reason: pctText(neg) + " of them ended the call unhappy.", Audience: aud}
	}
	return nil
}
