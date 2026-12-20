package store

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
)

// Knowledge base (build plan P2-08, migrations 086-087, ADR 0028): knowledge sets, documents and
// their sections, and the hybrid search. The indexer (internal/knowledge) fills the sections.

// ErrInUse is returned when a knowledge set still holds documents, or is the company's default set.
var ErrInUse = errors.New("in use")

// KBCollection is a knowledge set.
type KBCollection struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	AllAgents   bool      `json:"all_agents"`
	Copilot     bool      `json:"copilot"`
	IsDefault   bool      `json:"is_default"`
	AgentIDs    []string  `json:"agent_ids"`
	Documents   int       `json:"documents"`
	Published   int       `json:"published"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// KBCollections lists the company's knowledge sets with their document counts.
func (s *Store) KBCollections(ctx context.Context, tid string) ([]KBCollection, error) {
	var out []KBCollection
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT k.id::text, k.name, k.description, k.all_agents, k.copilot, k.is_default,
			  coalesce((SELECT array_agg(a.agent_id ORDER BY a.agent_id) FROM kb_collection_agents a WHERE a.collection_id = k.id), '{}'),
			  (SELECT count(*) FROM kb_documents d WHERE d.collection_id = k.id AND d.status <> 'archived'),
			  (SELECT count(*) FROM kb_documents d WHERE d.collection_id = k.id AND d.status = 'published'),
			  k.created_at, k.updated_at
			FROM kb_collections k ORDER BY k.is_default DESC, lower(k.name)`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (KBCollection, error) {
			var c KBCollection
			return c, r.Scan(&c.ID, &c.Name, &c.Description, &c.AllAgents, &c.Copilot, &c.IsDefault, &c.AgentIDs, &c.Documents,
				&c.Published, &c.CreatedAt, &c.UpdatedAt)
		})
		return err
	})
	return out, mapErr(err)
}

// SaveKBCollection creates (empty ID) or updates a knowledge set and replaces its AI agent list.
func (s *Store) SaveKBCollection(ctx context.Context, tid string, c KBCollection, by string) (KBCollection, error) {
	if c.AgentIDs == nil {
		c.AgentIDs = []string{}
	}
	var id string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if c.ID == "" {
			err = tx.QueryRow(ctx, `INSERT INTO kb_collections (tenant_id, name, description, all_agents, copilot, created_by)
				VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`, tid, c.Name, c.Description, c.AllAgents, c.Copilot, nullIf(by)).Scan(&id)
		} else {
			err = tx.QueryRow(ctx, `UPDATE kb_collections SET name = $2, description = $3, all_agents = $4, copilot = $5, updated_at = now()
				WHERE id = $1 RETURNING id::text`, c.ID, c.Name, c.Description, c.AllAgents, c.Copilot).Scan(&id)
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM kb_collection_agents WHERE collection_id = $1 AND NOT (agent_id = ANY($2))`, id, c.AgentIDs); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO kb_collection_agents (tenant_id, collection_id, agent_id)
			SELECT $1, $2, a FROM unnest($3::text[]) a ON CONFLICT DO NOTHING`, tid, id, c.AgentIDs)
		return err
	})
	if err != nil {
		return KBCollection{}, mapErr(err)
	}
	all, err := s.KBCollections(ctx, tid)
	for _, k := range all {
		if k.ID == id {
			return k, err
		}
	}
	return KBCollection{}, ErrNotFound
}

// DeleteKBCollection removes an empty, non-default knowledge set.
func (s *Store) DeleteKBCollection(ctx context.Context, tid, id string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var def bool
		var docs int
		err := tx.QueryRow(ctx, `SELECT is_default, (SELECT count(*) FROM kb_documents d WHERE d.collection_id = k.id)
			FROM kb_collections k WHERE id = $1`, id).Scan(&def, &docs)
		if err != nil {
			return err
		}
		if def || docs > 0 {
			return ErrInUse
		}
		_, err = tx.Exec(ctx, `DELETE FROM kb_collections WHERE id = $1`, id)
		return err
	}))
}

