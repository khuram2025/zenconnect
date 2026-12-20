package nlq

import (
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// Rules is the built-in planner for common questions (build plan P2-16). It maps phrases onto catalog
// names with fixed tables (English and the most common Arabic wording) and never guesses: when a question
// has no metric it knows, asks "why", or the spec does not compile, it answers nothing and the model takes
// the question. A rules answer costs no model call, gives the same query every time, and works with the AI
// gateway off or on a mock provider.

// metricRule maps a phrase onto metrics. Rules are tried in order; a matched phrase is removed from the text,
// so "abandon rate" is not also read as "abandoned".
type metricRule struct {
	re      *regexp.Regexp
	metrics []string
	// queue: the metric needs a queue context when the question names one, else calls is used instead.
	alt []string
}

func rx(s string) *regexp.Regexp { return regexp.MustCompile(`(?:^|\s)(?:` + s + `)(?:\s|$)`) }

var metricRules = []metricRule{
	{re: rx(`(?:calls? )?answered (?:outside|after) (?:office |business |working |opening )?hours|after[ -]hours? calls? (?:were |we )?answered`),
		metrics: []string{"calls_answered_outside_hours"}},
	{re: rx(`(?:calls? )?(?:outside|after) (?:office |business |working |opening )?hours|after[ -]hours? calls?`), metrics: []string{"calls_outside_hours"}},
	{re: rx(`first[ -]?contact resolution|fcr`), metrics: []string{"fcr_rate_pct"}},
	{re: rx(`resolved by (?:the )?ai|ai resolved`), metrics: []string{"resolved_by_ai"}},
	{re: rx(`resolved by (?:the )?agents?|resolved by people`), metrics: []string{"resolved_by_agent"}},
	{re: rx(`ai resolution rate`), metrics: []string{"ai_resolution_rate_pct"}},
	{re: rx(`resolution rate`), metrics: []string{"conversation_resolution_rate_pct"}},
	{re: rx(`survey response rate|response rate`), metrics: []string{"survey_response_rate_pct"}},
	{re: rx(`(?:share|percentage|percent|%) of satisfied(?: customers)?|satisfied customers|satisfied %`), metrics: []string{"survey_satisfied_pct"}},
	{re: rx(`surveys? (?:were )?sent|surveys sent`), metrics: []string{"surveys_sent"}},
	{re: rx(`surveys? (?:were )?answered|survey answers`), metrics: []string{"surveys_answered"}},
	{re: rx(`surveys? (?:were )?declined`), metrics: []string{"surveys_declined"}},
	{re: rx(`csat|customer satisfaction|satisfaction score|رضا العملاء`), metrics: []string{"csat_avg"}},
	{re: rx(`wrap[ -]?ups? (?:were )?edited|edited wrap[ -]?ups?`), metrics: []string{"wrapups_edited"}},
	{re: rx(`wrap[ -]?ups? (?:were )?confirmed`), metrics: []string{"wrapups_confirmed"}},
	{re: rx(`wrap[ -]?ups? (?:were )?drafted`), metrics: []string{"wrapups_drafted"}},
	{re: rx(`quality pass rate|qa pass rate|pass rate`), metrics: []string{"quality_pass_rate_pct"}},
	{re: rx(`auto[ -]?fails?`), metrics: []string{"quality_auto_fails"}},
	{re: rx(`(?:average |avg )?quality score|qa score`), metrics: []string{"avg_quality_score_pct"}},
	{re: rx(`negative sentiment`), metrics: []string{"negative_sentiment_pct"}},
	{re: rx(`(?:qa )?evaluations`), metrics: []string{"evaluations"}},
	{re: rx(`containment(?: rate)?|without (?:a )?(?:human|person|agent)`), metrics: []string{"containment_rate_pct"}},
	{re: rx(`hand ?off rate|handover rate`), metrics: []string{"handoff_rate_pct"}},
	{re: rx(`hand(?:ed)? (?:calls )?(?:over|off)|handoffs?|handovers?`), metrics: []string{"ai_handoffs"}},
	{re: rx(`(?:average |avg )?ai session (?:length|duration)`), metrics: []string{"ai_avg_duration_seconds"}},
	{re: rx(`ai sessions?|ai calls`), metrics: []string{"ai_sessions"}},
	{re: rx(`service level|sla|مستوى الخدمة`), metrics: []string{"service_level_pct"}},
	{re: rx(`abandon(?:ment)? rate|نسبة (?:المكالمات )?المتروكة`), metrics: []string{"abandon_rate_pct"}},
	{re: rx(`offer answer rate`), metrics: []string{"offer_answer_rate_pct"}},
	{re: rx(`answer rate`), metrics: []string{"answer_rate_pct"}, alt: []string{"call_answer_rate_pct"}},
	{re: rx(`short abandons?|short abandoned`), metrics: []string{"short_abandoned"}},
	{re: rx(`average speed of answer|speed of answer|asa`), metrics: []string{"asa_seconds"}},
	{re: rx(`(?:wait(?:ed)?|waiting) before hanging up|time to abandon`), metrics: []string{"avg_abandon_wait_seconds"}},
	{re: rx(`longest wait|max(?:imum)? wait`), metrics: []string{"max_wait_seconds"}},
	{re: rx(`total wait(?:ing)? time`), metrics: []string{"total_wait_seconds"}},
	{re: rx(`after[ -]call work|acw`), metrics: []string{"avg_acw_seconds"}},
	{re: rx(`(?:average )?handle time|aht|handling time`), metrics: []string{"aht_seconds"}},
	{re: rx(`(?:average )?talk time`), metrics: []string{"avg_talk_seconds"}, alt: []string{"avg_call_talk_seconds"}},
	{re: rx(`(?:average )?call duration|(?:average )?call length`), metrics: []string{"avg_call_duration_seconds"}},
	{re: rx(`longest call`), metrics: []string{"max_call_talk_seconds"}},
	{re: rx(`(?:total )?(?:inbound |outbound )?call minutes`), metrics: []string{"total_call_minutes"}},
	{re: rx(`recorded calls?`), metrics: []string{"calls_recorded"}},
	{re: rx(`logged[ -]in time|logged in`), metrics: []string{"logged_in_seconds"}},
	{re: rx(`occupancy`), metrics: []string{"occupancy_pct"}},
	{re: rx(`utili[sz]ation`), metrics: []string{"utilization_pct"}},
	{re: rx(`(?:time )?(?:spend |spent )?away|away time`), metrics: []string{"away_seconds"}},
	{re: rx(`missed (?:the most )?offer(?:ed|s)?(?: calls)?|missed offers?`), metrics: []string{"offers_missed"}},
	{re: rx(`missed (?:inbound )?calls|unanswered inbound`), metrics: []string{"calls_missed"}},
	{re: rx(`overflow(?:ed|s)?`), metrics: []string{"overflowed"}},
	{re: rx(`abandon(?:ed|s)?|متروكة|المتروكة`), metrics: []string{"abandoned"}},
	{re: rx(`calls? (?:did we make )?outbound|outbound calls|made outbound`), metrics: []string{"calls_outbound"}},
	{re: rx(`handled|handle`), metrics: []string{"handled"}},
	{re: rx(`offered(?: and answered)?`), metrics: []string{"offered"}},
	{re: rx(`answered|answer`), metrics: []string{"answered"}, alt: []string{"calls_answered"}},
	{re: rx(`conversations`), metrics: []string{"conversations"}},
	{re: rx(`contacts|calls|busiest|المكالمات|مكالمات`), metrics: []string{"offered"}, alt: []string{"calls"}},
}

// dimRule maps a grouping phrase onto a dimension.
type dimRule struct {
	re  *regexp.Regexp
	dim string
}

var dimRules = []dimRule{
	{rx(`(?:per|every|each|by) 15 minutes|15[ -]minute`), "interval_15m"},
	{rx(`hour of (?:the )?day|busiest hour|what time of day|when are we busiest`), "hour_of_day"},
	{rx(`day of (?:the )?week|which day|weekday`), "day_of_week"},
	{rx(`by hour|per hour|each hour|hourly`), "hour"},
	{rx(`by day|per day|each day|daily`), "day"},
	{rx(`by week|per week|each week|weekly`), "week"},
	{rx(`by month|per month|each month|monthly`), "month"},
	{rx(`(?:by|per|each|which|every) (?:ai agents?|bots?)`), "ai_agent"},
	{rx(`(?:by|per|each|which|every) queues?|queues?\?|on each queue|for each queue`), "queue"},
	{rx(`(?:by|per|each|which|every) agents?|who (?:missed|handled|answered|had)|each agent`), "agent"},
	{rx(`(?:by|per) channel`), "channel"},
	{rx(`(?:by|per) language`), "language"},
	{rx(`(?:by|per) direction`), "direction"},
	{rx(`(?:by|per) (?:office|business|opening) hours|(?:in|inside) (?:or|and|vs) outside (?:office |business |opening )?hours`), "office_hours"},
}

var (
	reWhy       = regexp.MustCompile(`(?:^|\s)(?:why|cause|causes|causing|driving|behind|the reasons?|reasons? for)(?:\s|$)|لماذا|ليش|سبب|أسباب|اسباب`)
	reHandoff   = regexp.MustCompile(`(?:hand|handed) (?:calls |them |it )?(?:over|off)|handoffs?|handovers?`)
	reCompare   = regexp.MustCompile(`compared? (?:to|with)|\bvs\b|versus|previous period|get (?:worse|better)|got (?:worse|better)|(?:go|went) (?:up|down)|than last`)
	reMost      = regexp.MustCompile(`(?:^|\s)(?:most|highest|top|best|busiest|longest)(?:\s|$)`)
	reLeast     = regexp.MustCompile(`(?:^|\s)(?:least|lowest|fewest|worst|shortest)(?:\s|$)`)
	reBetween   = regexp.MustCompile(`between (\d{1,2}) and (\d{1,2}) (` + monthAlt + `) (\d{4})`)
	reISORange  = regexp.MustCompile(`(\d{4}-\d{2}-\d{2}) (?:to|and|-|until) (\d{4}-\d{2}-\d{2})`)
	reOnDate    = regexp.MustCompile(`(?:on )?(\d{1,2}) (` + monthAlt + `) (\d{4})`)
	rePassiveBy = regexp.MustCompile(`[a-z]ed by agents?\s*$`)
	reExtension = regexp.MustCompile(`(?:agent|extension|ext) (\d{2,6})`)
)

const monthAlt = `january|february|march|april|may|june|july|august|september|october|november|december`

var periodRules = []struct {
	re     *regexp.Regexp
	preset string
}{
	{rx(`last 12 months|past 12 months|past year`), "last_12_months"},
	{rx(`last 6 months|past 6 months|six months`), "last_6_months"},
	{rx(`last 90 days|past 90 days|last 3 months|last quarter`), "last_90_days"},
	{rx(`last 30 days|past 30 days|last month's 30 days`), "last_30_days"},
	{rx(`last 7 days|past 7 days|past week`), "last_7_days"},
	{rx(`last week|previous week|الأسبوع الماضي|الاسبوع الماضي`), "last_week"},
	{rx(`this week|الأسبوع|الاسبوع`), "this_week"},
	{rx(`last month|previous month|الشهر الماضي`), "last_month"},
	{rx(`this month|هذا الشهر`), "this_month"},
	{rx(`last year|previous year`), "last_year"},
	{rx(`this year`), "this_year"},
	{rx(`yesterday|أمس|امس`), "yesterday"},
	{rx(`today|اليوم`), "today"},
}

// channel and direction words become filters.
var valueRules = []struct {
	re        *regexp.Regexp
	dimension string
	value     string
}{
	{rx(`whatsapp`), "channel", "whatsapp"},
	{rx(`web ?chat|chats`), "channel", "chat"},
	{rx(`emails?`), "channel", "email"},
	{rx(`inbound`), "direction", "inbound"},
	{rx(`arabic`), "language", "ar"},
	{rx(`english`), "language", "en"},
}

// normalize lower-cases, turns punctuation into spaces (keeping hyphens inside words, % and digits) and
// collapses spaces. Arabic letters are kept.
func normalize(q string) string {
	q = strings.ToLower(q)
	var b strings.Builder
	for _, r := range q {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r) || r == '%' || r == '-' || r == '\'':
			b.WriteRune(r)
		default:
			b.WriteRune(' ')
		}
	}
	return " " + strings.Join(strings.Fields(b.String()), " ") + " "
}

