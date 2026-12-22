package accuracy

import (
	"context"
	"encoding/json"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge/kbtest"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// LoadKnowledge puts the 50 synthetic help articles into a company of a throwaway database, through the product's
// own indexer, and returns the article of each document id.
func LoadKnowledge(ctx context.Context, st *store.Store, tid string) (map[string]string, error) {
	docs, _, err := kbtest.LoadEval()
	if err != nil {
		return nil, err
	}
	col, err := st.KBDefaultCollection(ctx, tid)
	if err != nil {
		return nil, err
	}
	ix := &knowledge.Indexer{Store: st}
	keyOf := map[string]string{}
	for _, d := range docs {
		blocks, title, err := knowledge.Extract("markdown", []byte(d.Markdown))
		if err != nil {
			return nil, err
		}
		content, err := json.Marshal(blocks)
		if err != nil {
			return nil, err
		}
		doc, err := st.CreateKBDocument(ctx, tid, store.KBNewDocument{CollectionID: col, Title: title, SourceKind: "text", Format: "markdown",
			SizeBytes: int64(len(d.Markdown)), Lang: d.Lang, Content: content, ContentChars: len(d.Markdown), Publish: true})
		if err != nil {
			return nil, err
		}
		if _, err := ix.Index(ctx, tid, doc.ID); err != nil {
			return nil, err
		}
		keyOf[doc.ID] = d.Key
	}
	return keyOf, nil
}