// KBDefaultCollection returns the company's default knowledge set ("General"), making it if needed.
func (s *Store) KBDefaultCollection(ctx context.Context, tid string) (string, error) {
	var id string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT kb_default_collection($1)::text`, tid).Scan(&id)
	})
	return id, mapErr(err)
}

// KBDocument is a document in the knowledge base (without its text).
type KBDocument struct {
	ID             string     `json:"id"`
	CollectionID   string     `json:"collection_id"`
	CollectionName string     `json:"collection_name"`
	Title          string     `json:"title"`
	SourceKind     string     `json:"source_kind"`
	Format         string     `json:"format"`
	FileName       *string    `json:"file_name"`
	SourceURL      *string    `json:"source_url"`
	SizeBytes      int64      `json:"size_bytes"`
	SHA256         *string    `json:"sha256"`
	Lang           string     `json:"lang"`
	Tags           []string   `json:"tags"`
	ContentChars   int        `json:"content_chars"`
	Status         string     `json:"status"`
	IndexStatus    string     `json:"index_status"`
	IndexError     *string    `json:"index_error"`
	ChunkCount     int        `json:"section_count"`
	EmbeddingModel *string    `json:"embedding_model"`
	IndexedAt      *time.Time `json:"indexed_at"`
	Version        int        `json:"version"`
	ArticleID      *string    `json:"article_id"`
	CreatedBy      *string    `json:"created_by"`
	UpdatedBy      *string    `json:"updated_by"`
	PublishedBy    *string    `json:"published_by"`
	PublishedAt    *time.Time `json:"published_at"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

const kbDocCols = `d.id::text, d.collection_id::text, k.name, d.title, d.source_kind, d.format, d.file_name, d.source_url, d.size_bytes,
	d.sha256, d.lang, d.tags, d.content_chars, d.status, d.index_status, d.index_error, d.chunk_count, d.embedding_model, d.indexed_at,
	d.version, d.article_id::text, d.created_by, d.updated_by, d.published_by, d.published_at, d.created_at, d.updated_at`
const kbDocFrom = ` FROM kb_documents d JOIN kb_collections k ON k.id = d.collection_id`

func scanKBDoc(r pgx.Row) (KBDocument, error) {
	var d KBDocument
	err := r.Scan(&d.ID, &d.CollectionID, &d.CollectionName, &d.Title, &d.SourceKind, &d.Format, &d.FileName, &d.SourceURL, &d.SizeBytes,
		&d.SHA256, &d.Lang, &d.Tags, &d.ContentChars, &d.Status, &d.IndexStatus, &d.IndexError, &d.ChunkCount, &d.EmbeddingModel,
		&d.IndexedAt, &d.Version, &d.ArticleID, &d.CreatedBy, &d.UpdatedBy, &d.PublishedBy, &d.PublishedAt, &d.CreatedAt, &d.UpdatedAt)
	return d, err
}

// KBNewDocument is what an upload, a fetched page or typed text becomes.
type KBNewDocument struct {
	CollectionID string
	Title        string
	SourceKind   string // upload | web | text
	Format       string
	FileName     *string
	SourceURL    *string
	SHA256       *string
	SizeBytes    int64
	Lang         string
	Tags         []string
	Content      []byte // JSON array of blocks
	ContentChars int
	Publish      bool
	By           string
}

// CreateKBDocument stores a new document; the indexer builds its sections.
func (s *Store) CreateKBDocument(ctx context.Context, tid string, n KBNewDocument) (KBDocument, error) {
	if n.Tags == nil {
		n.Tags = []string{}
	}
	status := "draft"
	if n.Publish {
		status = "published"
	}
	var d KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO kb_documents (tenant_id, collection_id, title, source_kind, format, file_name, source_url,
			  size_bytes, sha256, lang, tags, content, content_chars, status, published_at, published_by, created_by, updated_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
			        CASE WHEN $14 = 'published' THEN now() END, CASE WHEN $14 = 'published' THEN $15 END, $15, $15)
			RETURNING id::text`, tid, n.CollectionID, n.Title, n.SourceKind, n.Format, n.FileName, n.SourceURL, n.SizeBytes, n.SHA256,
			n.Lang, n.Tags, n.Content, n.ContentChars, status, nullIf(n.By)).Scan(&id)
		if err != nil {
			return err
		}
		d, err = scanKBDoc(tx.QueryRow(ctx, `SELECT `+kbDocCols+kbDocFrom+` WHERE d.id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

// KBDocumentByID loads one document.
func (s *Store) KBDocumentByID(ctx context.Context, tid, id string) (KBDocument, error) {
	var d KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		d, err = scanKBDoc(tx.QueryRow(ctx, `SELECT `+kbDocCols+kbDocFrom+` WHERE d.id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

// KBDocumentForArticle returns the id of the document that mirrors an article.
func (s *Store) KBDocumentForArticle(ctx context.Context, tid, articleID string) (string, error) {
	var id string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT id::text FROM kb_documents WHERE article_id = $1`, articleID).Scan(&id)
	})
	return id, mapErr(err)
}

// KBDocumentFilter narrows the document list.
type KBDocumentFilter struct {
	CollectionID string
	Status       string // draft | published | archived | "" (all but archived)
	Query        string // title contains
	Limit        int
	Offset       int
}

// KBDocuments lists documents, newest change first.
func (s *Store) KBDocuments(ctx context.Context, tid string, f KBDocumentFilter) ([]KBDocument, error) {
	var out []KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+kbDocCols+kbDocFrom+`
			WHERE ($1 = '' OR d.collection_id::text = $1)
			  AND (CASE WHEN $2 = '' THEN d.status <> 'archived' ELSE d.status = $2 END)
			  AND ($3 = '' OR d.title ILIKE '%' || $3 || '%' OR d.file_name ILIKE '%' || $3 || '%')
			ORDER BY d.updated_at DESC, d.id LIMIT $4 OFFSET $5`, f.CollectionID, f.Status, f.Query, f.Limit, f.Offset)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (KBDocument, error) { return scanKBDoc(r) })
		return err
	})
	return out, mapErr(err)
}

