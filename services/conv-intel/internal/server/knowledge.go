package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Knowledge base API (build plan P2-08, ADR 0028). Sets and documents are managed by company
// administrators, read by supervisors; search is open to people and services as before, scoped by
// who asks (an AI agent's own sets, the copilot's sets).

// MaxUpload is the largest file the knowledge base takes: the console proxy allows 10 MB, and the service
// runs in 128 MB of memory, so a parsed file must stay well below that.
const MaxUpload = 10 << 20

var (
	agentIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	langRe    = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)
)

func (s *Server) knowledgeRoutes(mux *http.ServeMux, t string, people, sup, admin access) {
	mux.HandleFunc("GET "+t+"/knowledge/collections", s.authed(people, s.listCollections))
	mux.HandleFunc("POST "+t+"/knowledge/collections", s.authed(admin, s.saveCollection))
	mux.HandleFunc("PUT "+t+"/knowledge/collections/{id}", s.authed(admin, s.saveCollection))
	mux.HandleFunc("DELETE "+t+"/knowledge/collections/{id}", s.authed(admin, s.deleteCollection))
	mux.HandleFunc("GET "+t+"/knowledge/documents", s.authed(sup, s.listDocuments))
	mux.HandleFunc("POST "+t+"/knowledge/documents", s.authed(admin, s.createDocument))
	mux.HandleFunc("GET "+t+"/knowledge/documents/{id}", s.authed(sup, s.getDocument))
	mux.HandleFunc("PATCH "+t+"/knowledge/documents/{id}", s.authed(admin, s.patchDocument))
	mux.HandleFunc("DELETE "+t+"/knowledge/documents/{id}", s.authed(admin, s.deleteDocument))
	mux.HandleFunc("POST "+t+"/knowledge/documents/{id}/publish", s.authed(admin, s.documentStatus("published")))
	mux.HandleFunc("POST "+t+"/knowledge/documents/{id}/unpublish", s.authed(admin, s.documentStatus("draft")))
	mux.HandleFunc("POST "+t+"/knowledge/documents/{id}/archive", s.authed(admin, s.documentStatus("archived")))
	mux.HandleFunc("POST "+t+"/knowledge/documents/{id}/reindex", s.authed(admin, s.reindexDocument))
	mux.HandleFunc("GET "+t+"/knowledge/search", s.authed(people, s.search))
}

func by(r *http.Request) string {
	if c := claimsFrom(r.Context()); c != nil {
		return trunc(c.Subject, 200)
	}
	return ""
}

func trunc(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

func (s *Server) kick() {
	if s.KB != nil {
		s.KB.Kick()
	}
}

// indexNow builds a document's sections before answering (small documents take milliseconds with
// the mock embedder), so a new or changed document is searchable at once; on any problem the
// background indexer retries.
func (s *Server) indexNow(r *http.Request, tid, docID string) {
	if s.KB == nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if _, err := s.KB.Index(ctx, tid, docID); err != nil {
		s.Log.Warn("knowledge document left to the background indexer", "document", docID, "err", err)
		s.kick()
	}
}

// indexArticle indexes the document that mirrors an article (migration 087 trigger).
func (s *Server) indexArticle(r *http.Request, tid, articleID string) {
	if s.KB == nil {
		return
	}
	if id, err := s.Store.KBDocumentForArticle(r.Context(), tid, articleID); err == nil {
		s.indexNow(r, tid, id)
	}
}

func (s *Server) publishKB(tid, name string, d store.KBDocument, who string) {
	if s.Pub == nil {
		return
	}
	s.Pub.Publish(tid, events.Event{Name: name, Data: map[string]any{
		"document_id": d.ID, "collection_id": d.CollectionID, "title": d.Title, "status": d.Status, "version": d.Version, "by": who,
	}})
}

// ---------- knowledge sets ----------

func (s *Server) listCollections(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	if _, err := s.Store.KBDefaultCollection(r.Context(), tid); err != nil {
		s.fail(w, err)
		return
	}
	items, err := s.Store.KBCollections(r.Context(), tid)
	if items == nil {
		items = []store.KBCollection{}
	}
	s.respond(w, 200, map[string]any{"items": items}, err)
}

type collectionIn struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	AllAgents   *bool    `json:"all_agents"`
	Copilot     *bool    `json:"copilot"`
	AgentIDs    []string `json:"agent_ids"`
}

