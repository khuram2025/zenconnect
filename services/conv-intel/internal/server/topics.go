package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Topics and signals (build plan P2-14).

// topics is "why customers call": found topics folded through the company's managed list, with the
// change against the previous period of the same length and a signal per topic.
func (s *Server) topics(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	lang, ok := language(w, r)
	if !ok {
		return
	}
	tid := r.PathValue("tenant_id")
	rows, hidden, convs, compare, err := s.topicRows(r.Context(), tid, from, to, lang)
	if err != nil {
		s.fail(w, err)
		return
	}
	prevFrom := from.Add(-to.Sub(from))
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "previous_from": prevFrom, "previous_complete": compare,
		"conversations": convs, "items": rows, "hidden": hidden})
}

// topicRows is "why customers call" for [from, to): the found topics folded through the company's managed
// list, with the change against the period of the same length before and a signal per topic.
func (s *Server) topicRows(ctx context.Context, tid string, from, to time.Time, lang string) (rows []store.TopicRow, hidden []string, convs int, compare bool, err error) {
	raw, convs, first, err := s.Store.TopicCounts(ctx, tid, from, to, lang)
	if err != nil {
		return nil, nil, 0, false, err
	}
	managed, err := s.Store.ManagedTopics(ctx, tid)
	if err != nil {
		return nil, nil, 0, false, err
	}
	// The previous period counts only when the company has data for (nearly) all of it: a company whose first
	// conversation is inside the previous period would show every topic as new.
	prevFrom := from.Add(-to.Sub(from))
	compare = first != nil && !first.After(prevFrom.Add(24*time.Hour))
	rows, hidden = store.ApplyTopics(raw, managed, convs, compare)
	// A surge the hourly check raised during the period marks the topic as a new spike.
	sigs, err := s.Store.Signals(ctx, tid, from, to)
	if err != nil {
		return nil, nil, 0, false, err
	}
	latest := map[string]store.TopicSignal{}
	for _, g := range sigs {
		if _, seen := latest[g.Topic]; !seen {
			latest[g.Topic] = g
		}
	}
	for i := range rows {
		if g, ok := latest[rows[i].Key]; ok {
			at := g.RaisedAt.UTC().Format(time.RFC3339)
			rows[i].SurgeAt = &at
			if rows[i].Signal != "opportunity" {
				rows[i].Signal = "new_spike"
			}
		}
	}
	return rows, hidden, convs, compare, nil
}

// mood is the daily share of positive and negative customers.
func (s *Server) mood(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	tz := r.URL.Query().Get("time_zone")
	if tz == "" {
		tz = "UTC"
	}
	if _, err := time.LoadLocation(tz); err != nil || len(tz) > 64 {
		problem(w, 400, "invalid", "time_zone must be an IANA time zone", "")
		return
	}
	lang, ok := language(w, r)
	if !ok {
		return
	}
	days, err := s.Store.Mood(r.Context(), r.PathValue("tenant_id"), from, to, tz, lang)
	s.respond(w, 200, map[string]any{"from": from, "to": to, "time_zone": tz, "days": days}, err)
}

// topicSignals lists surges the hourly check raised.
func (s *Server) topicSignals(w http.ResponseWriter, r *http.Request) {
	from, to, ok := period(w, r)
	if !ok {
		return
	}
	sigs, err := s.Store.Signals(r.Context(), r.PathValue("tenant_id"), from, to)
	s.respond(w, 200, map[string]any{"from": from, "to": to, "items": sigs}, err)
}

func (s *Server) listManagedTopics(w http.ResponseWriter, r *http.Request) {
	items, err := s.Store.ManagedTopics(r.Context(), r.PathValue("tenant_id"))
	s.respond(w, 200, map[string]any{"items": items}, err)
}

type topicChange struct {
	DisplayName *string `json:"display_name"`
	Kind        *string `json:"kind"`
	MergedInto  *string `json:"merged_into"`
	Hidden      *bool   `json:"hidden"`
}

// putManagedTopic renames, merges, marks as an opportunity or hides a topic (tenant admins).
func (s *Server) putManagedTopic(w http.ResponseWriter, r *http.Request) {
	key := store.FoldTopic(r.PathValue("key"))
	if key == "" || key != r.PathValue("key") {
		problem(w, 400, "invalid", "key must be a folded topic (lower case, single spaces, at most 60 characters)", "")
		return
	}
	var in topicChange
	if !decode(w, r, &in) {
		return
	}
	// Fields left out keep their current value.
	t := store.ManagedTopic{Key: key, Kind: "normal"}
	current, err := s.Store.ManagedTopics(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	for _, c := range current {
		if c.Key == key {
			t = c
		}
	}
	if in.DisplayName != nil && *in.DisplayName == "" {
		t.DisplayName = nil // back to the found label
	} else if in.DisplayName != nil {
		n := strings.Join(strings.Fields(*in.DisplayName), " ")
		if utf8.RuneCountInString(n) > 60 || n == "" {
			problem(w, 422, "invalid", "display_name must be 1-60 characters", "")
			return
		}
		t.DisplayName = &n
	}
	if in.Kind != nil {
		if *in.Kind != "normal" && *in.Kind != "opportunity" {
			problem(w, 422, "invalid", "kind must be normal or opportunity", "")
			return
		}
		t.Kind = *in.Kind
	}
	if in.MergedInto != nil && *in.MergedInto == "" {
		t.MergedInto = nil // un-merge
	} else if in.MergedInto != nil {
		m := store.FoldTopic(*in.MergedInto)
		if m == key {
			problem(w, 422, "invalid", "a topic cannot be merged into itself", "")
			return
		}
		t.MergedInto = &m
	}
	if in.Hidden != nil {
		t.Hidden = *in.Hidden
	}
	out, err := s.Store.PutTopic(r.Context(), r.PathValue("tenant_id"), t, claimsFrom(r.Context()).Subject)
	if errors.Is(err, store.ErrTopicMerge) {
		problem(w, 409, "merge_chain", "Merges are one level deep", "Merge into a topic that is not merged itself, and not a topic others are merged into.")
		return
	}
	s.respond(w, 200, out, err)
}

func (s *Server) deleteManagedTopic(w http.ResponseWriter, r *http.Request) {
	ok, err := s.Store.DeleteTopic(r.Context(), r.PathValue("tenant_id"), r.PathValue("key"))
	if err == nil && !ok {
		err = store.ErrNotFound
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