// KBDocumentPatch changes a document's details. A new title or language re-indexes it.
type KBDocumentPatch struct {
	Title        *string
	CollectionID *string
	Lang         *string
	Tags         []string
}

// UpdateKBDocument applies a patch. Article documents change through the article API.
func (s *Store) UpdateKBDocument(ctx context.Context, tid, id string, p KBDocumentPatch, by string) (KBDocument, error) {
	var d KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var kind string
		if err := tx.QueryRow(ctx, `SELECT source_kind FROM kb_documents WHERE id = $1 FOR UPDATE`, id).Scan(&kind); err != nil {
			return err
		}
		if kind == "article" && (p.Title != nil || p.Lang != nil || p.Tags != nil) {
			return fmt.Errorf("%w: edit the article itself", ErrInUse)
		}
		_, err := tx.Exec(ctx, `UPDATE kb_documents SET
			  title = coalesce($2, title), collection_id = coalesce($3::uuid, collection_id), lang = coalesce($4, lang),
			  tags = coalesce($5, tags),
			  index_status = CASE WHEN ($2 IS NOT NULL AND $2 <> title) OR ($4 IS NOT NULL AND $4 <> lang) THEN 'pending' ELSE index_status END,
			  index_next_at = now(), updated_at = now(), updated_by = $6
			WHERE id = $1`, id, p.Title, p.CollectionID, p.Lang, p.Tags, nullIf(by))
		if err != nil {
			return err
		}
		d, err = scanKBDoc(tx.QueryRow(ctx, `SELECT `+kbDocCols+kbDocFrom+` WHERE d.id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

// SetKBDocumentStatus publishes (published), unpublishes (draft) or archives a document. Only
// published documents are searched. An article document follows its article's enabled flag.
func (s *Store) SetKBDocumentStatus(ctx context.Context, tid, id, status, by string) (KBDocument, error) {
	var d KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var art *string
		if err := tx.QueryRow(ctx, `SELECT article_id::text FROM kb_documents WHERE id = $1 FOR UPDATE`, id).Scan(&art); err != nil {
			return err
		}
		if art != nil {
			if status == "archived" {
				return fmt.Errorf("%w: delete or disable the article instead", ErrInUse)
			}
			if _, err := tx.Exec(ctx, `UPDATE insight_knowledge_articles SET enabled = $2, updated_at = now() WHERE id = $1`,
				*art, status == "published"); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE kb_documents SET status = $2,
			  published_at = CASE WHEN $2 = 'published' THEN now() ELSE published_at END,
			  published_by = CASE WHEN $2 = 'published' THEN $3 ELSE published_by END,
			  updated_at = now(), updated_by = $3
			WHERE id = $1`, id, status, nullIf(by))
		if err != nil {
			return err
		}
		d, err = scanKBDoc(tx.QueryRow(ctx, `SELECT `+kbDocCols+kbDocFrom+` WHERE d.id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

// ReindexKBDocument marks a document for the indexer.
func (s *Store) ReindexKBDocument(ctx context.Context, tid, id, by string) (KBDocument, error) {
	var d KBDocument
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE kb_documents SET index_status = 'pending', index_next_at = now(), index_attempts = 0,
			index_error = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`, id, nullIf(by))
		if err != nil {
			return err
		}
		if ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		d, err = scanKBDoc(tx.QueryRow(ctx, `SELECT `+kbDocCols+kbDocFrom+` WHERE d.id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

// DeleteKBDocument removes a document and its sections (an article document: the article too).
func (s *Store) DeleteKBDocument(ctx context.Context, tid, id string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var art *string
		if err := tx.QueryRow(ctx, `SELECT article_id::text FROM kb_documents WHERE id = $1`, id).Scan(&art); err != nil {
			return err
		}
		if art != nil {
			_, err := tx.Exec(ctx, `DELETE FROM insight_knowledge_articles WHERE id = $1`, *art)
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM kb_documents WHERE id = $1`, id)
		return err
	}))
}

