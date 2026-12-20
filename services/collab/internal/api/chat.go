package api

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	_ "image/gif"  // image sizes for previews
	_ "image/jpeg" // image sizes for previews
	_ "image/png"  // image sizes for previews
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"

	"github.com/khuram2025/zenconnect/services/collab/internal/store"
)

const (
	maxMembers  = 256
	maxFileSize = 10 << 20
	maxBodyText = 8000
)

var mentionRe = regexp.MustCompile(`<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>`)

// mentionsIn returns the members mentioned as <@user-id> in body.
func mentionsIn(body string, members []string) []string {
	isMember := map[string]bool{}
	for _, m := range members {
		isMember[m] = true
	}
	seen := map[string]bool{}
	out := []string{}
	for _, m := range mentionRe.FindAllStringSubmatch(body, 50) {
		if isMember[m[1]] && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func (s *Server) conv(ctx context.Context, c caller, id string) (store.Conversation, error) {
	var out store.Conversation
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		var err error
		out, err = tx.Conversation(ctx, c.UserID, id)
		return err
	})
	return out, err
}

// notifyConv tells every member that a conversation changed (they reload it).
func (s *Server) notifyConv(tid, typ, id string, members []string) {
	s.Hub.ToUsers(tid, members, typ, map[string]any{"conversation_id": id})
	s.Bus.Publish(tid, "collab."+typ, "conversation/"+id, map[string]any{"conversation_id": id})
}

