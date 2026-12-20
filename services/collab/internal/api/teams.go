package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/khuram2025/zenconnect/services/collab/internal/store"
)

// Teams and channels (migration 133), the Files tab, the Activity feed and saved messages (134).

const maxTeamMembers = 1000

var teamColors = map[string]bool{"indigo": true, "violet": true, "sky": true, "teal": true, "emerald": true, "amber": true, "rose": true, "slate": true}

// notifyTeam tells a team's members that the team changed (they reload teams and conversations).
func (s *Server) notifyTeam(tid, typ, team string, users []string) {
	s.Hub.ToUsers(tid, users, typ, map[string]any{"team_id": team})
	s.Bus.Publish(tid, "collab."+typ, "team/"+team, map[string]any{"team_id": team})
}

func (s *Server) listTeams(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	discover := r.URL.Query().Get("discover") == "true"
	var items []store.Team
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		items, err = tx.Teams(r.Context(), c.UserID, discover)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (s *Server) team(ctx context.Context, c caller, id string) (store.Team, error) {
	var t store.Team
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		var err error
		t, err = tx.Team(ctx, c.UserID, id)
		return err
	})
	return t, err
}

func (s *Server) getTeam(w http.ResponseWriter, r *http.Request) {
	t, err := s.team(r.Context(), who(r), r.PathValue("team_id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, t)
}

type teamBody struct {
	Name        *string  `json:"name"`
	Description *string  `json:"description"`
	Visibility  *string  `json:"visibility"`
	Color       *string  `json:"color"`
	UserIDs     []string `json:"user_ids"`
	descSet     bool
}

// check cleans and validates a team's fields; for a new team the name is required.
func (b *teamBody) check(w http.ResponseWriter, create bool) bool {
	if b.Name != nil {
		n := cleanText(*b.Name)
		b.Name = &n
	}
	if (create || b.Name != nil) && (b.Name == nil || *b.Name == "" || runes(*b.Name) > 80) {
		invalid(w, "name", "Give the team a name of up to 80 characters.")
		return false
	}
	if b.Description != nil {
		b.descSet = true
		b.Description = nilIfEmpty(cleanText(*b.Description))
		if b.Description != nil && runes(*b.Description) > 500 {
			invalid(w, "description", "Use 500 characters or fewer.")
			return false
		}
	}
	if b.Visibility != nil && *b.Visibility != "public" && *b.Visibility != "private" {
		invalid(w, "visibility", "Visibility is public or private.")
		return false
	}
	if b.Color != nil && !teamColors[*b.Color] {
		invalid(w, "color", "Pick one of the team colours.")
		return false
	}
	for _, u := range b.UserIDs {
		if !uuidRe.MatchString(u) {
			invalid(w, "user_ids", "Unknown person.")
			return false
		}
	}
	return true
}

func (s *Server) createTeam(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b teamBody
	if !decode(w, r, &b) || !b.check(w, true) {
		return
	}
	others := uniq(b.UserIDs, c.UserID)
	if len(others)+1 > maxTeamMembers {
		invalid(w, "user_ids", fmt.Sprintf("A team can have up to %d people.", maxTeamMembers))
		return
	}
	n := store.NewTeam{Name: *b.Name, Description: b.Description, Visibility: "private", Color: "indigo", CreatedBy: c.UserID, Members: others}
	if b.Visibility != nil {
		n.Visibility = *b.Visibility
	}
	if b.Color != nil {
		n.Color = *b.Color
	}
	var id, general string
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
		if id, general, err = tx.CreateTeam(r.Context(), n); err != nil {
			return err
		}
		me := c.UserID
		_, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: general, Sender: &me, Kind: "system",
			Meta: map[string]any{"action": "team_created", "title": n.Name}})
		return err
	})
	switch {
	case errors.Is(err, errUnknownPerson):
		invalid(w, "user_ids", "One of these people is not an active user here.")
		return
	case errors.Is(err, store.ErrConflict):
		invalid(w, "name", "A team with this name already exists.")
		return
	case err != nil:
		s.fail(w, r, err)
		return
	}
	t, err := s.team(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	users := append([]string{c.UserID}, others...)
	s.notifyTeam(c.TenantID, "team.created", id, users)
	s.notifyConv(c.TenantID, "conversation.created", general, users)
	writeJSON(w, 201, t)
}

// teamOwner checks the caller is an owner of the team (members get 403, others 404).
func teamOwner(tx *store.Tx, ctx context.Context, c caller, team string) error {
	role, vis, err := tx.TeamRole(ctx, c.UserID, team)
	if err != nil {
		return err
	}
	if role == "" && vis != "public" {
		return store.ErrNotFound
	}
	if role != "owner" {
		return forbid("Only the team's owners can do this.")
	}
	return nil
}