// KBSection is one stored section of a document.
type KBSection struct {
	ID       string  `json:"id"`
	Ord      int     `json:"ord"`
	Heading  string  `json:"heading"`
	Content  string  `json:"content"`
	Page     *int    `json:"page"`
	Lang     string  `json:"lang"`
	Embedded bool    `json:"embedded"`
	Citation string  `json:"citation"`
	Model    *string `json:"embedding_model,omitempty"`
}

// KBSections lists a document's sections in order.
func (s *Store) KBSections(ctx context.Context, tid, docID string, limit int) ([]KBSection, error) {
	var out []KBSection
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var title string
		if err := tx.QueryRow(ctx, `SELECT title FROM kb_documents WHERE id = $1`, docID).Scan(&title); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT id::text, ord, heading, content, page, lang, embedding IS NOT NULL, embedding_model
			FROM kb_chunks WHERE document_id = $1 ORDER BY ord LIMIT $2`, docID, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (KBSection, error) {
			var c KBSection
			err := r.Scan(&c.ID, &c.Ord, &c.Heading, &c.Content, &c.Page, &c.Lang, &c.Embedded, &c.Model)
			c.Citation = KBCitation(title, c.Heading, c.Page)
			return c, err
		})
		return err
	})
	return out, mapErr(err)
}

// KBCitation is how an answer names its source: "Returns policy › Refund to card, p. 2".
func KBCitation(title, heading string, page *int) string {
	c := title
	if heading != "" && !strings.EqualFold(heading, title) {
		c += " › " + heading
	}
	if page != nil && *page > 0 {
		c += fmt.Sprintf(", p. %d", *page)
	}
	return c
}

// ---------- indexer support ----------

// KBDue is a document whose sections should be (re)built.
type KBDue struct{ TenantID, DocumentID string }

// KBDueIndex lists due documents across companies (ids only).
func (s *Store) KBDueIndex(ctx context.Context, model string, limit int) ([]KBDue, error) {
	rows, err := s.Pool.Query(ctx, `SELECT tenant_id::text, id::text FROM kb_due_index($1, $2)`, model, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (KBDue, error) {
		var j KBDue
		return j, r.Scan(&j.TenantID, &j.DocumentID)
	})
}

// KBIndexJob is what the indexer needs to build a document's sections.
type KBIndexJob struct {
	Title   string
	Content []byte
	Version int
}

// ClaimKBIndex marks a due document as indexing and returns its text; ok is false when another
// indexer took it or it is no longer due.
func (s *Store) ClaimKBIndex(ctx context.Context, tid, id, model string) (job KBIndexJob, ok bool, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `UPDATE kb_documents SET index_status = 'indexing', index_attempts = index_attempts + 1, updated_at = now()
			WHERE id = $1 AND ((index_status = 'pending' AND index_next_at <= now())
			   OR (index_status = 'indexing' AND updated_at < now() - interval '10 minutes')
			   OR (index_status = 'ready' AND chunk_count > 0 AND embedding_model IS DISTINCT FROM $2))
			RETURNING title, content, version`, id, model).Scan(&job.Title, &job.Content, &job.Version)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		ok = err == nil
		return err
	})
	return job, ok, mapErr(err)
}

// KBChunkIn is a section ready to store.
type KBChunkIn struct {
	Ord       int
	Heading   string
	Context   string
	Content   string
	Page      int
	Lang      string
	Embedding []float32
}

// SaveKBIndex replaces a document's sections, unless it changed since it was claimed (then it is
// left pending for the next round).
func (s *Store) SaveKBIndex(ctx context.Context, tid, id string, version int, chunks []KBChunkIn, model string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var cur int
		var st string
		if err := tx.QueryRow(ctx, `SELECT version, index_status FROM kb_documents WHERE id = $1 FOR UPDATE`, id).Scan(&cur, &st); err != nil {
			return err
		}
		if cur != version || st != "indexing" {
			return nil
		}
		if _, err := tx.Exec(ctx, `DELETE FROM kb_chunks WHERE document_id = $1`, id); err != nil {
			return err
		}
		b := &pgx.Batch{}
		for _, c := range chunks {
			var page *int
			if c.Page > 0 {
				p := c.Page
				page = &p
			}
			var emb []float32
			var m *string
			if len(c.Embedding) > 0 {
				emb, m = c.Embedding, &model
			}
			b.Queue(`INSERT INTO kb_chunks (tenant_id, document_id, ord, heading, context, content, page, lang, embedding, embedding_model)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, tid, id, c.Ord, c.Heading, c.Context, c.Content, page, c.Lang, emb, m)
		}
		if err := tx.SendBatch(ctx, b).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE kb_documents SET index_status = 'ready', index_error = NULL, chunk_count = $2,
			embedding_model = $3, indexed_at = now(), updated_at = now() WHERE id = $1`, id, len(chunks), model)
		return err
	}))
}

// FailKBIndex records a failed build; it is retried with backoff (1, 4, 9 ... minutes), five times.
func (s *Store) FailKBIndex(ctx context.Context, tid, id string, cause error) error {
	msg := trunc(cause.Error(), 500)
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE kb_documents SET
			  index_status = CASE WHEN index_attempts >= 5 THEN 'failed' ELSE 'pending' END,
			  index_error = $2, index_next_at = now() + make_interval(mins => index_attempts * index_attempts), updated_at = now()
			WHERE id = $1`, id, msg)
		return err
	}))
}