func (s *Server) listConversations(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	limit, ok := intParam(w, r, "limit", 100, 1, 200)
	if !ok {
		return
	}
	hidden := r.URL.Query().Get("include_hidden") == "true"
	channels := r.URL.Query().Get("include_channels") == "true"
	var items []store.Conversation
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		items, err = tx.Conversations(r.Context(), c.UserID, hidden, channels, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if items == nil {
		items = []store.Conversation{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) getConversation(w http.ResponseWriter, r *http.Request) {
	cv, err := s.conv(r.Context(), who(r), r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, cv)
}

func uniq(ids []string, drop string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, id := range ids {
		if id != drop && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	sort.Strings(out)
	return out
}

func (s *Server) createConversation(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b struct {
		Kind    string   `json:"kind"`
		UserIDs []string `json:"user_ids"`
		Title   *string  `json:"title"`
		Topic   *string  `json:"topic"`
	}
	if !decode(w, r, &b) {
		return
	}
	for _, id := range b.UserIDs {
		if !uuidRe.MatchString(id) {
			invalid(w, "user_ids", "Unknown person.")
			return
		}
	}
	others := uniq(b.UserIDs, c.UserID)
	if b.Title != nil {
		t := cleanText(*b.Title)
		b.Title = &t
	}
	if b.Topic != nil {
		t := cleanText(*b.Topic)
		b.Topic = &t
	}
	switch b.Kind {
	case "direct":
		if len(others) != 1 {
			invalid(w, "user_ids", "A direct chat is with exactly one other person.")
			return
		}
		b.Title, b.Topic = nil, nil
	case "group", "announcement":
		if b.Kind == "announcement" && !c.Supervisor() {
			problem(w, 403, "forbidden", "Only supervisors and admins can create announcement channels", "")
			return
		}
		if b.Title == nil || *b.Title == "" || runes(*b.Title) > 80 {
			invalid(w, "title", "Give the group a name of up to 80 characters.")
			return
		}
		if b.Topic != nil && runes(*b.Topic) > 250 {
			invalid(w, "topic", "Use 250 characters or fewer.")
			return
		}
		if b.Topic != nil && *b.Topic == "" {
			b.Topic = nil
		}
		if len(others) == 0 {
			invalid(w, "user_ids", "Add at least one other person.")
			return
		}
		if len(others)+1 > maxMembers {
			invalid(w, "user_ids", fmt.Sprintf("A group can have up to %d people.", maxMembers))
			return
		}
	default:
		invalid(w, "kind", "Kind is direct, group or announcement.")
		return
	}

	var id string
	created := false
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		active, err := tx.ActiveUsers(r.Context(), append([]string{c.UserID}, others...))
		if err != nil {
			return err
		}
		for _, u := range append([]string{c.UserID}, others...) {
			if !active[u] {
				return errUnknownPerson
			}
		}
		if b.Kind == "direct" {
			if id, err = tx.FindDirect(r.Context(), c.UserID, others[0]); err == nil {
				// Re-open a closed direct chat for the caller.
				f := false
				return tx.MemberPrefs(r.Context(), id, c.UserID, nil, nil, &f)
			} else if !errors.Is(err, store.ErrNotFound) {
				return err
			}
			id, err = tx.CreateConversation(r.Context(), "direct", nil, nil, c.UserID, nil, []string{c.UserID, others[0]})
			created = err == nil
			return err
		}
		id, err = tx.CreateConversation(r.Context(), b.Kind, b.Title, b.Topic, c.UserID, []string{c.UserID}, others)
		if err != nil {
			return err
		}
		created = true
		me := c.UserID
		_, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: id, Sender: &me, Kind: "system",
			Meta: map[string]any{"action": "created", "title": *b.Title}})
		return err
	})
	if errors.Is(err, store.ErrConflict) && b.Kind == "direct" {
		// Two people opened the same direct chat at once: the other request created it.
		err = s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
			var e error
			id, e = tx.FindDirect(r.Context(), c.UserID, others[0])
			return e
		})
	}
	if errors.Is(err, errUnknownPerson) {
		invalid(w, "user_ids", "One of these people is not an active user here.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	cv, err := s.conv(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	status := 200
	if created {
		status = 201
		s.notifyConv(c.TenantID, "conversation.created", id, cv.MemberIDs())
	}
	writeJSON(w, status, cv)
}

var errUnknownPerson = errors.New("unknown person")

// requireMember loads the caller's role; owners only when needOwner.
func (s *Server) requireMember(ctx context.Context, tx *store.Tx, c caller, id string, needOwner bool) (kind string, err error) {
	kind, role, err := tx.MemberRole(ctx, c.UserID, id)
	if err != nil {
		return "", err
	}
	if needOwner && role != "owner" {
		return "", forbid("Only the group's owners can do this.")
	}
	return kind, nil
}

func (s *Server) patchConversation(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var b struct {
		Title *string `json:"title"`
		Topic *string `json:"topic"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Title != nil {
		t := cleanText(*b.Title)
		if t == "" || runes(t) > 80 {
			invalid(w, "title", "Give the group a name of up to 80 characters.")
			return
		}
		b.Title = &t
	}
	topicSet := b.Topic != nil
	if b.Topic != nil {
		t := cleanText(*b.Topic)
		if runes(t) > 250 {
			invalid(w, "topic", "Use 250 characters or fewer.")
			return
		}
		b.Topic = nilIfEmpty(t)
	}
	var members []string
	var msgID string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "direct" {
			return forbid("Direct chats have no name or topic.")
		}
		if kind == "announcement" && role != "owner" {
			return forbid("Only the channel's owners can change it.")
		}
		before, err := tx.Conversation(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "channel" {
			// Any team member can set a channel's description; renaming is for the team's owners.
			if b.Title != nil && *b.Title != derefStr(before.Title) {
				if role != "owner" {
					return forbid("Only the team's owners can rename a channel.")
				}
				if before.IsGeneral {
					return forbid("The General channel keeps its name.")
				}
			}
		}
		if err := tx.UpdateConversation(r.Context(), id, b.Title, b.Topic, topicSet); err != nil {
			return err
		}
		meta := map[string]any{}
		if b.Title != nil && (before.Title == nil || *before.Title != *b.Title) {
			meta["action"], meta["title"] = "renamed", *b.Title
		} else if topicSet {
			meta["action"] = "topic_changed"
			if b.Topic != nil {
				meta["topic"] = *b.Topic
			}
		}
		if len(meta) > 0 {
			me := c.UserID
			if msgID, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: id, Sender: &me, Kind: "system", Meta: meta}); err != nil {
				return err
			}
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.afterSystemMessage(r.Context(), c, id, msgID, members)
	s.notifyConv(c.TenantID, "conversation.updated", id, members)
	cv, err := s.conv(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, cv)
}

func (s *Server) afterSystemMessage(ctx context.Context, c caller, convID, msgID string, members []string) {
	if msgID == "" {
		return
	}
	var m store.Message
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		var err error
		m, err = tx.Message(ctx, convID, msgID)
		return err
	})
	if err == nil {
		s.Hub.ToUsers(c.TenantID, members, "message.created", map[string]any{"conversation_id": convID, "message": m})
	}
}

func (s *Server) patchMyMembership(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var b struct {
		Muted  *bool `json:"muted"`
		Pinned *bool `json:"pinned"`
		Hidden *bool `json:"hidden"`
	}
	if !decode(w, r, &b) {
		return
	}
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, err := s.requireMember(r.Context(), tx, c, id, false)
		if err != nil {
			return err
		}
		if b.Hidden != nil && *b.Hidden && kind != "direct" {
			return forbid("Only direct chats can be closed; leave a group instead.")
		}
		return tx.MemberPrefs(r.Context(), id, c.UserID, b.Muted, b.Pinned, b.Hidden)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, []string{c.UserID}, "conversation.updated", map[string]any{"conversation_id": id})
	cv, err := s.conv(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, cv)
}

func (s *Server) addMembers(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var b struct {
		UserIDs []string `json:"user_ids"`
	}
	if !decode(w, r, &b) {
		return
	}
	for _, u := range b.UserIDs {
		if !uuidRe.MatchString(u) {
			invalid(w, "user_ids", "Unknown person.")
			return
		}
	}
	add := uniq(b.UserIDs, c.UserID)
	if len(add) == 0 {
		invalid(w, "user_ids", "Pick at least one person to add.")
		return
	}
	var members []string
	var msgID string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "direct" {
			return forbid("Start a group to chat with more people.")
		}
		if kind == "channel" {
			return forbid("Add people to the team; they join its channels.")
		}
		if kind == "announcement" && role != "owner" {
			return forbid("Only the channel's owners can add people.")
		}
		active, err := tx.ActiveUsers(r.Context(), add)
		if err != nil {
			return err
		}
		for _, u := range add {
			if !active[u] {
				return errUnknownPerson
			}
		}
		cur, err := tx.Members(r.Context(), id)
		if err != nil {
			return err
		}
		if len(uniq(append(cur, add...), "")) > maxMembers {
			return store.ErrTooMany
		}
		added, err := tx.AddMembers(r.Context(), id, add)
		if err != nil {
			return err
		}
		if len(added) > 0 {
			me := c.UserID
			if msgID, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: id, Sender: &me, Kind: "system",
				Meta: map[string]any{"action": "members_added", "user_ids": added}}); err != nil {
				return err
			}
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if errors.Is(err, errUnknownPerson) {
		invalid(w, "user_ids", "One of these people is not an active user here.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.afterSystemMessage(r.Context(), c, id, msgID, members)
	s.notifyConv(c.TenantID, "conversation.updated", id, members)
	cv, err := s.conv(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, cv)
}

func (s *Server) patchMember(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, target := r.PathValue("id"), r.PathValue("user_id")
	var b struct {
		Role string `json:"role"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Role != "owner" && b.Role != "member" {
		invalid(w, "role", "Role is owner or member.")
		return
	}
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, err := s.requireMember(r.Context(), tx, c, id, true)
		if err != nil {
			return err
		}
		if kind == "direct" {
			return forbid("Direct chats have no owners.")
		}
		if kind == "channel" {
			return forbid("Channel owners are the team's owners.")
		}
		if err := tx.SetMemberRole(r.Context(), id, target, b.Role); err != nil {
			return err
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.notifyConv(c.TenantID, "conversation.updated", id, members)
	w.WriteHeader(204)
}

func (s *Server) removeMember(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, target := r.PathValue("id"), r.PathValue("user_id")
	var members []string
	var msgID string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "direct" {
			return forbid("You can close a direct chat, but not leave it.")
		}
		if kind == "channel" {
			return forbid("Leave the team to leave its channels.")
		}
		if target != c.UserID && role != "owner" {
			return forbid("Only the group's owners can remove people.")
		}
		if err := tx.RemoveMember(r.Context(), id, target); err != nil {
			return err
		}
		action := "member_left"
		if target != c.UserID {
			action = "member_removed"
		}
		me := c.UserID
		members, err = tx.Members(r.Context(), id)
		if err != nil {
			return err
		}
		if len(members) > 0 {
			msgID, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: id, Sender: &me, Kind: "system",
				Meta: map[string]any{"action": action, "user_id": target}})
		}
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.afterSystemMessage(r.Context(), c, id, msgID, members)
	s.Hub.ToUsers(c.TenantID, []string{target}, "conversation.removed", map[string]any{"conversation_id": id})
	s.notifyConv(c.TenantID, "conversation.updated", id, members)
	w.WriteHeader(204)
}

func (s *Server) markRead(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var b struct {
		Seq int64 `json:"seq"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Seq < 1 {
		invalid(w, "seq", "seq is the newest message number you have read.")
		return
	}
	var members []string
	var seq int64
	var moved bool
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		if seq, moved, err = tx.MarkRead(r.Context(), id, c.UserID, b.Seq); err != nil || !moved {
			return err
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if moved {
		s.Hub.ToUsers(c.TenantID, members, "read.updated", map[string]any{
			"conversation_id": id, "user_id": c.UserID, "last_read_seq": seq, "last_read_at": s.now(),
		})
	}
	w.WriteHeader(204)
}

func (s *Server) typing(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "announcement" && role != "owner" {
			return nil
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsersExcept(c.TenantID, members, c.UserID, "typing", map[string]any{"conversation_id": id, "user_id": c.UserID})
	w.WriteHeader(204)
}

// ---- messages -----------------------------------------------------------------

func (s *Server) listMessages(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	before, ok := intParam(w, r, "before", 0, 0, 1<<53)
	if !ok {
		return
	}
	after, ok := intParam(w, r, "after", 0, 0, 1<<53)
	if !ok {
		return
	}
	limit, ok := intParam(w, r, "limit", 50, 1, 200)
	if !ok {
		return
	}
	if before > 0 && after > 0 {
		problem(w, 400, "invalid_parameter", "Use before or after, not both", "")
		return
	}
	thread := r.URL.Query().Get("thread")
	if thread != "" && !uuidRe.MatchString(thread) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	posts := r.URL.Query().Get("posts") == "true"
	var items []store.Message
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		items, err = tx.Messages(r.Context(), id, store.Page{Before: before, After: after, Limit: int(limit), Posts: posts && thread == "", Thread: thread})
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	more := len(items) == int(limit)
	writeJSON(w, 200, map[string]any{"items": items, "has_more": more})
}

var callMetaKeys = map[string]int{"call_id": 64, "number": 40, "name": 120, "direction": 16, "queue": 80, "started_at": 40, "duration_sec": 0}

func (s *Server) postMessage(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var b struct {
		Body     string         `json:"body"`
		ReplyTo  *string        `json:"reply_to"`
		ClientID *string        `json:"client_id"`
		FileIDs  []string       `json:"file_ids"`
		Kind     string         `json:"kind"`
		Meta     map[string]any `json:"meta"`
		// Channels: thread_root answers a post; subject heads a new post. Any text: priority.
		ThreadRoot *string `json:"thread_root"`
		Subject    *string `json:"subject"`
		Priority   string  `json:"priority"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Body = strings.TrimRight(strings.ToValidUTF8(b.Body, ""), " \t\r\n")
	b.Body = strings.TrimLeft(b.Body, "\r\n")
	if b.Kind == "" {
		b.Kind = "text"
	}
	if b.Kind != "text" && b.Kind != "call" && b.Kind != "meeting" {
		invalid(w, "kind", "Kind is text, call or meeting.")
		return
	}
	switch b.Priority {
	case "", "normal", "important", "urgent":
	default:
		invalid(w, "priority", "Priority is normal, important or urgent.")
		return
	}
	if b.Priority != "" && b.Priority != "normal" && b.Kind != "text" {
		invalid(w, "priority", "Only messages can be marked important or urgent.")
		return
	}
	if b.Subject != nil {
		b.Subject = nilIfEmpty(cleanText(*b.Subject))
		if b.Subject != nil && runes(*b.Subject) > 120 {
			invalid(w, "subject", "Use a subject of up to 120 characters.")
			return
		}
	}
	if b.ThreadRoot != nil && !uuidRe.MatchString(*b.ThreadRoot) {
		invalid(w, "thread_root", "Unknown post.")
		return
	}
	if b.ThreadRoot != nil && b.Subject != nil {
		invalid(w, "subject", "Replies have no subject.")
		return
	}
	if runes(b.Body) > maxBodyText {
		invalid(w, "body", fmt.Sprintf("Messages can be up to %d characters.", maxBodyText))
		return
	}
	if len(b.FileIDs) > 10 {
		invalid(w, "file_ids", "Send up to 10 files at a time.")
		return
	}
	for _, f := range b.FileIDs {
		if !uuidRe.MatchString(f) {
			invalid(w, "file_ids", "Unknown file.")
			return
		}
	}
	b.FileIDs = uniq(b.FileIDs, "")
	if b.Kind == "text" && strings.TrimSpace(b.Body) == "" && len(b.FileIDs) == 0 {
		invalid(w, "body", "Write a message or attach a file.")
		return
	}
	if b.Kind == "text" && len(b.Meta) > 0 {
		invalid(w, "meta", "Only call and meeting cards carry details.")
		return
	}
	if b.Kind == "meeting" {
		code, _ := b.Meta["code"].(string)
		title, _ := b.Meta["title"].(string)
		if !meetingCodeRe.MatchString(code) || runes(title) > 120 || len(b.Meta) > 2 || (b.Meta["title"] != nil && title == "") {
			invalid(w, "meta", "A meeting card has the meeting code and an optional title.")
			return
		}
	}
	if b.Kind == "call" {
		for k, v := range b.Meta {
			max, ok := callMetaKeys[k]
			if !ok {
				invalid(w, "meta", "Unknown call detail "+k+".")
				return
			}
			switch x := v.(type) {
			case string:
				if max == 0 || runes(x) > max {
					invalid(w, "meta", "Call detail "+k+" is too long.")
					return
				}
			case float64:
				if max != 0 || x < 0 || x > 1e7 {
					invalid(w, "meta", "Call detail "+k+" is not valid.")
					return
				}
			default:
				invalid(w, "meta", "Call detail "+k+" is not valid.")
				return
			}
		}
		if b.Meta["number"] == nil && b.Meta["call_id"] == nil {
			invalid(w, "meta", "A call card needs the call or the number.")
			return
		}
	}
	if b.ReplyTo != nil && !uuidRe.MatchString(*b.ReplyTo) {
		invalid(w, "reply_to", "Unknown message.")
		return
	}
	if b.ClientID != nil && (len(*b.ClientID) == 0 || len(*b.ClientID) > 64) {
		invalid(w, "client_id", "client_id is 1 to 64 characters.")
		return
	}

	var m store.Message
	var members []string
	dup := false
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "announcement" && role != "owner" {
			return forbid("Only the channel's owners can post here. You can react to posts.")
		}
		if kind != "channel" && (b.ThreadRoot != nil || b.Subject != nil) {
			return errNotChannel
		}
		if b.ClientID != nil {
			if m, err = tx.MessageByClientID(r.Context(), id, c.UserID, *b.ClientID); err == nil {
				dup = true
				return nil
			} else if !errors.Is(err, store.ErrNotFound) {
				return err
			}
		}
		if members, err = tx.Members(r.Context(), id); err != nil {
			return err
		}
		me := c.UserID
		mid, err := tx.InsertMessage(r.Context(), store.NewMessage{
			Conversation: id, Sender: &me, Kind: b.Kind, Body: b.Body, ReplyTo: b.ReplyTo,
			Mentions: mentionsIn(b.Body, members), Meta: b.Meta, ClientID: b.ClientID, FileIDs: b.FileIDs,
			ThreadRoot: b.ThreadRoot, Subject: b.Subject, Priority: b.Priority,
		})
		if err != nil {
			return err
		}
		m, err = tx.Message(r.Context(), id, mid)
		return err
	})
	if errors.Is(err, errNotChannel) {
		invalid(w, "thread_root", "Threads and subjects are for channel posts.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if dup {
		writeJSON(w, 200, m)
		return
	}
	s.Hub.ToUsers(c.TenantID, members, "message.created", map[string]any{"conversation_id": id, "message": m})
	if m.ThreadRoot != nil {
		s.threadUpdated(r.Context(), c, id, *m.ThreadRoot, members)
	}
	s.Bus.Publish(c.TenantID, "collab.message.created", "conversation/"+id, map[string]any{
		"conversation_id": id, "message_id": m.ID, "seq": m.Seq, "sender_id": c.UserID, "kind": m.Kind,
		"mentions": m.Mentions, "has_files": len(m.Files) > 0, "member_count": len(members),
	})
	writeJSON(w, 201, m)
}

func (s *Server) editMessage(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, mid := r.PathValue("id"), r.PathValue("mid")
	var b struct {
		Body    string  `json:"body"`
		Subject *string `json:"subject"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Body = strings.TrimSpace(strings.ToValidUTF8(b.Body, ""))
	setSubject := b.Subject != nil
	if b.Subject != nil {
		b.Subject = nilIfEmpty(cleanText(*b.Subject))
		if b.Subject != nil && runes(*b.Subject) > 120 {
			invalid(w, "subject", "Use a subject of up to 120 characters.")
			return
		}
	}
	if runes(b.Body) > maxBodyText {
		invalid(w, "body", fmt.Sprintf("Messages can be up to %d characters.", maxBodyText))
		return
	}
	var m store.Message
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		if members, err = tx.Members(r.Context(), id); err != nil {
			return err
		}
		cur, err := tx.Message(r.Context(), id, mid)
		if err != nil {
			return err
		}
		if b.Body == "" && len(cur.Files) == 0 {
			return errEmptyEdit
		}
		if setSubject && cur.ThreadRoot != nil {
			return errNotChannel
		}
		if err := tx.EditMessage(r.Context(), id, mid, c.UserID, b.Body, mentionsIn(b.Body, members), b.Subject, setSubject); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return forbid("You can edit only your own messages.")
			}
			return err
		}
		m, err = tx.Message(r.Context(), id, mid)
		return err
	})
	if errors.Is(err, errEmptyEdit) {
		invalid(w, "body", "A message can't be empty. Delete it instead.")
		return
	}
	if errors.Is(err, errNotChannel) {
		invalid(w, "subject", "Only channel posts have a subject.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, members, "message.updated", map[string]any{"conversation_id": id, "message": m})
	if m.ThreadRoot != nil {
		s.threadUpdated(r.Context(), c, id, *m.ThreadRoot, members)
	}
	s.Bus.Publish(c.TenantID, "collab.message.updated", "conversation/"+id, map[string]any{"conversation_id": id, "message_id": mid})
	writeJSON(w, 200, m)
}

var errEmptyEdit = errors.New("empty edit")

var errNotChannel = errors.New("not a channel")

var meetingCodeRe = regexp.MustCompile(`^[a-z]{3}-?[a-z]{4}-?[a-z]{3}$`)

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// threadUpdated sends a post's new thread summary (count, repliers, newest replies) to the channel.
func (s *Server) threadUpdated(ctx context.Context, c caller, conv, root string, members []string) {
	var post store.Message
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		var err error
		post, err = tx.Post(ctx, conv, root)
		return err
	})
	if err == nil {
		s.Hub.ToUsers(c.TenantID, members, "thread.updated", map[string]any{"conversation_id": conv, "post": post})
	}
}

func (s *Server) deleteMessage(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, mid := r.PathValue("id"), r.PathValue("mid")
	var m store.Message
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		// Group owners and supervisors may remove anyone's message in a group or channel.
		moderator := kind != "direct" && (role == "owner" || c.Supervisor())
		if err := tx.DeleteMessage(r.Context(), id, mid, c.UserID, moderator); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				if _, e := tx.Message(r.Context(), id, mid); e == nil {
					return forbid("You can delete only your own messages.")
				}
			}
			return err
		}
		if members, err = tx.Members(r.Context(), id); err != nil {
			return err
		}
		m, err = tx.Message(r.Context(), id, mid)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, members, "message.deleted", map[string]any{"conversation_id": id, "message": m})
	if m.ThreadRoot != nil {
		s.threadUpdated(r.Context(), c, id, *m.ThreadRoot, members)
	}
	s.Bus.Publish(c.TenantID, "collab.message.deleted", "conversation/"+id, map[string]any{"conversation_id": id, "message_id": mid})
	w.WriteHeader(204)
}

func (s *Server) react(w http.ResponseWriter, r *http.Request, on bool) {
	c := who(r)
	id, mid := r.PathValue("id"), r.PathValue("mid")
	emoji, err := url.PathUnescape(r.PathValue("emoji"))
	if err != nil || emoji == "" || runes(emoji) > 8 || len(emoji) > 16 || strings.ContainsAny(emoji, "<>&\"'/ ") {
		invalid(w, "emoji", "Pick one emoji.")
		return
	}
	var m store.Message
	var members []string
	err = s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		if err := tx.React(r.Context(), id, mid, c.UserID, emoji, on); err != nil {
			return err
		}
		var err error
		if members, err = tx.Members(r.Context(), id); err != nil {
			return err
		}
		m, err = tx.Message(r.Context(), id, mid)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, members, "reaction.changed", map[string]any{
		"conversation_id": id, "message_id": mid, "reactions": m.Reactions, "user_id": c.UserID, "emoji": emoji, "added": on,
	})
	w.WriteHeader(204)
}

func (s *Server) putReaction(w http.ResponseWriter, r *http.Request)    { s.react(w, r, true) }
func (s *Server) deleteReaction(w http.ResponseWriter, r *http.Request) { s.react(w, r, false) }

// ---- files --------------------------------------------------------------------

// inlineTypes are shown in the browser; everything else downloads.
var inlineTypes = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true}

func safeName(n string) string {
	n = path.Base(strings.ReplaceAll(cleanText(n), "\\", "/"))
	n = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`"<>|:*?`, r) {
			return '_'
		}
		return r
	}, n)
	if n == "" || n == "." || n == "/" {
		n = "file"
	}
	if runes(n) > 200 {
		ext := path.Ext(n)
		if runes(ext) > 20 {
			ext = ""
		}
		n = string([]rune(n)[:200-runes(ext)]) + ext
	}
	return n
}

