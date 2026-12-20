package store

import (
	"context"
	"errors"
	"math"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Topics and signals (build plan P2-14, migration 076).

// FoldTopic is a topic's key: lower case, single spaces, at most 60 characters. "Delivery Delay" from the
// model and "delivery delay" from rules are the same topic.
func FoldTopic(s string) string {
	s = strings.ToLower(strings.Join(strings.FieldsFunc(s, unicode.IsSpace), " "))
	if utf8.RuneCountInString(s) > 60 {
		s = strings.TrimSpace(string([]rune(s)[:60]))
	}
	return s
}

// ManagedTopic is an administrator's change to a topic. Topics nobody changed have no row.
type ManagedTopic struct {
	Key         string    `json:"key"`
	DisplayName *string   `json:"display_name"`
	Kind        string    `json:"kind"` // normal | opportunity
	MergedInto  *string   `json:"merged_into"`
	Hidden      bool      `json:"hidden"`
	UpdatedBy   *string   `json:"updated_by"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// RawTopicCount is a found topic's count in a period and in the period before it.
type RawTopicCount struct {
	Key   string
	Label string // the label it was found under most often
	Count int
	Prev  int
}

// TopicRow is a topic as the Call intelligence page shows it.
type TopicRow struct {
	Key        string   `json:"key"`
	Label      string   `json:"label"`
	Kind       string   `json:"kind"`
	Count      int      `json:"count"`
	SharePct   *float64 `json:"share_pct"`
	Previous   int      `json:"previous"`
	ChangePct  *float64 `json:"change_pct"` // null when the topic was not seen in the previous period
	Signal     string   `json:"signal"`     // new_spike | rising | falling | steady | opportunity
	MergedFrom []string `json:"merged_from"`
	SurgeAt    *string  `json:"surge_at"` // the latest hourly surge raised in the period, RFC 3339
}

// Period signal thresholds: a topic needs MinTopicCount in one of the two periods to be judged; below that
// it is steady (too few to call a trend).
const (
	MinTopicCount = 10
	RisingPct     = 20.0
	SpikePct      = 100.0
	SpikeMinCount = 20
)

// PeriodSignal judges a topic's count against the previous period.
func PeriodSignal(cur, prev int, kind string) (string, *float64) {
	var change *float64
	if prev > 0 {
		c := math.Round(1000*float64(cur-prev)/float64(prev)) / 10
		change = &c
	}
	switch {
	case kind == "opportunity" && cur > 0:
		return "opportunity", change
	case cur < MinTopicCount && prev < MinTopicCount:
		return "steady", change
	case cur >= SpikeMinCount && (prev < 5 || (change != nil && *change >= SpikePct)):
		return "new_spike", change
	case change != nil && *change >= RisingPct:
		return "rising", change
	case change != nil && *change <= -RisingPct:
		return "falling", change
	}
	return "steady", change
}

// titleCase is the label of a topic found only in lower case (rules use lower-case tracker names).
func titleCase(k string) string {
	if k == "" {
		return k
	}
	r := []rune(k)
	r[0] = unicode.ToUpper(r[0])
	return string(r)
}

// ApplyTopics folds found topics through the managed list: merged topics count under their target,
// hidden topics are left out (their keys returned), renamed topics show their new name. compare is false
// when the company has no data for the whole previous period: no change is shown and no trend is judged.
func ApplyTopics(raw []RawTopicCount, managed []ManagedTopic, conversations int, compare bool) ([]TopicRow, []string) {
	m := map[string]ManagedTopic{}
	for _, t := range managed {
		m[t.Key] = t
	}
	rows := map[string]*TopicRow{}
	best := map[string]int{} // the raw count behind a row's label
	hiddenSet := map[string]bool{}
	for _, r := range raw {
		target := r.Key
		if t, ok := m[r.Key]; ok && t.MergedInto != nil && *t.MergedInto != "" {
			target = *t.MergedInto
		}
		if t, ok := m[target]; ok && t.Hidden {
			hiddenSet[target] = true
			continue
		}
		row := rows[target]
		if row == nil {
			row = &TopicRow{Key: target, Kind: "normal", MergedFrom: []string{}}
			rows[target] = row
		}
		row.Count += r.Count
		row.Previous += r.Prev
		if target != r.Key {
			row.MergedFrom = append(row.MergedFrom, r.Key)
		}
		// Label: the target's own label when it was found itself, else the largest merged one.
		if r.Key == target || (best[target] >= 0 && r.Count+r.Prev > best[target]) {
			label := r.Label
			if label == strings.ToLower(label) {
				label = titleCase(label)
			}
			row.Label = label
			if r.Key == target {
				best[target] = -1 // fixed
			} else {
				best[target] = r.Count + r.Prev
			}
		}
	}
	out := make([]TopicRow, 0, len(rows))
	for k, row := range rows {
		if t, ok := m[k]; ok {
			if t.DisplayName != nil && *t.DisplayName != "" {
				row.Label = *t.DisplayName
			}
			if t.Kind != "" {
				row.Kind = t.Kind
			}
		}
		if row.Label == "" {
			row.Label = titleCase(k)
		}
		if conversations > 0 {
			s := math.Round(1000*float64(row.Count)/float64(conversations)) / 10
			row.SharePct = &s
		}
		if compare {
			row.Signal, row.ChangePct = PeriodSignal(row.Count, row.Previous, row.Kind)
		} else if row.Kind == "opportunity" && row.Count > 0 {
			row.Signal = "opportunity"
		} else {
			row.Signal = "steady"
		}
		sort.Strings(row.MergedFrom)
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Key < out[j].Key
	})
	hidden := make([]string, 0, len(hiddenSet))
	for k := range hiddenSet {
		hidden = append(hidden, k)
	}
	sort.Strings(hidden)
	return out, hidden
}

// foldSQL folds a topic label the way FoldTopic does (for counting in SQL).
const foldSQL = `left(lower(btrim(regexp_replace(x, '\s+', ' ', 'g'))), 60)`

// TopicCounts counts found topics per folded key in [from, to) and in the equally long period before,
// the conversations with insights in [from, to), and the company's first conversation (nil: none).
func (s *Store) TopicCounts(ctx context.Context, tid string, from, to time.Time, lang string) ([]RawTopicCount, int, *time.Time, error) {
	prevFrom := from.Add(-to.Sub(from))
	out := []RawTopicCount{}
	var convs int
	var first *time.Time
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH t AS (
			  SELECT `+foldSQL+` AS k, x AS label, c.started_at >= $2 AS cur
			    FROM insight_conversations c
			    JOIN insight_call_insights i ON i.conversation_id = c.id
			    CROSS JOIN LATERAL unnest(i.topics) x
			   WHERE c.started_at >= $1 AND c.started_at < $3 AND btrim(x) <> '' AND ($4::text = '' OR c.language = $4))
			SELECT k, mode() WITHIN GROUP (ORDER BY label), count(*) FILTER (WHERE cur), count(*) FILTER (WHERE NOT cur)
			  FROM t GROUP BY k`, prevFrom, from, to, lang)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (RawTopicCount, error) {
			var c RawTopicCount
			return c, r.Scan(&c.Key, &c.Label, &c.Count, &c.Prev)
		})
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT min(started_at) FROM insight_conversations`).Scan(&first); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT count(*) FROM insight_conversations c JOIN insight_call_insights i ON i.conversation_id = c.id
			 WHERE c.started_at >= $1 AND c.started_at < $2 AND ($3::text = '' OR c.language = $3)`, from, to, lang).Scan(&convs)
	})
	return out, convs, first, mapErr(err)
}