// ---------- search ----------

// SearchHit is a knowledge search result: the best section of one published document.
type SearchHit struct {
	// ArticleID is the article's id for documents that come from an article (copilot citations,
	// ADR 0010) and the document id for every other document.
	ArticleID    string     `json:"article_id"`
	DocumentID   string     `json:"document_id"`
	SectionID    string     `json:"section_id"`
	CollectionID string     `json:"collection_id"`
	Title        string     `json:"title"`
	Heading      string     `json:"heading"`
	Snippet      string     `json:"snippet"`
	Citation     string     `json:"citation"`
	Score        float64    `json:"score"`
	SourceURL    *string    `json:"source_url"`
	FileName     *string    `json:"file_name"`
	Format       string     `json:"format"`
	Page         *int       `json:"page"`
	Lang         string     `json:"lang"`
	Signals      HitSignals `json:"signals"`
}

// HitSignals says which searches found the section and at which rank (1 = best).
type HitSignals struct {
	Keyword    int     `json:"keyword,omitempty"`
	Fuzzy      int     `json:"fuzzy,omitempty"`
	Meaning    int     `json:"meaning,omitempty"`
	Similarity float64 `json:"similarity,omitempty"`
}

// KBQuery is a knowledge search.
type KBQuery struct {
	Text  string
	Lang  string // only documents in this language (and mixed ones); "" = all
	Limit int    // documents, 1-20
	// Scope: Audience "agent" with AgentID (sets for every AI agent + sets that list the agent),
	// "ai_agents" (sets for every AI agent), "any" (every set: administrators trying a search) or
	// "copilot" (default: sets the copilot may use). CollectionIDs narrows further.
	Audience      string
	AgentID       string
	CollectionIDs []string
}

// Search weights for reciprocal rank fusion (k = 60): full text 1, embeddings 1, trigram 0.5.
const (
	rrfK          = 60.0
	weightKeyword = 1.0
	weightMeaning = 1.0
	weightFuzzy   = 0.5
	candidates    = 60
	// fuzzyThreshold is pg_trgm's word similarity a query word needs in a section.
	fuzzyThreshold = 0.55
	// fuzzyPerWord: the spelling search scores at most this many sections for each query word (the
	// first found; kb_trgm_ids, migration 119), so a common word does not check half the knowledge base.
	fuzzyPerWord = 200
)

// MinSimilarity is the cosine similarity below which the embedding search ignores a section, so a
// question about nothing in the knowledge base does not get its nearest neighbours as answers.
// It suits the mock embedder; a real model needs its own value (KB_MIN_SIMILARITY).
var MinSimilarity = 0.3

// MeaningShortlist is how many sections the embedding search scores exactly (here, not in SQL): the
// ones nearest to the question by the sign bits of their vectors (Hamming distance, migration 119).
// Knowledge bases with up to this many sections in scope are scored in full.
var MeaningShortlist = 1000

