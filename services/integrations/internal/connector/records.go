package connector

import (
	"context"
	"errors"
)

// Records: the generic get / search / create / update capabilities the AI
// action framework uses (build plan P3-02). A connector that can read records
// declares CapRecordRead and implements RecordReader; one that can change them
// also declares CapRecordWrite and implements RecordWriter.
const (
	CapRecordRead  Capability = "record_read"
	CapRecordWrite Capability = "record_write"
)

// Record is one object in the remote system (a booking, a case, an order).
// Version changes on every update, so an update or an undo can refuse to
// overwrite a change someone else made in between.
type Record struct {
	Object  string         `json:"object"`
	ID      string         `json:"id"`
	Fields  map[string]any `json:"fields"`
	Version string         `json:"version,omitempty"`
	URL     string         `json:"url,omitempty"`
}

// RecordQuery filters a search: field equality only, at most Limit rows.
type RecordQuery struct {
	Where map[string]string
	Limit int
}

// RecordReader reads records. Objects lists the object names it knows.
type RecordReader interface {
	Objects() []string
	GetRecord(ctx context.Context, object, id string) (Record, error)
	SearchRecords(ctx context.Context, object string, q RecordQuery) ([]Record, error)
}

// RecordWriter changes records.
//
// CreateRecord must be idempotent on key: a second call with the same key
// returns the first record. UpdateRecord sets the given fields (nil deletes
// a field) when the record's version still equals ifVersion (empty: any
// version) and returns the record before and after the change; a different
// version is ErrVersionConflict.
type RecordWriter interface {
	CreateRecord(ctx context.Context, object string, fields map[string]any, key string) (Record, error)
	UpdateRecord(ctx context.Context, object, id string, fields map[string]any, ifVersion string) (before, after Record, err error)
}

var (
	// ErrRecordNotFound: no such record (or object) in the remote system.
	ErrRecordNotFound = errors.New("record not found")
	// ErrVersionConflict: the record changed since the version the caller saw.
	ErrVersionConflict = errors.New("the record changed in the meantime")
)
