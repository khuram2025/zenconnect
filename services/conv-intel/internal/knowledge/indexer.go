package knowledge

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Indexer builds the sections of documents that are pending (new, changed, re-index asked) or were
// embedded with another model: split, embed in batches, replace the sections in one transaction.
type Indexer struct {
	Store    *store.Store
	Embedder kbtext.Embedder
	Log      *slog.Logger
	Interval time.Duration // between scans when idle (default 5 s)
	Batch    int           // sections per embedding call (default 32)

	once sync.Once
	kick chan struct{}
}

func (ix *Indexer) init() {
	ix.once.Do(func() {
		ix.kick = make(chan struct{}, 1)
		if ix.Interval <= 0 {
			ix.Interval = 5 * time.Second
		}
		if ix.Batch <= 0 {
			ix.Batch = 32
		}
		if ix.Embedder == nil {
			ix.Embedder = kbtext.HashEmbedder{}
		}
		if ix.Log == nil {
			ix.Log = slog.Default()
		}
	})
}

// Kick asks for a scan now (after an upload).
func (ix *Indexer) Kick() {
	ix.init()
	select {
	case ix.kick <- struct{}{}:
	default:
	}
}

// Run scans until ctx ends.
func (ix *Indexer) Run(ctx context.Context) {
	ix.init()
	t := time.NewTicker(ix.Interval)
	defer t.Stop()
	for {
		n, err := ix.RunOnce(ctx)
		if err != nil && ctx.Err() == nil {
			ix.Log.Warn("knowledge indexer", "err", err)
		}
		if n > 0 {
			continue // more may be waiting
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-ix.kick:
		}
	}
}

// RunOnce indexes up to ten due documents and returns how many it built.
func (ix *Indexer) RunOnce(ctx context.Context) (int, error) {
	ix.init()
	due, err := ix.Store.KBDueIndex(ctx, ix.Embedder.Model(), 10)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, d := range due {
		ok, err := ix.Index(ctx, d.TenantID, d.DocumentID)
		if err != nil {
			ix.Log.Warn("knowledge document not indexed", "tenant", d.TenantID, "document", d.DocumentID, "err", err)
			if ferr := ix.Store.FailKBIndex(ctx, d.TenantID, d.DocumentID, err); ferr != nil {
				return n, ferr
			}
			continue
		}
		if ok {
			n++
		}
	}
	return n, nil
}

// Index builds one document's sections if it is due; ok is false when it was not.
func (ix *Indexer) Index(ctx context.Context, tid, id string) (ok bool, err error) {
	ix.init()
	model := ix.Embedder.Model()
	job, ok, err := ix.Store.ClaimKBIndex(ctx, tid, id, model)
	if err != nil || !ok {
		return false, err
	}
	var blocks []Block
	if err := json.Unmarshal(job.Content, &blocks); err != nil {
		return false, fmt.Errorf("stored text unreadable: %w", err)
	}
	sections := Split(job.Title, blocks)
	chunks := make([]store.KBChunkIn, len(sections))
	texts := make([]string, len(sections))
	for i, s := range sections {
		chunks[i] = store.KBChunkIn{Ord: s.Ord, Heading: s.Heading, Context: s.Context, Content: s.Content, Page: s.Page, Lang: s.Lang}
		texts[i] = s.Context + "\n" + s.Content
	}
	for i := 0; i < len(texts); i += ix.Batch {
		j := min(i+ix.Batch, len(texts))
		vecs, err := ix.Embedder.Embed(ctx, texts[i:j], kbtext.ForDocument)
		if err != nil {
			return false, fmt.Errorf("embedding: %w", err)
		}
		if len(vecs) != j-i {
			return false, fmt.Errorf("embedding: %d vectors for %d sections", len(vecs), j-i)
		}
		for k, v := range vecs {
			chunks[i+k].Embedding = v
		}
	}
	if err := ix.Store.SaveKBIndex(ctx, tid, id, job.Version, chunks, model); err != nil {
		return false, err
	}
	return true, nil
}
