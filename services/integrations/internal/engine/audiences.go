package engine

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Campaign audiences from business systems (build plan P4-10).

// AudienceSystem is one enabled connection that offers customer lists, with its lists or why they could not
// be read.
type AudienceSystem struct {
	ConnectionID string               `json:"connection_id"`
	Connector    string               `json:"connector"`
	Name         string               `json:"name"`
	Status       string               `json:"status"` // ok, unreachable, auth_failed, error
	Error        string               `json:"error,omitempty"`
	Audiences    []connector.Audience `json:"audiences"`
}

// AudienceResult is one list's members.
type AudienceResult struct {
	ConnectionID string                     `json:"connection_id"`
	Connector    string                     `json:"connector"`
	System       string                     `json:"system"`
	AudienceID   string                     `json:"audience_id"`
	Name         string                     `json:"name"`
	Total        int                        `json:"total"`
	NoPhone      int                        `json:"no_phone"`
	Truncated    bool                       `json:"truncated"`
	Items        []connector.AudienceMember `json:"items"`
}

// ErrNoAudienceConnection: the connection does not exist, is off or offers no lists.
var ErrNoAudienceConnection = errors.New("no enabled connection with customer lists")

func (e *Engine) audienceSources(ctx context.Context, tenantID string) ([]store.Connection, []connector.AudienceSource, error) {
	conns, err := e.opt.Store.EnabledConnections(ctx, tenantID)
	if err != nil {
		return nil, nil, err
	}
	var cs []store.Connection
	var srcs []connector.AudienceSource
	for _, c := range conns {
		in, err := e.Instance(c)
		if err != nil || !in.man.Has(connector.CapAudiences) {
			continue
		}
		if src, ok := in.impl.(connector.AudienceSource); ok {
			cs, srcs = append(cs, c), append(srcs, src)
		}
	}
	return cs, srcs, nil
}

func statusOf(err error) string {
	switch connector.KindOf(err) {
	case connector.KindAuth:
		return "auth_failed"
	case connector.KindUnreachable:
		return "unreachable"
	}
	return "error"
}

// Audiences lists every enabled connection that offers customer lists, with its lists.
func (e *Engine) Audiences(ctx context.Context, tenantID string) ([]AudienceSystem, error) {
	cs, srcs, err := e.audienceSources(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	out := make([]AudienceSystem, 0, len(cs))
	for i, c := range cs {
		sys := AudienceSystem{ConnectionID: c.ID, Connector: c.Connector, Name: c.Name, Status: "ok", Audiences: []connector.Audience{}}
		if ok, until := e.allow(c.ID); !ok {
			sys.Status, sys.Error = "unreachable", "skipped until "+until.UTC().Format(time.RFC3339)+" after repeated connection failures"
			out = append(out, sys)
			continue
		}
		lctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		a, err := srcs[i].Audiences(lctx)
		cancel()
		e.record(c, err)
		if err != nil {
			sys.Status, sys.Error = statusOf(err), err.Error()
			e.Count(tenantID, c.ID, store.ActFailed, store.ActorPerson)
		} else {
			sys.Audiences = a
			e.Count(tenantID, c.ID, store.ActRead, store.ActorPerson)
		}
		out = append(out, sys)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// AudienceMembers reads up to limit members of one list of one connection.
func (e *Engine) AudienceMembers(ctx context.Context, tenantID, connectionID, audienceID string, limit int) (AudienceResult, error) {
	cs, srcs, err := e.audienceSources(ctx, tenantID)
	if err != nil {
		return AudienceResult{}, err
	}
	for i, c := range cs {
		if c.ID != connectionID {
			continue
		}
		if ok, until := e.allow(c.ID); !ok {
			return AudienceResult{}, connector.Errf(connector.KindUnreachable,
				"%s skipped until %s after repeated connection failures", c.Name, until.UTC().Format(time.RFC3339))
		}
		name := audienceID
		if list, err := srcs[i].Audiences(ctx); err == nil {
			for _, a := range list {
				if a.ID == audienceID {
					name = a.Name
				}
			}
		}
		lctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		defer cancel()
		items, total, noPhone, err := srcs[i].AudienceMembers(lctx, audienceID, limit)
		if errors.Is(err, connector.ErrRecordNotFound) {
			e.record(c, nil)
			return AudienceResult{}, err
		}
		e.record(c, err)
		if err != nil {
			e.Count(tenantID, c.ID, store.ActFailed, store.ActorPerson)
			return AudienceResult{}, err
		}
		e.Count(tenantID, c.ID, store.ActRead, store.ActorPerson)
		if items == nil {
			items = []connector.AudienceMember{}
		}
		return AudienceResult{ConnectionID: c.ID, Connector: c.Connector, System: c.Name, AudienceID: audienceID, Name: name,
			Total: total, NoPhone: noPhone, Truncated: total > len(items)+noPhone, Items: items}, nil
	}
	return AudienceResult{}, ErrNoAudienceConnection
}
