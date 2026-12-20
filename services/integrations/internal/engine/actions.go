package engine

import (
	"context"
	"errors"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// ErrNoTicketConnection: no enabled connection is set up to create tickets.
var ErrNoTicketConnection = errors.New("no enabled connection creates tickets")

// TicketResult is a created ticket and where it was made.
type TicketResult struct {
	connector.TicketRef
	ConnectionID string `json:"connection_id"`
	Connector    string `json:"connector"`
}

// CreateTicket opens a ticket on the first enabled connection (in the store's
// order) whose connector creates tickets and is configured for it. It does
// not fall through to a second system after a failure: one action, at most
// one ticket.
func (e *Engine) CreateTicket(ctx context.Context, tenantID string, req connector.TicketRequest) (TicketResult, error) {
	conns, err := e.opt.Store.EnabledConnections(ctx, tenantID)
	if err != nil {
		return TicketResult{}, err
	}
	for _, c := range conns {
		in, err := e.Instance(c)
		if err != nil || !in.man.Has(connector.CapTicketCreate) {
			continue
		}
		tc, ok := in.impl.(connector.TicketCreator)
		if !ok {
			continue
		}
		if ok, until := e.allow(c.ID); !ok {
			return TicketResult{}, connector.Errf(connector.KindUnreachable,
				"%s skipped until %s after repeated connection failures", c.Name, until.UTC().Format(time.RFC3339))
		}
		ref, err := tc.CreateTicket(ctx, req)
		if errors.Is(err, connector.ErrNotConfigured) {
			continue
		}
		e.record(c, err)
		if err != nil {
			return TicketResult{ConnectionID: c.ID, Connector: c.Connector}, err
		}
		return TicketResult{TicketRef: ref, ConnectionID: c.ID, Connector: c.Connector}, nil
	}
	return TicketResult{}, ErrNoTicketConnection
}