// signBits is a vector's sign bits as kb_embedding_bits writes them: '1' for a value above zero.
func signBits(v []float32) string {
	b := make([]byte, len(v))
	for i, x := range v {
		b[i] = '0'
		if x > 0 {
			b[i] = '1'
		}
	}
	return string(b)
}

func (s *Store) embedder() kbtext.Embedder {
	if s.Embedder != nil {
		return s.Embedder
	}
	return kbtext.HashEmbedder{}
}

const kbScope = `WITH scope AS (
	  SELECT k.id FROM kb_collections k
	   WHERE (cardinality($1::uuid[]) = 0 OR k.id = ANY($1::uuid[]))
	     AND CASE $2 WHEN 'agent' THEN k.all_agents OR EXISTS (SELECT 1 FROM kb_collection_agents a
	                                   WHERE a.collection_id = k.id AND a.agent_id = $3)
	                 WHEN 'ai_agents' THEN k.all_agents
	                 WHEN 'any' THEN true
	                 ELSE k.copilot END
	), docs AS (
	  SELECT d.id FROM kb_documents d
	   WHERE d.status = 'published' AND d.collection_id IN (SELECT id FROM scope)
	     AND ($4 = '' OR d.lang = $4 OR d.lang LIKE $4 || '-%' OR d.lang = 'mul')
	)
`

// Search is the copilot's knowledge search (ADR 0010): the sets the copilot may use.
func (s *Store) Search(ctx context.Context, tid, query, lang string, limit int) ([]SearchHit, error) {
	return s.KBSearch(ctx, tid, KBQuery{Text: query, Lang: lang, Limit: limit, Audience: "copilot"})
}

