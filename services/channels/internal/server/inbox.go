package server

// The Inbox API (P4-03, P4-04, P4-05, P4-07; ADR 0030): one list across channels with a status chip per
// conversation, the header numbers, a live feed, the "what the AI used and did" panel, take over and
// release, and AI email drafts that a person approves.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Chip is a conversation's status chip in the inbox list.
type Chip struct {
	Kind  string `json:"kind"`  // ai_replying | ai_handling | ai_paused | ai_resolved | resolved | closed | draft_ready | needs_person | offered | with_person
	Label string `json:"label"` // English text; the console may replace "With a person" by the person's name
	Tone  string `json:"tone"`  // ai | good | warn | blue | neutral
}

// InboxItem is one row of the inbox list.
type InboxItem struct {
	model.Conversation
	Preview    *store.InboxPreview `json:"preview"`
	AI         *inboxAI            `json:"ai"`
	DraftReady bool                `json:"draft_ready"`
	Chip       Chip                `json:"chip"`
	Mine       bool                `json:"mine"`
}

type inboxAI struct {
	AgentID   string     `json:"agent_id"`
	AgentName string     `json:"agent_name"`
	State     string     `json:"state"`
	Outcome   string     `json:"outcome,omitempty"`
	Turns     int        `json:"turns"`
	ToolCalls int        `json:"tool_calls"`
	Language  string     `json:"language,omitempty"`
	Paused    *time.Time `json:"paused_until"`
	Summary   string     `json:"summary,omitempty"`
}

// ChipFor is the one place that decides a conversation's chip.
func ChipFor(c model.Conversation, ai *model.AISession, draftReady bool, lastAuthor, me string) Chip {
	switch {
	case c.Status == model.StatusClosed && c.ResolvedBy == "ai":
		return Chip{"ai_resolved", "AI resolved", "good"}
	case c.Status == model.StatusClosed && c.ResolvedBy == "agent":
		return Chip{"resolved", "Resolved", "good"}
	case c.Status == model.StatusClosed:
		return Chip{"closed", "Closed", "neutral"}
	case draftReady:
		return Chip{"draft_ready", "Draft ready", "warn"}
	case c.Status == model.StatusBot && ai != nil && ai.State == model.AIPaused:
		return Chip{"ai_paused", "AI paused", "ai"}
	case c.Status == model.StatusBot && lastAuthor == "customer":
		return Chip{"ai_replying", "AI replying", "ai"}
	case c.Status == model.StatusBot:
		return Chip{"ai_handling", "AI handling", "ai"}
	case c.Status == model.StatusOffered:
		return Chip{"offered", "Offered", "blue"}
	case c.Status == model.StatusAssigned && me != "" && c.UserID == me:
		return Chip{"with_person", "With you", "blue"}
	case c.Status == model.StatusAssigned:
		return Chip{"with_person", "With a person", "blue"}
	case c.QueueName != "":
		return Chip{"needs_person", "Needs a person · " + c.QueueName, "warn"}
	default:
		return Chip{"needs_person", "Needs a person", "warn"}
	}
}

func inboxItem(r store.InboxRow, me string) InboxItem {
	it := InboxItem{Conversation: r.Conversation, Preview: r.Preview, DraftReady: r.DraftReady}
	if r.AI != nil {
		it.AI = &inboxAI{AgentID: r.AI.AgentID, AgentName: r.AI.AgentName, State: r.AI.State, Outcome: r.AI.Outcome,
			Turns: r.AI.Turns, ToolCalls: r.AI.ToolCalls, Language: r.AI.Language, Paused: r.AI.PausedUntil, Summary: r.AI.Summary}
	}
	last := ""
	if r.Preview != nil {
		last = r.Preview.Author
	}
	it.Chip = ChipFor(r.Conversation, r.AI, r.DraftReady, last, me)
	c := r.Conversation
	_, cand := c.CandidateFor(me)
	it.Mine = me != "" && ((c.Status == model.StatusAssigned && c.UserID == me) ||
		(c.Status == model.StatusOffered && (c.OfferUserID == me || cand)))
	return it
}

