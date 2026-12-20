// Package ask reads "why" questions for Ask your contact center (build plan P2-16): which topic a question
// is about, and which period it names. It is plain text matching against the company's own topic list (no
// model call), so the same question always finds the same topic and the answer's numbers come from queries.
package ask

import (
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"sort"
	"strings"
	"time"
	"unicode"
)

// Topic is a candidate: a topic row's key, label and the keys merged into it.
type Topic struct {
	Key        string
	Label      string
	MergedFrom []string
	Count      int
}

// Match is the topic a question is about, with how well it matched.
type Match struct {
	Topic   Topic
	Score   float64 // share of the topic's words found in the question
	Overlap int     // words in common
}

// Words a question uses around a topic without naming it.
var stop = func() map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(`a an the and or of on in at for to from by per with over about into than then
		is are was were be been being do does did has have had will would can could should
		what whats which who why how when where there here this that these those it its they them their our we us you your my me i
		so as not no more most less many much very too also just only any some all every each other
		customer customers caller callers people person client clients user users business businesses
		call calls calling called contact contacts contacting conversation conversations ask asking asked
		say saying said tell telling want wants need needs help get getting got go going come coming came
		increase increasing increased rise rising rose up down drive driving drove behind reason reasons cause causes
		complain complaining complaint complaints unhappy happy issue issues problem problems question questions
		top main biggest common often lately recently today yesterday week weeks month months year day days
		last past previous this next period hour hours`) {
		m[w] = true
	}
	// "hour" and "hours" stay meaningful in topic names ("opening hours"); see wordsOf.
	delete(m, "hour")
	delete(m, "hours")
	for _, w := range []string{"لماذا", "ليش", "ما", "ماذا", "سبب", "أسباب", "اسباب", "زيادة", "يتصل", "يتصلون", "العملاء", "عملاء",
		"المكالمات", "مكالمات", "بخصوص", "حول", "عن", "في", "من", "على", "هذا", "هذه", "الشهر", "الأسبوع", "اليوم", "هل"} {
		m[kbtext.Normalize(w)] = true
	}
	return m
}()

// Arabic keys are kept in their normalised form (kbtext.Normalize, P5-10) so every spelling finds them.
func init() {
	for k, v := range synonyms {
		if n := kbtext.Normalize(k); n != k {
			synonyms[n] = v
		}
	}
}

// Synonyms bring common wording onto the words topics use.
var synonyms = map[string]string{
	"late": "delay", "delayed": "delay", "delays": "delay", "lateness": "delay",
	"refunds": "refund", "refunded": "refund", "money back": "refund",
	"returns": "return", "returning": "return", "returned": "return",
	"login": "access", "log-in": "access", "password": "access", "signin": "access", "locked": "access",
	"broken": "damaged", "damage": "damaged",
	"bill": "invoice", "receipt": "invoice",
	"installments": "installment", "instalment": "installment", "instalments": "installment",
	"orders": "order", "parcel": "order", "package": "order",
	"تأخير": "delay", "تاخير": "delay", "متأخر": "delay", "توصيل": "delivery", "شحن": "delivery",
	"استرداد": "refund", "استرجاع": "refund", "ضمان": "warranty", "إرجاع": "return", "ارجاع": "return",
	"فاتورة": "invoice", "دفع": "payment", "تقسيط": "installment", "حساب": "account", "دخول": "access",
}

// stem folds a word: normalised (kbtext.Normalize), Arabic article off, simple English plural and tense
// endings off.
func stem(w string) string {
	w = kbtext.Normalize(w)
	for _, p := range []string{"وال", "بال", "لل", "ال"} {
		if strings.HasPrefix(w, p) && len([]rune(w)) > len([]rune(p))+2 {
			w = strings.TrimPrefix(w, p)
			break
		}
	}
	if s, ok := synonyms[w]; ok {
		return s
	}
	if !isLatin(w) {
		return w
	}
	switch {
	case strings.HasSuffix(w, "ies") && len(w) > 4:
		return w[:len(w)-3] + "y"
	case strings.HasSuffix(w, "ing") && len(w) > 5:
		return w[:len(w)-3]
	case strings.HasSuffix(w, "ed") && len(w) > 4:
		return w[:len(w)-2]
	case strings.HasSuffix(w, "es") && len(w) > 4 && strings.ContainsAny(w[len(w)-3:len(w)-2], "sxz"):
		return w[:len(w)-2]
	case strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss") && len(w) > 3:
		return w[:len(w)-1]
	}
	return w
}