// RulesPlan turns a question into a spec with the built-in rules. ok is false when the rules do not cover
// the question; the caller then asks the model. queues and agents are the tenant's (store.Entities).
func RulesPlan(question string, now time.Time, queues, agents []store.Entity) (semantic.Spec, bool) {
	q := normalize(question)
	var spec semantic.Spec
	if reWhy.MatchString(q) && !reHandoff.MatchString(q) {
		return spec, false // "why" questions go to the model (or to the topics answer in web-admin)
	}
	rest := q

	// Filters on named queues and agents first, so their names are not read as metrics ("sales").
	var queueHit, agentHit bool
	for _, e := range sortedByLen(queues) {
		for _, name := range []string{strings.ToLower(e.Label), strings.ReplaceAll(strings.ToLower(e.Name), "_", " "), strings.ToLower(e.Name)} {
			if name == "" {
				continue
			}
			pat := rx(regexp.QuoteMeta(name) + `(?: queue| line| desk)?`)
			if loc := pat.FindStringIndex(rest); loc != nil {
				spec.Filters = append(spec.Filters, semantic.Filter{Dimension: "queue", Values: []string{e.Name}})
				rest = rest[:loc[0]] + " " + rest[loc[1]:]
				queueHit = true
				break
			}
		}
	}
	if m := reExtension.FindStringSubmatch(rest); m != nil {
		spec.Filters = append(spec.Filters, semantic.Filter{Dimension: "agent", Values: []string{m[1]}})
		rest = strings.Replace(rest, m[0], " ", 1)
		agentHit = true
	}
	for _, e := range agents {
		name := strings.ToLower(strings.TrimSpace(e.Label))
		if name == "" || e.Name == "" || len([]rune(name)) < 4 {
			continue
		}
		if loc := rx(regexp.QuoteMeta(name)).FindStringIndex(rest); loc != nil {
			spec.Filters = append(spec.Filters, semantic.Filter{Dimension: "agent", Values: []string{e.Name}})
			rest = rest[:loc[0]] + " " + rest[loc[1]:]
			agentHit = true
			break
		}
	}

	// Period.
	switch {
	case reBetween.MatchString(rest):
		m := reBetween.FindStringSubmatch(rest)
		from, err1 := date(m[4], m[3], m[1])
		to, err2 := date(m[4], m[3], m[2])
		if err1 != nil || err2 != nil {
			return spec, false
		}
		spec.Period = semantic.Period{From: from, To: to}
		rest = strings.Replace(rest, m[0], " ", 1)
	case reISORange.MatchString(rest):
		m := reISORange.FindStringSubmatch(rest)
		spec.Period = semantic.Period{From: m[1], To: m[2]}
		rest = strings.Replace(rest, m[0], " ", 1)
	case reOnDate.MatchString(rest):
		m := reOnDate.FindStringSubmatch(rest)
		d, err := date(m[3], m[2], m[1])
		if err != nil {
			return spec, false
		}
		spec.Period = semantic.Period{From: d, To: d}
		rest = strings.Replace(rest, m[0], " ", 1)
	default:
		// The period named first wins ("this week compared to last week" is about this week).
		best, bestLoc := "", []int(nil)
		for _, p := range periodRules {
			if loc := p.re.FindStringIndex(rest); loc != nil && (bestLoc == nil || loc[0] < bestLoc[0] ||
				loc[0] == bestLoc[0] && loc[1] > bestLoc[1]) {
				best, bestLoc = p.preset, loc
			}
		}
		if bestLoc != nil {
			spec.Period = semantic.Period{Preset: best}
			rest = rest[:bestLoc[0]] + " " + rest[bestLoc[1]:]
		}
	}
	if spec.Period.Preset == "" && spec.Period.From == "" {
		spec.Period = semantic.Period{Preset: "last_30_days"}
	}

	// Dimensions (before metrics: "which day" is a grouping, "busiest hour" too).
	seen := map[string]bool{}
	for _, d := range dimRules {
		if loc := d.re.FindStringIndex(rest); loc != nil && !seen[d.dim] {
			if d.dim == "agent" && agentHit || d.dim == "queue" && queueHit {
				continue
			}
			if d.dim == "agent" && rePassiveBy.MatchString(rest[:loc[1]]) {
				continue // "edited by agents" says who did it, not how to group
			}
			spec.Dimensions = append(spec.Dimensions, d.dim)
			seen[d.dim] = true
			if d.dim != "agent" && d.dim != "queue" {
				rest = d.re.ReplaceAllString(rest, " ")
				rest = " " + strings.Join(strings.Fields(rest), " ") + " "
			}
		}
	}
	// "by reason" depends on what is measured.
	byReason := rx(`by reason|which reasons?|for what reason|reasons?`).MatchString(rest)

	// Metrics.
	offeredWord := rx(`offered`).MatchString(rest)
	queueContext := queueHit || agentHit || seen["queue"] || seen["agent"] || seen["interval_15m"] || strings.Contains(rest, " queue")
	for _, m := range metricRules {
		loc := m.re.FindStringIndex(rest)
		if loc == nil {
			continue
		}
		ms := m.metrics
		if len(m.alt) > 0 && !queueContext {
			ms = m.alt
		}
		for _, x := range ms {
			if !contains(spec.Metrics, x) {
				spec.Metrics = append(spec.Metrics, x)
			}
		}
		if strings.Contains(rest[loc[0]:loc[1]], "offered and answered") && !contains(spec.Metrics, "answered") {
			spec.Metrics = append(spec.Metrics, "answered")
		}
		rest = rest[:loc[0]] + " " + rest[loc[1]:]
		if len(spec.Metrics) >= 3 {
			break
		}
	}
	if len(spec.Metrics) == 0 {
		return spec, false
	}
	// A generic count next to a more specific metric is noise ("calls ... abandoned").
	if len(spec.Metrics) > 1 {
		kept := dropGeneric(spec.Metrics)
		if contains(spec.Metrics, "offered") && !contains(kept, "offered") && offeredWord {
			return spec, false // "answer rate ... for offered calls": two readings, let the model choose
		}
		spec.Metrics = kept
	}
	if byReason {
		switch {
		case contains(spec.Metrics, "away_seconds"):
			addDim(&spec, "away_reason")
		case contains(spec.Metrics, "ai_handoffs") || contains(spec.Metrics, "handoff_rate_pct"):
			addDim(&spec, "handoff_reason")
		}
	} else if contains(spec.Metrics, "ai_handoffs") && reWhy.MatchString(q) {
		addDim(&spec, "handoff_reason")
	}
	for _, v := range valueRules {
		if v.re.MatchString(rest) || (v.dimension == "direction" && v.re.MatchString(q)) {
			if seen[v.dimension] || (v.dimension == "language" && contains(spec.Dimensions, "language")) {
				continue
			}
			if v.dimension == "direction" && (directional[firstMetric(spec)] ||
				!contains(spec.Metrics, "total_call_minutes") && !strings.HasPrefix(firstMetric(spec), "calls")) {
				continue // "missed inbound calls" is already a metric
			}
			spec.Filters = append(spec.Filters, semantic.Filter{Dimension: v.dimension, Values: []string{v.value}})
		}
	}
	// Ranking.
	hasTime := false
	for _, d := range spec.Dimensions {
		if isTimeDim(d) {
			hasTime = true
		}
	}
	if len(spec.Dimensions) > 0 && !hasTime {
		if reMost.MatchString(q) {
			spec.Sort = []semantic.Sort{{Field: spec.Metrics[0], Desc: true}}
		} else if reLeast.MatchString(q) {
			spec.Sort = []semantic.Sort{{Field: spec.Metrics[0]}}
		}
	}
	if reCompare.MatchString(q) && !hasTime {
		spec.Compare = "previous_period"
	}
	// Answer only when every word is accounted for: a word the rules do not know ("error", "resolve",
	// "total", an AI agent's name) may change the meaning, so such questions go to the model.
	rest = reCompare.ReplaceAllString(rest, " ")
	for _, v := range valueRules {
		rest = v.re.ReplaceAllString(rest, " ")
	}
	for _, w := range strings.Fields(rest) {
		if !filler[w] {
			return spec, false
		}
	}
	return spec, true
}

