package server

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/khuram2025/zenconnect/services/acd/internal/auth"
	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

// A supervisor limited to their own queues (migration 115) gets those queues, their agents and their contacts.
// Other queues and agents answer 404, as if they did not exist.

type scopeKey struct{}

// scopeFrom is nil for the whole company.
func scopeFrom(ctx context.Context) *store.Scope {
	sc, _ := ctx.Value(scopeKey{}).(*store.Scope)
	return sc
}

// scopeOf looks the caller up. Services, administrators and people who are not supervisors are not limited here.
func (s *Server) scopeOf(ctx context.Context, c *auth.Claims, tid string) (*store.Scope, error) {
	if c.IsService() || !c.HasRole("supervisor") || c.HasRole("tenant_admin") || c.HasRole("platform_admin") || !store.ValidUUID(c.Subject) {
		return nil, nil
	}
	if s.Scope != nil {
		return s.Scope(ctx, tid, c.Subject)
	}
	return s.Store.SupervisorScope(ctx, tid, c.Subject)
}

// pathInScope checks the queue or agent named in the path, for every route below it.
func pathInScope(sc *store.Scope, r *http.Request) bool {
	id := r.PathValue("id")
	switch {
	case sc == nil:
		return true
	case strings.Contains(r.Pattern, "/queues/{id}"):
		return sc.Queues[id]
	case strings.Contains(r.Pattern, "/agents/{id}"):
		return sc.Agents[id]
	}
	return true
}

func scopedQueues(sc *store.Scope, qs []store.Queue) []store.Queue {
	if sc == nil {
		return qs
	}
	return keep(qs, func(q store.Queue) bool { return sc.Queues[q.ID] })
}

func scopedAgents(sc *store.Scope, as []store.Agent) []store.Agent {
	if sc == nil {
		return as
	}
	return keep(as, func(a store.Agent) bool { return sc.Agents[a.ID] })
}

// scopedView leaves out the names of queues the supervisor does not see.
func scopedView(sc *store.Scope, v engine.AgentView) engine.AgentView {
	if sc != nil {
		v.QueueIDs = keep(v.QueueIDs, func(id string) bool { return sc.Queues[id] })
	}
	return v
}

// scopedSnapshot keeps a contact that waits in one of the queues or is with one of the agents, like the live view.
func scopedSnapshot(sc *store.Scope, s engine.Snapshot) engine.Snapshot {
	if sc == nil {
		return s
	}
	s.Queues = keep(s.Queues, func(q engine.QueueStats) bool { return sc.Queues[q.QueueID] })
	s.Agents = keep(s.Agents, func(a engine.AgentView) bool { return sc.Agents[a.AgentID] })
	for i := range s.Agents {
		s.Agents[i] = scopedView(sc, s.Agents[i])
	}
	s.Contacts = keep(s.Contacts, func(c engine.ContactView) bool {
		return sc.Queues[c.QueueID] || (c.AgentID != nil && sc.Agents[*c.AgentID])
	})
	return s
}

// keep returns a new, never nil slice.
func keep[T any](in []T, ok func(T) bool) []T {
	return slices.DeleteFunc(append([]T{}, in...), func(v T) bool { return !ok(v) })
}