func (s *Server) saveCollection(w http.ResponseWriter, r *http.Request) {
	var in collectionIn
	if !decode(w, r, &in) {
		return
	}
	c := store.KBCollection{ID: r.PathValue("id"), Name: strings.TrimSpace(in.Name), Description: strings.TrimSpace(in.Description),
		AllAgents: in.AllAgents == nil || *in.AllAgents, Copilot: in.Copilot == nil || *in.Copilot, AgentIDs: []string{}}
	seen := map[string]bool{}
	for _, a := range in.AgentIDs {
		if !agentIDRe.MatchString(a) {
			problem(w, 422, "invalid", "Invalid knowledge set", "agent_ids: AI agent ids (lower-case letters, digits, _ and -)")
			return
		}
		if !seen[a] {
			seen[a] = true
			c.AgentIDs = append(c.AgentIDs, a)
		}
	}
	switch {
	case c.Name == "" || utf8.RuneCountInString(c.Name) > 80:
		problem(w, 422, "invalid", "Invalid knowledge set", "name: 1-80 characters")
		return
	case utf8.RuneCountInString(c.Description) > 500:
		problem(w, 422, "invalid", "Invalid knowledge set", "description: at most 500 characters")
		return
	case len(c.AgentIDs) > 100:
		problem(w, 422, "invalid", "Invalid knowledge set", "agent_ids: at most 100")
		return
	}
	out, err := s.Store.SaveKBCollection(r.Context(), r.PathValue("tenant_id"), c, by(r))
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "conflict", "A knowledge set with this name exists", "")
		return
	}
	status := 200
	if c.ID == "" {
		status = 201
	}
	s.respond(w, status, out, err)
}

