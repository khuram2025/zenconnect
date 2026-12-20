package engine

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ErrNoRecordConnection: no enabled connection keeps this kind of record.
var ErrNoRecordConnection = errors.New("no enabled connection keeps these records")

// Records is one connection that keeps an object, chosen for one action.
type Records struct {
	ConnectionID string
	Connector    string
	Reader       connector.RecordReader
	Writer       connector.RecordWriter // nil when the connection cannot write
	e            *Engine
	conn         store.Connection
}

// RecordsFor picks the first enabled connection (in the store's order) whose
// connector keeps the object, and that can write it when write is true. The
// connection is pinned by id when connectionID is set (undo goes back to the
// system the action changed).
func (e *Engine) RecordsFor(ctx context.Context, tenantID, object string, write bool, connectionID string) (*Records, error) {
	conns, err := e.opt.Store.EnabledConnections(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	for _, c := range conns {
		if connectionID != "" && c.ID != connectionID {
			continue
		}
		in, err := e.Instance(c)
		if err != nil || !in.man.Has(connector.CapRecordRead) {
			continue
		}
		rd, ok := in.impl.(connector.RecordReader)
		if !ok || !slices.Contains(rd.Objects(), object) {
			continue
		}
		wr, _ := in.impl.(connector.RecordWriter)
		if !in.man.Has(connector.CapRecordWrite) {
			wr = nil
		}
		if write && wr == nil {
			continue
		}
		if ok, until := e.allow(c.ID); !ok {
			return nil, connector.Errf(connector.KindUnreachable,
				"%s skipped until %s after repeated connection failures", c.Name, until.UTC().Format(time.RFC3339))
		}
		return &Records{ConnectionID: c.ID, Connector: c.Connector, Reader: rd, Writer: wr, e: e, conn: c}, nil
	}
	return nil, ErrNoRecordConnection
}

// Done feeds the circuit breaker: remote failures count, answers do not
// (not found, version conflicts and refused fields are answers).
func (r *Records) Done(err error) {
	if errors.Is(err, connector.ErrRecordNotFound) || errors.Is(err, connector.ErrVersionConflict) ||
		connector.KindOf(err) == connector.KindInvalid {
		err = nil
	}
	r.e.record(r.conn, err)
}