// filler words carry no meaning for a report question.
var filler = func() map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(`a an the and or of on in at for to from by per with over during within across about
		is are was were be been being do does did done has have had will would can could should shall may might
		what what's whats which who whom whose how how's many much when where show me give get list tell see display
		our we us my i you your their they them it its this that these those there here so as than then
		number count amount share percentage percent rate all every each
		calls call contacts contact customers customer callers caller people agents agent queue queues line desk
		time times day days week weeks month months hours hour today yesterday period last past previous this so far
		most more less least highest lowest top best worst busiest
		did get got go went worse better up down compared vs versus before after
		please now just only also any some ? ! كم عدد ما هو هي في من على`) {
		m[w] = true
	}
	return m
}()

// directional metrics already say which way the call went.
var directional = map[string]bool{"calls_missed": true, "calls_inbound": true, "calls_outbound": true, "calls_internal": true,
	"inbound_answer_rate_pct": true, "calls_outside_hours": true, "calls_answered_outside_hours": true}

func isTimeDim(d string) bool {
	switch d {
	case "interval_15m", "hour", "day", "week", "month":
		return true
	}
	return false
}

func firstMetric(s semantic.Spec) string {
	if len(s.Metrics) == 0 {
		return ""
	}
	return s.Metrics[0]
}

func addDim(s *semantic.Spec, d string) {
	if !contains(s.Dimensions, d) {
		s.Dimensions = append(s.Dimensions, d)
	}
}

func dropGeneric(ms []string) []string {
	generic := map[string]bool{"offered": true, "calls": true, "handled": true, "conversations": true}
	var out []string
	for _, m := range ms {
		if !generic[m] {
			out = append(out, m)
		}
	}
	// "offered and answered" keeps both.
	if contains(ms, "offered") && contains(ms, "answered") && len(out) == 1 && out[0] == "answered" {
		return []string{"offered", "answered"}
	}
	if len(out) == 0 {
		return ms[:1]
	}
	return out
}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

func sortedByLen(es []store.Entity) []store.Entity {
	out := append([]store.Entity(nil), es...)
	sort.SliceStable(out, func(i, j int) bool { return len(out[i].Label) > len(out[j].Label) })
	return out
}

func date(year, month, day string) (string, error) {
	if month != "" {
		month = strings.ToUpper(month[:1]) + month[1:]
	}
	t, err := time.Parse("2 January 2006", day+" "+month+" "+year)
	if err != nil {
		return "", err
	}
	return t.Format("2006-01-02"), nil
}