func (s *Server) deleteCollection(w http.ResponseWriter, r *http.Request) {
	err := s.Store.DeleteKBCollection(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if errors.Is(err, store.ErrInUse) {
		problem(w, 409, "in_use", "This knowledge set is not empty or is the default set",
			"Move or delete its documents first. The default set (General) cannot be deleted.")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

// ---------- documents ----------

func (s *Server) listDocuments(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.KBDocumentFilter{CollectionID: q.Get("collection_id"), Status: q.Get("status"), Query: trunc(q.Get("q"), 200), Limit: limit(r)}
	if f.CollectionID != "" && !uuidRe.MatchString(f.CollectionID) {
		problem(w, 400, "invalid", "collection_id: a knowledge set id", "")
		return
	}
	if f.Status != "" && f.Status != "draft" && f.Status != "published" && f.Status != "archived" {
		problem(w, 400, "invalid", "status: draft, published or archived", "")
		return
	}
	if c := q.Get("cursor"); c != "" {
		n, err := strconv.Atoi(c)
		if err != nil || n < 0 {
			problem(w, 400, "invalid", "Bad cursor", "")
			return
		}
		f.Offset = n
	}
	items, err := s.Store.KBDocuments(r.Context(), r.PathValue("tenant_id"), f)
	if err != nil {
		s.fail(w, err)
		return
	}
	var next *string
	if len(items) == f.Limit {
		c := strconv.Itoa(f.Offset + f.Limit)
		next = &c
	}
	if items == nil {
		items = []store.KBDocument{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

type documentIn struct {
	CollectionID string   `json:"collection_id"`
	Title        string   `json:"title"`
	URL          string   `json:"url"`
	Text         string   `json:"text"`
	Format       string   `json:"format"` // text (default) or markdown, for typed text
	Lang         string   `json:"lang"`
	Tags         []string `json:"tags"`
	Publish      bool     `json:"publish"`
}

// createDocument takes a file as the raw request body (Content-Type of the file; collection_id,
// title, file_name, lang, publish in the query string: the console proxy forwards both), or JSON
// with a web page address (url) or typed text (text).
func (s *Server) createDocument(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	var in documentIn
	var data []byte
	var fileName, contentType string
	kind := "upload"
	if ct == "application/json" {
		if !decode(w, r, &in) {
			return
		}
		switch {
		case in.URL != "" && in.Text != "":
			problem(w, 422, "invalid", "Invalid document", "give url or text, not both")
			return
		case in.URL != "":
			kind = "web"
		case strings.TrimSpace(in.Text) != "":
			kind = "text"
			data = []byte(in.Text)
			contentType = "text/plain"
			if in.Format == "markdown" {
				contentType = "text/markdown"
				fileName = "text.md"
			}
		default:
			problem(w, 422, "invalid", "Invalid document", "give a web page address (url), typed text (text), or upload a file")
			return
		}
	} else {
		q := r.URL.Query()
		in.CollectionID, in.Title, in.Lang = q.Get("collection_id"), q.Get("title"), q.Get("lang")
		in.Publish = q.Get("publish") == "true" || q.Get("publish") == "1"
		fileName = path.Base(strings.ReplaceAll(q.Get("file_name"), "\\", "/"))
		if fileName == "." || fileName == "/" {
			fileName = ""
		}
		contentType = r.Header.Get("Content-Type")
		var err error
		data, err = io.ReadAll(io.LimitReader(r.Body, MaxUpload+1))
		if err != nil {
			problem(w, 400, "invalid", "The file could not be read", err.Error())
			return
		}
		if len(data) > MaxUpload {
			problem(w, 413, "too_large", "The file is larger than 10 MB", "")
			return
		}
		if len(data) == 0 {
			problem(w, 422, "invalid", "Invalid document", "the file is empty")
			return
		}
	}
	in.Title = strings.TrimSpace(in.Title)
	switch {
	case in.CollectionID != "" && !uuidRe.MatchString(in.CollectionID):
		problem(w, 422, "invalid", "Invalid document", "collection_id: a knowledge set id")
		return
	case utf8.RuneCountInString(in.Title) > 200:
		problem(w, 422, "invalid", "Invalid document", "title: at most 200 characters")
		return
	case in.Lang != "" && in.Lang != "auto" && !langRe.MatchString(in.Lang):
		problem(w, 422, "invalid", "Invalid document", "lang: a language code like en or ar, or auto")
		return
	case len(in.Tags) > 30:
		problem(w, 422, "invalid", "Invalid document", "tags: at most 30")
		return
	case utf8.RuneCountInString(fileName) > 255:
		problem(w, 422, "invalid", "Invalid document", "file_name: at most 255 characters")
		return
	}
	for _, t := range in.Tags {
		if t = strings.TrimSpace(t); t == "" || utf8.RuneCountInString(t) > 50 {
			problem(w, 422, "invalid", "Invalid document", "tags: 1-50 characters each")
			return
		}
	}
	var sourceURL *string
	if kind == "web" {
		var final string
		var err error
		data, contentType, final, err = knowledge.Fetch(r.Context(), in.URL, s.FetchPolicy)
		if err != nil {
			problem(w, 422, "fetch_failed", "The web page could not be added", err.Error())
			return
		}
		sourceURL = &final
		fileName = path.Base(strings.TrimSuffix(final, "/"))
	}
	format, err := knowledge.DetectFormat(fileName, contentType, data)
	if err != nil {
		problem(w, 415, "unsupported", "Unsupported file", err.Error())
		return
	}
	blocks, docTitle, err := knowledge.Extract(format, data)
	if err != nil {
		problem(w, 422, "unreadable", "No text could be read", err.Error())
		return
	}
	title := in.Title
	if title == "" {
		title = docTitle
	}
	if title == "" && fileName != "" && kind == "upload" {
		title = strings.TrimSuffix(fileName, path.Ext(fileName))
	}
	if title == "" {
		title = trunc(blocks[0].Text, 120)
	}
	title = trunc(strings.TrimSpace(title), 200)
	chars := 0
	var all strings.Builder
	for _, b := range blocks {
		chars += utf8.RuneCountInString(b.Text)
		if all.Len() < 20000 {
			all.WriteString(b.Text)
			all.WriteString("\n")
		}
	}
	if chars > 2_000_000 {
		problem(w, 413, "too_large", "The document has more than 2 million characters of text", "")
		return
	}
	lang := in.Lang
	if lang == "" || lang == "auto" {
		lang = kbtext.DetectLang(all.String())
	}
	content, _ := json.Marshal(blocks)
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	if in.CollectionID == "" {
		if in.CollectionID, err = s.Store.KBDefaultCollection(r.Context(), tid); err != nil {
			s.fail(w, err)
			return
		}
	}
	n := store.KBNewDocument{CollectionID: in.CollectionID, Title: title, SourceKind: kind, Format: format, SourceURL: sourceURL,
		SHA256: &hash, SizeBytes: int64(len(data)), Lang: lang, Tags: in.Tags, Content: content, ContentChars: chars, Publish: in.Publish, By: by(r)}
	if fileName != "" && kind != "text" {
		n.FileName = &fileName
	}
	d, err := s.Store.CreateKBDocument(r.Context(), tid, n)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.indexNow(r, tid, d.ID)
	if fresh, err := s.Store.KBDocumentByID(r.Context(), tid, d.ID); err == nil {
		d = fresh
	}
	if d.Status == "published" {
		s.publishKB(tid, "knowledge_document_published", d, by(r))
	}
	writeJSON(w, 201, d)
}

func (s *Server) getDocument(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	d, err := s.Store.KBDocumentByID(r.Context(), tid, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	secs, err := s.Store.KBSections(r.Context(), tid, id, 500)
	if secs == nil {
		secs = []store.KBSection{}
	}
	s.respond(w, 200, map[string]any{"document": d, "sections": secs}, err)
}

type documentPatch struct {
	Title        *string  `json:"title"`
	CollectionID *string  `json:"collection_id"`
	Lang         *string  `json:"lang"`
	Tags         []string `json:"tags"`
}

func (s *Server) patchDocument(w http.ResponseWriter, r *http.Request) {
	var in documentPatch
	if !decode(w, r, &in) {
		return
	}
	if in.Title != nil {
		t := strings.TrimSpace(*in.Title)
		if t == "" || utf8.RuneCountInString(t) > 200 {
			problem(w, 422, "invalid", "Invalid document", "title: 1-200 characters")
			return
		}
		in.Title = &t
	}
	if in.CollectionID != nil && !uuidRe.MatchString(*in.CollectionID) {
		problem(w, 422, "invalid", "Invalid document", "collection_id: a knowledge set id")
		return
	}
	if in.Lang != nil && !langRe.MatchString(*in.Lang) && *in.Lang != "mul" {
		problem(w, 422, "invalid", "Invalid document", "lang: a language code like en or ar")
		return
	}
	if len(in.Tags) > 30 {
		problem(w, 422, "invalid", "Invalid document", "tags: at most 30")
		return
	}
	d, err := s.Store.UpdateKBDocument(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"),
		store.KBDocumentPatch{Title: in.Title, CollectionID: in.CollectionID, Lang: in.Lang, Tags: in.Tags}, by(r))
	if errors.Is(err, store.ErrInUse) {
		problem(w, 409, "managed_by_article", "This document comes from a knowledge article", "Edit the article instead.")
		return
	}
	if err == nil && d.IndexStatus == "pending" {
		s.indexNow(r, r.PathValue("tenant_id"), d.ID)
		if fresh, ferr := s.Store.KBDocumentByID(r.Context(), r.PathValue("tenant_id"), d.ID); ferr == nil {
			d = fresh
		}
	}
	s.respond(w, 200, d, err)
}

func (s *Server) documentStatus(status string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tid := r.PathValue("tenant_id")
		before, err := s.Store.KBDocumentByID(r.Context(), tid, r.PathValue("id"))
		if err != nil {
			s.fail(w, err)
			return
		}
		d, err := s.Store.SetKBDocumentStatus(r.Context(), tid, r.PathValue("id"), status, by(r))
		if errors.Is(err, store.ErrInUse) {
			problem(w, 409, "managed_by_article", "This document comes from a knowledge article", "Delete or disable the article instead.")
			return
		}
		if err != nil {
			s.fail(w, err)
			return
		}
		switch {
		case status == "published" && before.Status != "published":
			s.publishKB(tid, "knowledge_document_published", d, by(r))
		case status != "published" && before.Status == "published":
			s.publishKB(tid, "knowledge_document_unpublished", d, by(r))
		}
		writeJSON(w, 200, d)
	}
}

func (s *Server) reindexDocument(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	d, err := s.Store.ReindexKBDocument(r.Context(), tid, r.PathValue("id"), by(r))
	if err == nil {
		s.indexNow(r, tid, d.ID)
		if fresh, ferr := s.Store.KBDocumentByID(r.Context(), tid, d.ID); ferr == nil {
			d = fresh
		}
	}
	s.respond(w, 200, d, err)
}

func (s *Server) deleteDocument(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	d, err := s.Store.KBDocumentByID(r.Context(), tid, r.PathValue("id"))
	if err == nil {
		err = s.Store.DeleteKBDocument(r.Context(), tid, d.ID)
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publishKB(tid, "knowledge_document_deleted", d, by(r))
	w.WriteHeader(204)
}

// ---------- search ----------

// search finds the best section of each published document in scope. Scope: agent=<AI agent id>
// (the sets for every AI agent and the sets that list it); audience=ai_agents (sets for every AI
// agent; the default for the voice agent's service token); audience=any (every set: supervisors and
// administrators trying a search); otherwise the sets the copilot uses.
func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	query := q.Get("q")
	if strings.TrimSpace(query) == "" || len(query) > 1000 {
		problem(w, 400, "invalid", "q: 1-1000 characters", "")
		return
	}
	lim := 5
	if l, err := strconv.Atoi(q.Get("limit")); err == nil && l > 0 && l <= 20 {
		lim = l
	}
	c := claimsFrom(r.Context())
	kq := store.KBQuery{Text: query, Lang: q.Get("lang"), Limit: lim, Audience: "copilot", CollectionIDs: []string{}}
	if kq.Lang != "" && !langRe.MatchString(kq.Lang) {
		problem(w, 400, "invalid", "lang: a language code like en or ar", "")
		return
	}
	switch a := q.Get("audience"); {
	case q.Get("agent") != "":
		if !agentIDRe.MatchString(q.Get("agent")) {
			problem(w, 400, "invalid", "agent: an AI agent id", "")
			return
		}
		kq.Audience, kq.AgentID = "agent", q.Get("agent")
	case a == "any":
		if !(c.IsService() || c.HasRole("platform_admin") || c.HasRole("tenant_admin") || c.HasRole("supervisor")) {
			problem(w, 403, "forbidden", "Only supervisors and administrators search every knowledge set", "")
			return
		}
		kq.Audience = "any"
	case a == "ai_agents" || (a == "" && c.Subject == "service:voice-agent"):
		kq.Audience = "ai_agents"
	case a == "" || a == "copilot":
	default:
		problem(w, 400, "invalid", "audience: copilot, ai_agents or any", "")
		return
	}
	for _, id := range q["collection_id"] {
		if !uuidRe.MatchString(id) {
			problem(w, 400, "invalid", "collection_id: a knowledge set id", "")
			return
		}
		kq.CollectionIDs = append(kq.CollectionIDs, id)
	}
	items, err := s.Store.KBSearch(r.Context(), r.PathValue("tenant_id"), kq)
	if items == nil {
		items = []store.SearchHit{}
	}
	s.respond(w, 200, map[string]any{"items": items}, err)
}