var inboxViews = map[string]bool{store.ViewAll: true, store.ViewNeedsPerson: true, store.ViewMine: true, store.ViewClosed: true}

func (s *Server) inbox(w http.ResponseWriter, r *http.Request) {
	a := actorOf(r)
	q := r.URL.Query()
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	f := store.InboxFilter{View: q.Get("view"), Channel: q.Get("channel"), Me: a.UserID, Limit: limit, Cursor: q.Get("cursor")}
	if f.View == "" {
		f.View = store.ViewAll
	}
	if !inboxViews[f.View] {
		problem(w, 400, "invalid_parameter", "view must be all, needs_person, mine or closed", "")
		return
	}
	if f.Channel != "" && !model.ValidChannel(f.Channel) {
		problem(w, 400, "invalid_parameter", "channel must be chat, whatsapp, email, messenger, instagram, telegram or sms", "")
		return
	}
	// Agents see only conversations offered or assigned to them (as in the conversation list); a supervisor
	// limited to their own queues sees their queues' and agents' conversations.
	if !a.Supervisor {
		f.OnlyMine = true
	}
	f.Scope = storeScope(a)
	var rows []store.InboxRow
	var next string
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		rows, next, err = tx.Inbox(r.Context(), f)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]InboxItem, len(rows))
	for i := range rows {
		items[i] = inboxItem(rows[i], a.UserID)
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nullable(next)})
}

func (s *Server) inboxStats(w http.ResponseWriter, r *http.Request) {
	a := actorOf(r)
	tz := r.URL.Query().Get("tz")
	if len(tz) > 64 {
		problem(w, 400, "invalid_parameter", "tz must be an IANA time zone such as Asia/Dubai", "")
		return
	}
	var st store.InboxStats
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		st, err = tx.InboxStats(r.Context(), a.UserID, tz, storeScope(a))
		return err
	})
	if errors.Is(err, store.ErrBadTimeZone) {
		problem(w, 400, "invalid_parameter", "tz must be an IANA time zone such as Asia/Dubai", "")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, st)
}

// ---------------------------------------------------------------------------- live feed

// InboxHub fans conversation events out to inbox streams, per company. Supervisors get the conversation id,
// type and status; agents only get a "refresh" hint, because the event does not say whose conversation it is.
type InboxHub struct {
	mu   sync.Mutex
	subs map[string]map[*inboxSub]struct{}
}

type inboxSub struct {
	ch         chan []byte
	supervisor bool
}

// Subscribe returns a feed for one company.
func (h *InboxHub) Subscribe(tid string, supervisor bool) (*inboxSub, func()) {
	sub := &inboxSub{ch: make(chan []byte, 64), supervisor: supervisor}
	h.mu.Lock()
	if h.subs == nil {
		h.subs = map[string]map[*inboxSub]struct{}{}
	}
	if h.subs[tid] == nil {
		h.subs[tid] = map[*inboxSub]struct{}{}
	}
	h.subs[tid][sub] = struct{}{}
	h.mu.Unlock()
	return sub, func() {
		h.mu.Lock()
		delete(h.subs[tid], sub)
		if len(h.subs[tid]) == 0 {
			delete(h.subs, tid)
		}
		h.mu.Unlock()
	}
}