// ManagedTopics lists the company's topic changes.
func (s *Store) ManagedTopics(ctx context.Context, tid string) ([]ManagedTopic, error) {
	out := []ManagedTopic{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT key, display_name, kind, merged_into, hidden, updated_by, updated_at
			FROM insight_topics ORDER BY key`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (ManagedTopic, error) {
			var t ManagedTopic
			return t, r.Scan(&t.Key, &t.DisplayName, &t.Kind, &t.MergedInto, &t.Hidden, &t.UpdatedBy, &t.UpdatedAt)
		})
		return err
	})
	return out, mapErr(err)
}

// ErrTopicMerge is a merge that would chain (into a merged topic, or of a topic others merge into).
var ErrTopicMerge = errors.New("topic merge would chain")

// PutTopic saves a change to a topic. A merge is one level deep: the target must not be merged itself,
// and a topic that others are merged into cannot be merged.
func (s *Store) PutTopic(ctx context.Context, tid string, t ManagedTopic, by string) (ManagedTopic, error) {
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `LOCK TABLE insight_topics IN SHARE ROW EXCLUSIVE MODE`); err != nil {
			return err
		}
		if t.MergedInto != nil {
			var chained bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM insight_topics WHERE key = $1 AND merged_into IS NOT NULL)
				OR EXISTS (SELECT 1 FROM insight_topics WHERE merged_into = $2)`, *t.MergedInto, t.Key).Scan(&chained); err != nil {
				return err
			}
			if chained {
				return ErrTopicMerge
			}
		}
		return tx.QueryRow(ctx, `
			INSERT INTO insight_topics (tenant_id, key, display_name, kind, merged_into, hidden, updated_by, updated_at)
			VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, now())
			ON CONFLICT (tenant_id, key) DO UPDATE SET display_name = EXCLUDED.display_name, kind = EXCLUDED.kind,
			  merged_into = EXCLUDED.merged_into, hidden = EXCLUDED.hidden, updated_by = EXCLUDED.updated_by, updated_at = now()
			RETURNING key, display_name, kind, merged_into, hidden, updated_by, updated_at`,
			t.Key, t.DisplayName, t.Kind, t.MergedInto, t.Hidden, by).
			Scan(&t.Key, &t.DisplayName, &t.Kind, &t.MergedInto, &t.Hidden, &t.UpdatedBy, &t.UpdatedAt)
	})
	return t, mapErr(err)
}