func isLatin(w string) bool {
	for _, r := range w {
		if r > unicode.MaxLatin1 {
			return false
		}
	}
	return true
}

// wordsOf splits text into folded content words.
func wordsOf(s string) []string {
	s = kbtext.Normalize(s)
	s = strings.ReplaceAll(s, "money back", "refund")
	fields := strings.FieldsFunc(s, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	var out []string
	for _, f := range fields {
		if stop[f] {
			continue
		}
		w := stem(f)
		if stop[w] || len([]rune(w)) < 2 {
			continue
		}
		out = append(out, w)
	}
	return out
}

// Best finds the topic a question is about: the most of the topic's words in the question, then the most
// words in common, then the larger topic. ok is false when no topic shares a word, or the best shares less
// than half of its words.
func Best(question string, topics []Topic) (Match, bool) {
	q := map[string]bool{}
	for _, w := range wordsOf(question) {
		q[w] = true
	}
	var all []Match
	for _, t := range topics {
		best := Match{Topic: t}
		for _, name := range append([]string{t.Label, t.Key}, t.MergedFrom...) {
			ws := uniq(wordsOf(name))
			if len(ws) == 0 {
				continue
			}
			n := 0
			for _, w := range ws {
				if q[w] {
					n++
				}
			}
			score := float64(n) / float64(len(ws))
			if score > best.Score || score == best.Score && n > best.Overlap {
				best.Score, best.Overlap = score, n
			}
		}
		if best.Overlap > 0 {
			all = append(all, best)
		}
	}
	if len(all) == 0 {
		return Match{}, false
	}
	sort.SliceStable(all, func(i, j int) bool {
		a, b := all[i], all[j]
		if a.Score != b.Score {
			return a.Score > b.Score
		}
		if a.Overlap != b.Overlap {
			return a.Overlap > b.Overlap
		}
		return a.Topic.Count > b.Topic.Count
	})
	if all[0].Score < 0.5 {
		return all[0], false
	}
	return all[0], true
}

func uniq(xs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, x := range xs {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

// Period is a resolved period: [From, To) and how to say it.
type Period struct {
	From, To time.Time
	Label    string
}

// PeriodOf reads the period a question names, in loc; the last 30 days when it names none. Weeks start on
// Monday.
func PeriodOf(question string, now time.Time, loc *time.Location) Period {
	q := " " + strings.ToLower(question) + " "
	now = now.In(loc)
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	week := day.AddDate(0, 0, -((int(day.Weekday()) + 6) % 7))
	month := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, loc)
	has := func(ps ...string) bool {
		for _, p := range ps {
			if strings.Contains(q, p) {
				return true
			}
		}
		return false
	}
	switch {
	case has("last 90 days", "past 90 days", "last 3 months", "last three months", "last quarter"):
		return Period{day.AddDate(0, 0, -90), day, "the last 90 days"}
	case has("last 7 days", "past 7 days", "past week"):
		return Period{day.AddDate(0, 0, -7), day, "the last 7 days"}
	case has("last 30 days", "past 30 days"):
		return Period{day.AddDate(0, 0, -30), day, "the last 30 days"}
	case has("last week", "previous week", "الأسبوع الماضي", "الاسبوع الماضي"):
		return Period{week.AddDate(0, 0, -7), week, "last week"}
	case has("this week", "هذا الأسبوع", "هذا الاسبوع"):
		return Period{week, now, "this week"}
	case has("last month", "previous month", "الشهر الماضي"):
		return Period{month.AddDate(0, -1, 0), month, "last month"}
	case has("this month", "هذا الشهر"):
		return Period{month, now, "this month"}
	case has("yesterday", "أمس", "امس"):
		return Period{day.AddDate(0, 0, -1), day, "yesterday"}
	case has(" today", "اليوم"):
		return Period{day, now, "today"}
	}
	return Period{day.AddDate(0, 0, -30), day, "the last 30 days"}
}