// Feed takes a conversation event from the bus.
func (h *InboxHub) Feed(env events.Envelope) {
	typ, ok := strings.CutPrefix(env.Type, "zc.conversation.")
	if !ok || typ == "channel_health" || strings.HasPrefix(typ, "cmd.") {
		return
	}
	var d map[string]any
	if json.Unmarshal(env.Data, &d) != nil {
		return
	}
	convID, _ := d["conversation_id"].(string)
	if convID == "" || !uuidRe.MatchString(convID) {
		return
	}
	full := map[string]any{"type": typ, "conversation_id": convID}
	for _, k := range []string{"status", "channel", "author", "state", "kind"} {
		if v, ok := d[k].(string); ok && len(v) <= 32 {
			full[k] = v
		}
	}
	fb, _ := json.Marshal(full)
	hint := []byte(`{"type":"refresh"}`)
	if typ == "typing" {
		hint = nil // agents' own panes poll typing state; no hint needed
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs[env.TenantID] {
		b := fb
		if !sub.supervisor {
			b = hint
		}
		if b == nil {
			continue
		}
		select {
		case sub.ch <- b:
		default: // a slow reader misses hints; the next one refreshes it anyway
		}
	}
}

func (s *Server) inboxStream(w http.ResponseWriter, r *http.Request) {
	if s.Inbox == nil {
		problem(w, 503, "unavailable", "Live inbox is not available", "")
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		problem(w, 500, "internal", "Streaming unsupported", "")
		return
	}
	a := actorOf(r)
	// A limited supervisor gets only refresh hints (as agents do): the event does not say whose queue it is.
	sub, cancel := s.Inbox.Subscribe(r.PathValue("tenant_id"), a.Supervisor && a.Scope == nil)
	defer cancel()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	_, _ = io.WriteString(w, "retry: 3000\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	limit := time.NewTimer(30 * time.Minute)
	defer limit.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-limit.C:
			return
		case <-ping.C:
			_, _ = io.WriteString(w, ": ping\n\n")
			fl.Flush()
		case b := <-sub.ch:
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			fl.Flush()
		}
	}
}

// ---------------------------------------------------------------------------- AI panel

type aiPanel struct {
	ResolvedBy string           `json:"resolved_by"`
	Session    *model.AISession `json:"session"`
	Steps      []model.AIStep   `json:"steps"`
	Drafts     []model.AIDraft  `json:"drafts"`
	Chip       Chip             `json:"chip"`
}

// conversationAI is the "what the AI used and did" panel: every step carries its audit row id.
func (s *Server) conversationAI(w http.ResponseWriter, r *http.Request) {
	a := actorOf(r)
	out := aiPanel{Steps: []model.AIStep{}, Drafts: []model.AIDraft{}}
	err := s.loadVisible(r, func(tx *store.Tx, c model.Conversation) error {
		out.ResolvedBy = c.ResolvedBy
		sess, err := tx.AISession(r.Context(), c.ID)
		switch {
		case err == nil:
			out.Session = &sess
		case !errors.Is(err, store.ErrNotFound):
			return err
		}
		if out.Steps, err = tx.AISteps(r.Context(), c.ID, 500); err != nil {
			return err
		}
		if out.Drafts, err = tx.AIDrafts(r.Context(), c.ID); err != nil {
			return err
		}
		last, err := tx.LastAuthor(r.Context(), c.ID)
		if err != nil {
			return err
		}
		ready := false
		for _, d := range out.Drafts {
			ready = ready || d.Status == "ready"
		}
		out.Chip = ChipFor(c, out.Session, ready, last, a.UserID)
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if out.Steps == nil {
		out.Steps = []model.AIStep{}
	}
	if out.Drafts == nil {
		out.Drafts = []model.AIDraft{}
	}
	writeJSON(w, 200, out)
}

// ---------------------------------------------------------------------------- stepping in

func (s *Server) takeOver(w http.ResponseWriter, r *http.Request) {
	c, err := s.Svc.TakeOver(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), actorOf(r))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) releaseToAI(w http.ResponseWriter, r *http.Request) {
	c, err := s.Svc.ReleaseToAI(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), actorOf(r))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) approveDraft(w http.ResponseWriter, r *http.Request) {
	did := r.PathValue("did")
	if !uuidRe.MatchString(did) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	var b core.DraftDecision
	if r.ContentLength != 0 && !decode(w, r, &b) {
		return
	}
	d, m, err := s.Svc.ApproveDraft(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), did, actorOf(r), b)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"draft": d, "message": m})
}

func (s *Server) discardDraft(w http.ResponseWriter, r *http.Request) {
	did := r.PathValue("did")
	if !uuidRe.MatchString(did) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	d, err := s.Svc.DiscardDraft(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), did, actorOf(r))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, d)
}