// DeleteTopic puts a topic back as found. Topics merged into it are put back too.
func (s *Store) DeleteTopic(ctx context.Context, tid, key string) (bool, error) {
	var n int64
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE insight_topics SET merged_into = NULL, updated_at = now() WHERE merged_into = $1`, key); err != nil {
			return err
		}
		ct, err := tx.Exec(ctx, `DELETE FROM insight_topics WHERE key = $1`, key)
		n = ct.RowsAffected()
		return err
	})
	return n > 0, mapErr(err)
}

// MoodDay is one local day's customer mood: the share of conversations whose customer sentiment was
// positive (>= 0.25) or negative (<= -0.25), of those with a sentiment.
type MoodDay struct {
	Day           string   `json:"day"`
	Conversations int      `json:"conversations"`
	WithMood      int      `json:"with_mood"`
	PositivePct   *float64 `json:"positive_pct"`
	NegativePct   *float64 `json:"negative_pct"`
}

// Mood is the daily customer mood in [from, to), days in time zone tz.
func (s *Store) Mood(ctx context.Context, tid string, from, to time.Time, tz, lang string) ([]MoodDay, error) {
	out := []MoodDay{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT to_char((c.started_at AT TIME ZONE $3)::date, 'YYYY-MM-DD'), count(*), count(c.customer_sentiment),
			       round(100.0 * count(*) FILTER (WHERE c.customer_sentiment >= 0.25) / nullif(count(c.customer_sentiment), 0), 1)::float8,
			       round(100.0 * count(*) FILTER (WHERE c.customer_sentiment <= -0.25) / nullif(count(c.customer_sentiment), 0), 1)::float8
			  FROM insight_conversations c
			 WHERE c.started_at >= $1 AND c.started_at < $2 AND ($4::text = '' OR c.language = $4)
			 GROUP BY 1 ORDER BY 1`, from, to, tz, lang)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (MoodDay, error) {
			var d MoodDay
			return d, r.Scan(&d.Day, &d.Conversations, &d.WithMood, &d.PositivePct, &d.NegativePct)
		})
		return err
	})
	return out, mapErr(err)
}