// KBSearch runs the three searches over published documents in scope (full text with the Arabic and
// English stemmers, trigram word similarity for misspellings, embeddings for wording) and fuses
// them by reciprocal rank. One hit per document: its best section.
func (s *Store) KBSearch(ctx context.Context, tid string, q KBQuery) ([]SearchHit, error) {
	terms := kbtext.Terms(q.Text)
	if len(terms) == 0 {
		return nil, nil
	}
	if q.Limit <= 0 || q.Limit > 20 {
		q.Limit = 5
	}
	if q.CollectionIDs == nil {
		q.CollectionIDs = []string{}
	}
	emb := s.embedder()
	vecs, err := emb.Embed(ctx, []string{q.Text}, kbtext.ForQuery)
	if err != nil {
		return nil, err
	}
	args := []any{q.CollectionIDs, q.Audience, q.AgentID, q.Lang}
	type ranked struct {
		id    string
		score float64
	}
	var keyword, fuzzy, meaning []ranked
	var hits []SearchHit
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		collect := func(sql string, extra ...any) ([]ranked, error) {
			rows, err := tx.Query(ctx, sql, append(append([]any{}, args...), extra...)...)
			if err != nil {
				return nil, err
			}
			return pgx.CollectRows(rows, func(r pgx.CollectableRow) (ranked, error) {
				var x ranked
				return x, r.Scan(&x.id, &x.score)
			})
		}
		var err error
		// 1. full text, weighted like BM25 without length normalisation: every query word a section
		// holds adds its inverse document frequency among the sections in scope (rare words count, common
		// ones like "order" barely), half again when it is in the title or a heading (weight A).
		// kb_fts_ids finds the matching sections through the GIN index (migration 119); the CTEs are
		// materialised so each word's document frequency is counted once, not once per section.
		keyword, err = collect(kbScope+`, terms AS MATERIALIZED (
			  SELECT tq FROM (SELECT plainto_tsquery('kb_text', t) AS tq FROM unnest($5::text[]) t) x WHERE numnode(tq) > 0
			), total AS MATERIALIZED (
			  SELECT count(*)::float8 AS n FROM kb_chunks c WHERE c.document_id IN (SELECT id FROM docs)
			), df AS MATERIALIZED (
			  SELECT tq, (SELECT count(*) FROM kb_chunks c WHERE c.id IN (SELECT f FROM kb_fts_ids(terms.tq) f)
			                AND c.document_id IN (SELECT id FROM docs))::float8 AS df
			    FROM terms
			), idf AS MATERIALIZED (
			  SELECT tq, ln(1 + ((SELECT n FROM total) - df + 0.5) / (df + 0.5)) AS w FROM df
			), cand AS MATERIALIZED (
			  -- tsv || '' keeps an unpacked copy, so the scoring below does not unpack it once per word
			  SELECT c.id, c.tsv || ''::tsvector AS tsv FROM kb_chunks c
			   WHERE c.id IN (SELECT f FROM kb_fts_ids(websearch_to_tsquery('kb_text', $6)) f)
			     AND c.document_id IN (SELECT id FROM docs)
			)
			SELECT id, score FROM (
			  SELECT cand.id::text AS id,
			         (SELECT sum(idf.w * CASE WHEN ts_filter(cand.tsv, '{a}') @@ idf.tq THEN 1.5 ELSE 1 END)
			            FROM idf WHERE cand.tsv @@ idf.tq) AS score
			    FROM cand) s
			 WHERE score IS NOT NULL ORDER BY 2 DESC, 1 LIMIT `+fmt.Sprint(candidates), terms, strings.Join(terms, " or "))
		if err != nil {
			return err
		}
		// 2. trigram: words of four letters or more that are spelled differently in the text
		var long []string
		for _, t := range terms {
			if utf8.RuneCountInString(t) >= 4 {
				long = append(long, t)
			}
		}
		if len(long) > 8 {
			long = long[:8]
		}
		// A word found as written in fuzzyPerWord sections or more is spelled the way the knowledge base
		// spells it: full text covers it, and a spelling search would score an arbitrary few hundred of
		// its sections. Only knowledge bases with that many sections are affected.
		if len(long) > 0 {
			rows, err := tx.Query(ctx, `SELECT t FROM unnest($1::text[]) WITH ORDINALITY u(t, n)
			  WHERE (SELECT count(*) FROM (SELECT 1 FROM kb_fts_ids(plainto_tsquery('kb_text', t)) LIMIT $2) x) < $2
			  ORDER BY n`, long, fuzzyPerWord)
			if err != nil {
				return err
			}
			if long, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
				return err
			}
		}
		if len(long) > 0 {
			if _, err := tx.Exec(ctx, fmt.Sprintf(`SET LOCAL pg_trgm.word_similarity_threshold = %.2f`, fuzzyThreshold)); err != nil {
				return err
			}
			// kb_trgm_ids: sections with a word similar to one of these and the sum of those words'
			// similarities (GIN trigram index, migration 119)
			fuzzy, err = collect(kbScope+`SELECT c.id::text, f.similarity
				FROM kb_trgm_ids($5::text[], $6) f JOIN kb_chunks c ON c.id = f.id
				WHERE c.document_id IN (SELECT id FROM docs)
				ORDER BY 2 DESC, c.id LIMIT `+fmt.Sprint(candidates), long, fuzzyPerWord)
			if err != nil {
				return err
			}
		}
		// 3. embeddings of the current model, cosine (vectors are unit length), computed for the
		// MeaningShortlist sections whose sign bits are nearest to the question's
		if len(vecs) == 1 && len(vecs[0]) > 0 {
			q := vecs[0]
			bits := signBits(q)
			rows, err := tx.Query(ctx, kbScope+`SELECT c.id::text, c.embedding FROM kb_chunks c
				WHERE c.document_id IN (SELECT id FROM docs) AND c.embedding_model = $5
				  AND length(c.embedding_bits) = length($6::text)
				ORDER BY bit_count(c.embedding_bits # $6::text::bit varying), c.id
				LIMIT `+fmt.Sprint(MeaningShortlist), append(append([]any{}, args...), emb.Model(), bits)...)
			if err != nil {
				return err
			}
			type vec struct {
				id string
				v  []float32
			}
			short, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (vec, error) {
				var x vec
				return x, r.Scan(&x.id, &x.v)
			})
			if err != nil {
				return err
			}
			for _, x := range short {
				if len(x.v) != len(q) {
					continue
				}
				// float32 products summed in order, as Postgres sums real * real
				var sim float32
				for i := range q {
					sim += float32(x.v[i] * q[i])
				}
				if float64(sim) >= MinSimilarity {
					meaning = append(meaning, ranked{x.id, float64(sim)})
				}
			}
			sort.SliceStable(meaning, func(i, j int) bool {
				if meaning[i].score != meaning[j].score {
					return meaning[i].score > meaning[j].score
				}
				return meaning[i].id < meaning[j].id
			})
			if len(meaning) > candidates {
				meaning = meaning[:candidates]
			}
		}
		// fuse
		type fused struct {
			score float64
			sig   HitSignals
		}
		all := map[string]*fused{}
		// Sections with the same score share a rank (competition ranking), so the result does not
		// depend on the order of random ids.
		add := func(list []ranked, w float64, set func(*HitSignals, int, float64)) {
			rank := 0
			for i, r := range list {
				if i == 0 || math.Abs(r.score-list[i-1].score) > 1e-9 {
					rank = i + 1
				}
				f := all[r.id]
				if f == nil {
					f = &fused{}
					all[r.id] = f
				}
				f.score += w / (rrfK + float64(rank))
				set(&f.sig, rank, r.score)
			}
		}
		add(keyword, weightKeyword, func(s *HitSignals, rank int, _ float64) { s.Keyword = rank })
		add(fuzzy, weightFuzzy, func(s *HitSignals, rank int, _ float64) { s.Fuzzy = rank })
		add(meaning, weightMeaning, func(s *HitSignals, rank int, v float64) { s.Meaning, s.Similarity = rank, math.Round(v*1000)/1000 })
		if len(all) == 0 {
			return nil
		}
		ids := make([]string, 0, len(all))
		for id := range all {
			ids = append(ids, id)
		}
		rows, err := tx.Query(ctx, `SELECT c.id::text, c.document_id::text, d.collection_id::text, d.title, c.heading, c.content, c.page,
			  c.lang, d.source_url, d.file_name, d.format, coalesce(d.article_id::text, d.id::text)
			FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id
			WHERE c.id = ANY($1::uuid[]) AND d.status = 'published'`, ids)
		if err != nil {
			return err
		}
		type row struct {
			hit     SearchHit
			content string
		}
		got, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var x row
			h := &x.hit
			err := r.Scan(&h.SectionID, &h.DocumentID, &h.CollectionID, &h.Title, &h.Heading, &x.content, &h.Page, &h.Lang, &h.SourceURL,
				&h.FileName, &h.Format, &h.ArticleID)
			return x, err
		})
		if err != nil {
			return err
		}
		maxScore := (weightKeyword + weightFuzzy + weightMeaning) / (rrfK + 1)
		best := map[string]int{}
		for _, x := range got {
			f := all[x.hit.SectionID]
			x.hit.Score = math.Round(f.score/maxScore*10000) / 10000
			x.hit.Signals = f.sig
			x.hit.Snippet = kbSnippet(x.content, terms, 320)
			x.hit.Citation = KBCitation(x.hit.Title, x.hit.Heading, x.hit.Page)
			if i, ok := best[x.hit.DocumentID]; ok {
				if x.hit.Score > hits[i].Score {
					hits[i] = x.hit
				}
				continue
			}
			best[x.hit.DocumentID] = len(hits)
			hits = append(hits, x.hit)
		}
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		if hits[i].Title != hits[j].Title {
			return hits[i].Title < hits[j].Title
		}
		return hits[i].DocumentID < hits[j].DocumentID
	})
	if len(hits) > q.Limit {
		hits = hits[:q.Limit]
	}
	return hits, nil
}

