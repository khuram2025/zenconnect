package engine

import (
	"context"
	"io"
	"log/slog"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// The two functions below run the product's own summary and suggested reply on a given conversation, without a
// call and without storing anything. cmd/accuracy measures them.

// MeasureSummary writes the after-call summary of a transcript. ok is false when the model gave none and the
// product would fall back to notes taken from the transcript.
func MeasureSummary(ctx context.Context, gw *gateway.Client, tid, callID string, segs []store.Segment, st store.Settings) (store.Summary, bool) {
	e := &Engine{Gateway: gw, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	return e.modelSummary(ctx, tid, store.Conversation{CallID: callID}, segs, st)
}

// MeasureReply suggests the reply to the last segment, with st's knowledge base. Source "model" is the model's
// reply; "knowledge" is the passage the product shows when the model is late or fails.
func MeasureReply(ctx context.Context, st *store.Store, gw *gateway.Client, tid, callID string, segs []store.Segment, set store.Settings) (store.Suggestion, bool) {
	e := &Engine{Store: st, Gateway: gw, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	lc := &liveConv{tid: tid, conv: store.Conversation{CallID: callID}, settings: set, recent: segs, detected: map[string]Chip{}}
	return e.makeReply(ctx, lc, segs[len(segs)-1], nil)
}