// HourTopic is a topic's count in the last hour and its usual count for that hour of day.
type HourTopic struct {
	Key      string
	Count    int
	Baseline float64 // average count in the same hour of the 7 days before
}

// HourTopics counts topics found in conversations that started in [now-1h, now), and in the same hour
// window on each of the 7 days before (averaged).
func (s *Store) HourTopics(ctx context.Context, tid string, now time.Time) ([]HourTopic, error) {
	out := []HourTopic{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH t AS (
			  SELECT `+foldSQL+` AS k, c.started_at >= $1::timestamptz - interval '1 hour' AS cur
			    FROM insight_conversations c
			    JOIN insight_call_insights i ON i.conversation_id = c.id
			    CROSS JOIN LATERAL unnest(i.topics) x
			   WHERE c.started_at >= $1::timestamptz - interval '8 days' AND c.started_at < $1::timestamptz AND btrim(x) <> ''
			     AND extract(epoch FROM ($1::timestamptz - c.started_at))::bigint % 86400 < 3600)
			SELECT k, count(*) FILTER (WHERE cur), (count(*) FILTER (WHERE NOT cur))::float8 / 7
			  FROM t GROUP BY k HAVING count(*) FILTER (WHERE cur) > 0`, now)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (HourTopic, error) {
			var h HourTopic
			return h, r.Scan(&h.Key, &h.Count, &h.Baseline)
		})
		return err
	})
	return out, mapErr(err)
}

// TopicSignal is a surge the hourly check raised.
type TopicSignal struct {
	ID          string    `json:"id"`
	Topic       string    `json:"topic"`
	Signal      string    `json:"signal"`
	HourStart   time.Time `json:"hour_start"`
	WindowCount int       `json:"window_count"`
	Baseline    float64   `json:"baseline"`
	RaisedAt    time.Time `json:"raised_at"`
}

// RaiseSignal records a surge once per topic and hour; ok is false when it was already raised.
func (s *Store) RaiseSignal(ctx context.Context, tid string, sig TopicSignal) (TopicSignal, bool, error) {
	ok := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `
			INSERT INTO insight_topic_signals (tenant_id, topic, signal, hour_start, window_count, baseline)
			VALUES (app_current_tenant(), $1, $2, $3, $4, $5)
			ON CONFLICT (tenant_id, topic, hour_start) DO NOTHING
			RETURNING id::text, raised_at`, sig.Topic, sig.Signal, sig.HourStart, sig.WindowCount, sig.Baseline).Scan(&sig.ID, &sig.RaisedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		ok = err == nil
		return err
	})
	return sig, ok, mapErr(err)
}

// Signals lists surges raised in [from, to), newest first.
func (s *Store) Signals(ctx context.Context, tid string, from, to time.Time) ([]TopicSignal, error) {
	out := []TopicSignal{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, topic, signal, hour_start, window_count, baseline, raised_at
			FROM insight_topic_signals WHERE raised_at >= $1 AND raised_at < $2 ORDER BY raised_at DESC LIMIT 200`, from, to)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (TopicSignal, error) {
			var g TopicSignal
			return g, r.Scan(&g.ID, &g.Topic, &g.Signal, &g.HourStart, &g.WindowCount, &g.Baseline, &g.RaisedAt)
		})
		return err
	})
	return out, mapErr(err)
}