func (s *Server) patchTeam(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("team_id")
	var b teamBody
	if !decode(w, r, &b) || !b.check(w, false) {
		return
	}
	if len(b.UserIDs) > 0 {
		invalid(w, "user_ids", "Add people with the members call.")
		return
	}
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if err := teamOwner(tx, r.Context(), c, id); err != nil {
			return err
		}
		if err := tx.UpdateTeam(r.Context(), id, b.Name, b.Description, b.Visibility, b.Color, b.descSet); err != nil {
			return err
		}
		var err error
		members, err = tx.TeamMemberIDs(r.Context(), id)
		return err
	})
	if errors.Is(err, store.ErrConflict) {
		invalid(w, "name", "A team with this name already exists.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.notifyTeam(c.TenantID, "team.updated", id, members)
	t, err := s.team(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, t)
}

func (s *Server) deleteTeam(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("team_id")
	var members, channels []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if err := teamOwner(tx, r.Context(), c, id); err != nil {
			return err
		}
		var err error
		if members, err = tx.TeamMemberIDs(r.Context(), id); err != nil {
			return err
		}
		if channels, err = tx.TeamChannels(r.Context(), id); err != nil {
			return err
		}
		return tx.DeleteTeam(r.Context(), id)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	for _, ch := range channels {
		s.Hub.ToUsers(c.TenantID, members, "conversation.removed", map[string]any{"conversation_id": ch})
	}
	s.notifyTeam(c.TenantID, "team.removed", id, members)
	w.WriteHeader(204)
}

func (s *Server) addTeamMembers(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("team_id")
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
	var members, added []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if err := teamOwner(tx, r.Context(), c, id); err != nil {
			return err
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
		cur, err := tx.TeamMemberIDs(r.Context(), id)
		if err != nil {
			return err
		}
		if len(uniq(append(cur, add...), "")) > maxTeamMembers {
			return store.ErrTooMany
		}
		if added, err = tx.AddTeamMembers(r.Context(), id, add); err != nil {
			return err
		}
		members, err = tx.TeamMemberIDs(r.Context(), id)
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
	s.notifyTeam(c.TenantID, "team.updated", id, members)
	t, err := s.team(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(added) > 0 {
		s.Hub.ToUsers(c.TenantID, added, "team.created", map[string]any{"team_id": id})
	}
	writeJSON(w, 200, t)
}

func (s *Server) joinTeam(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("team_id")
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		role, vis, err := tx.TeamRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if role != "" {
			return nil
		}
		if vis != "public" {
			return store.ErrNotFound
		}
		if _, err := tx.AddTeamMembers(r.Context(), id, []string{c.UserID}); err != nil {
			return err
		}
		members, err = tx.TeamMemberIDs(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if members != nil {
		s.notifyTeam(c.TenantID, "team.updated", id, members)
	}
	t, err := s.team(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, t)
}

func (s *Server) patchTeamMember(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, target := r.PathValue("team_id"), r.PathValue("user_id")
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
		if err := teamOwner(tx, r.Context(), c, id); err != nil {
			return err
		}
		if err := tx.SetTeamRole(r.Context(), id, target, b.Role); err != nil {
			return err
		}
		var err error
		members, err = tx.TeamMemberIDs(r.Context(), id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.notifyTeam(c.TenantID, "team.updated", id, members)
	w.WriteHeader(204)
}

func (s *Server) removeTeamMember(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, target := r.PathValue("team_id"), r.PathValue("user_id")
	var members, channels []string
	deleted := false
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if target != c.UserID {
			if err := teamOwner(tx, r.Context(), c, id); err != nil {
				return err
			}
		} else if role, _, err := tx.TeamRole(r.Context(), c.UserID, id); err != nil {
			return err
		} else if role == "" {
			return store.ErrNotFound
		}
		var err error
		if channels, err = tx.TeamChannels(r.Context(), id); err != nil {
			return err
		}
		if deleted, err = tx.RemoveTeamMember(r.Context(), id, target); err != nil {
			return err
		}
		if !deleted {
			members, err = tx.TeamMemberIDs(r.Context(), id)
		}
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	for _, ch := range channels {
		s.Hub.ToUsers(c.TenantID, []string{target}, "conversation.removed", map[string]any{"conversation_id": ch})
	}
	s.Hub.ToUsers(c.TenantID, []string{target}, "team.removed", map[string]any{"team_id": id})
	if !deleted {
		s.notifyTeam(c.TenantID, "team.updated", id, members)
	}
	w.WriteHeader(204)
}

func (s *Server) createChannel(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	team := r.PathValue("team_id")
	var b struct {
		Name        string  `json:"name"`
		Description *string `json:"description"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Name = cleanText(b.Name)
	if b.Name == "" || runes(b.Name) > 50 {
		invalid(w, "name", "Give the channel a name of up to 50 characters.")
		return
	}
	if b.Description != nil {
		b.Description = nilIfEmpty(cleanText(*b.Description))
		if b.Description != nil && runes(*b.Description) > 250 {
			invalid(w, "description", "Use 250 characters or fewer.")
			return
		}
	}
	var id string
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		role, vis, err := tx.TeamRole(r.Context(), c.UserID, team)
		if err != nil {
			return err
		}
		if role == "" {
			if vis == "public" {
				return forbid("Join the team to add channels.")
			}
			return store.ErrNotFound
		}
		if id, err = tx.CreateChannel(r.Context(), team, b.Name, b.Description, c.UserID, false); err != nil {
			return err
		}
		me := c.UserID
		if _, err = tx.InsertMessage(r.Context(), store.NewMessage{Conversation: id, Sender: &me, Kind: "system",
			Meta: map[string]any{"action": "created", "title": b.Name}}); err != nil {
			return err
		}
		members, err = tx.Members(r.Context(), id)
		return err
	})
	if errors.Is(err, store.ErrConflict) {
		invalid(w, "name", "This team already has a channel with this name.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.notifyConv(c.TenantID, "conversation.created", id, members)
	cv, err := s.conv(r.Context(), c, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, cv)
}

// deleteConversation deletes a channel (team owners; not General). Chats are closed or left instead.
func (s *Server) deleteConversation(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	var members []string
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		kind, role, err := tx.MemberRole(r.Context(), c.UserID, id)
		if err != nil {
			return err
		}
		if kind != "channel" {
			return forbid("Only channels can be deleted. Leave a group or close a chat instead.")
		}
		if role != "owner" {
			return forbid("Only the team's owners can delete a channel.")
		}
		_, general, err := tx.ChannelInfo(r.Context(), id)
		if err != nil {
			return err
		}
		if general {
			return forbid("The General channel can't be deleted.")
		}
		if members, err = tx.Members(r.Context(), id); err != nil {
			return err
		}
		return tx.DeleteConversation(r.Context(), id)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, members, "conversation.removed", map[string]any{"conversation_id": id})
	s.Bus.Publish(c.TenantID, "collab.conversation.deleted", "conversation/"+id, map[string]any{"conversation_id": id})
	w.WriteHeader(204)
}

func (s *Server) listFiles(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id := r.PathValue("id")
	limit, ok := intParam(w, r, "limit", 100, 1, 200)
	if !ok {
		return
	}
	var items []store.SharedFile
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		items, err = tx.Files(r.Context(), id, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (s *Server) listActivity(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	limit, ok := intParam(w, r, "limit", 50, 1, 100)
	if !ok {
		return
	}
	var items []store.ActivityItem
	var seen *time.Time
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		items, seen, err = tx.Activity(r.Context(), c.UserID, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	unread := 0
	for _, it := range items {
		if it.Unread {
			unread++
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "unread": unread, "seen_at": seen})
}

func (s *Server) seeActivity(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error { return tx.SeeActivity(r.Context(), c.UserID) })
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, []string{c.UserID}, "activity.seen", map[string]any{})
	w.WriteHeader(204)
}

func (s *Server) listSaved(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	limit, ok := intParam(w, r, "limit", 100, 1, 200)
	if !ok {
		return
	}
	var items []store.Message
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		items, err = tx.Saved(r.Context(), c.UserID, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func (s *Server) setSaved(w http.ResponseWriter, r *http.Request, on bool) {
	c := who(r)
	id, mid := r.PathValue("id"), r.PathValue("mid")
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		return tx.SetSaved(r.Context(), c.UserID, id, mid, on)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, []string{c.UserID}, "saved.changed", map[string]any{"conversation_id": id, "message_id": mid, "saved": on})
	w.WriteHeader(204)
}

func (s *Server) putSaved(w http.ResponseWriter, r *http.Request)    { s.setSaved(w, r, true) }
func (s *Server) deleteSaved(w http.ResponseWriter, r *http.Request) { s.setSaved(w, r, false) }

// getMessage returns one message; a channel post comes with its thread summary and newest replies.
func (s *Server) getMessage(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	id, mid := r.PathValue("id"), r.PathValue("mid")
	var m store.Message
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if _, err := s.requireMember(r.Context(), tx, c, id, false); err != nil {
			return err
		}
		var err error
		m, err = tx.Post(r.Context(), id, mid)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, m)
}