// kbSnippet picks the sentence (with its neighbour) of the section that holds most query words.
func kbSnippet(content string, terms []string, max int) string {
	var sents []string
	start := 0
	rs := []rune(content)
	for i, r := range rs {
		if r == '\n' || ((r == '.' || r == '!' || r == '?' || r == '؟') && (i+1 == len(rs) || rs[i+1] == ' ' || rs[i+1] == '\n')) {
			if t := strings.TrimSpace(string(rs[start : i+1])); t != "" {
				sents = append(sents, t)
			}
			start = i + 1
		}
	}
	if t := strings.TrimSpace(string(rs[start:])); t != "" {
		sents = append(sents, t)
	}
	if len(sents) == 0 {
		return ""
	}
	stems := map[string]bool{}
	for _, t := range terms {
		stems[kbtext.Stem(t)] = true
	}
	bestI, bestN := 0, -1
	for i, s := range sents {
		n := 0
		for _, w := range kbtext.Words(kbtext.Normalize(s)) {
			if stems[kbtext.Stem(w)] {
				n++
			}
		}
		if n > bestN {
			bestI, bestN = i, n
		}
	}
	out := sents[bestI]
	if bestI+1 < len(sents) && utf8.RuneCountInString(out)+utf8.RuneCountInString(sents[bestI+1]) < max {
		out += " " + sents[bestI+1]
	}
	if utf8.RuneCountInString(out) > max {
		out = string([]rune(out)[:max-1]) + "…"
	}
	return out
}