func (s *Server) uploadFile(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	name := safeName(r.URL.Query().Get("filename"))
	ctype, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || ctype == "" || len(ctype) > 255 {
		ctype = "application/octet-stream"
	}
	if r.ContentLength > maxFileSize {
		problem(w, 413, "file_too_large", "File too large", "Files can be up to 10 MB.")
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxFileSize+1))
	if err != nil {
		problem(w, 400, "upload_failed", "Upload failed", "")
		return
	}
	if len(data) > maxFileSize {
		problem(w, 413, "file_too_large", "File too large", "Files can be up to 10 MB.")
		return
	}
	if len(data) == 0 {
		invalid(w, "file", "The file is empty.")
		return
	}
	// Trust the bytes, not the label, for what we show inline.
	sniffed := http.DetectContentType(data)
	if strings.HasPrefix(ctype, "image/") && !strings.HasPrefix(sniffed, "image/") {
		ctype = "application/octet-stream"
	}
	var wp, hp *int
	if strings.HasPrefix(ctype, "image/") {
		if cfg, _, err := image.DecodeConfig(bytes.NewReader(data)); err == nil {
			wp, hp = &cfg.Width, &cfg.Height
		}
	}
	var f store.FileRef
	err = s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind == "announcement" && role != "owner" {
			return forbid("Only the channel's owners can post here.")
		}
		f, err = tx.InsertFile(r.Context(), id, c.UserID, name, ctype, data, wp, hp)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, f)
}

func (s *Server) getFile(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, fid := r.PathValue("id"), r.PathValue("fid")
	var f store.FileRef
	var data []byte
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		f, data, err = tx.File(r.Context(), id, fid, c.UserID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	disp := "attachment"
	if inlineTypes[f.ContentType] && r.URL.Query().Get("download") != "1" {
		disp = "inline"
	}
	ctype := f.ContentType
	if disp == "attachment" {
		ctype = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disp, map[string]string{"filename": f.Filename}))
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.WriteHeader(200)
	_, _ = w.Write(data)
}

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	q := cleanText(r.URL.Query().Get("q"))
	conv := r.URL.Query().Get("conversation_id")
	if conv != "" && !uuidRe.MatchString(conv) {
		problem(w, 400, "invalid_parameter", "conversation_id is not valid", "")
		return
	}
	if runes(q) < 2 || runes(q) > 100 {
		invalid(w, "q", "Search with 2 to 100 characters.")
		return
	}
	limit, ok := intParam(w, r, "limit", 30, 1, 100)
	if !ok {
		return
	}
	var hits []store.SearchHit
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		hits, err = tx.Search(r.Context(), c.UserID, q, conv, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": hits, "next_cursor": nil})
}
