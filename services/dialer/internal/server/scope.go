package server

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/khuram2025/zenconnect/services/dialer/internal/auth"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

// A supervisor limited to their own queues (migration 115) sees and runs the campaigns that use those queues. Any
// other campaign, also one without a queue (an AI agent campaign with nobody to take over), answers 404 and counts in
// none of their figures. Do-not-call lists and country packs belong to no queue and stay as they were.

type scoper interface {
	SupervisorQueues(ctx context.Context, tid, user string) (limited bool, queues []string, err error)
	CampaignQueue(ctx context.Context, tid, id string) (string, error)
}

type scopeKey struct{}

type scope struct {
	queues []string // never nil: no queue, no campaign
	// ownWork: the campaign is not theirs, but they are an agent too and this is a request agents make.
	ownWork bool
}

func scopeFrom(ctx context.Context) *scope {
	sc, _ := ctx.Value(scopeKey{}).(*scope)
	return sc
}

// scopeQueues is nil for the whole company.
func scopeQueues(ctx context.Context) []string {
	if sc := scopeFrom(ctx); sc != nil {
		return sc.queues
	}
	return nil
}

// scopeOf looks the caller up; nil: not limited. ok is false for a campaign they may not see.
func (s *Server) scopeOf(r *http.Request, c *auth.Claims, tid string) (sc *scope, ok bool, err error) {
	if c.IsService() || !c.HasRole("supervisor") || c.HasRole("tenant_admin") || c.HasRole("platform_admin") || !store.ValidUUID(c.Subject) {
		return nil, true, nil
	}
	from := s.Scopes
	if from == nil {
		from = s.Store
	}
	limited, queues, err := from.SupervisorQueues(r.Context(), tid, c.Subject)
	if err != nil || !limited {
		return nil, err == nil, err
	}
	sc = &scope{queues: append([]string{}, queues...)}
	if !strings.Contains(r.Pattern, "/campaigns/{id}") {
		return sc, true, nil
	}
	q, err := from.CampaignQueue(r.Context(), tid, r.PathValue("id"))
	if err != nil {
		return nil, false, err
	}
	if q != "" && slices.Contains(sc.queues, q) {
		return sc, true, nil
	}
	sc.ownWork = c.HasRole("agent") && agentRequest(r.Pattern)
	return sc, sc.ownWork, nil
}

// agentRequest: what an agent asks for while working a campaign (see the agent routes in Handler).
func agentRequest(pattern string) bool {
	return strings.Contains(pattern, "/preview/") || strings.HasSuffix(pattern, "/disposition") ||
		(strings.HasPrefix(pattern, "GET ") && strings.HasSuffix(pattern, "/campaigns/{id}"))
}
