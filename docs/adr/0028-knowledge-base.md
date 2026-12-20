# ADR 0028: Knowledge base: documents, hybrid search and citations

- Status: Accepted (build plan task P2-08)
- Date: 2026-12-16
- Owner: `services/conv-intel` (API, indexer, search; migrations `086_knowledge_base.sql`,
  `087_knowledge_articles_link.sql`); console page in `services/web-admin` (AI agents > Knowledge base)
- Readers: the agent copilot (conv-intel), the AI voice agent's `knowledge` tool (`GET knowledge/search`)
- Builds on: ADR 0010 (conversation intelligence, `insight_knowledge_articles` in migration 011)

## Context

The deck promises AI agents and a copilot that answer from the company's own help articles, policies and
guides, in Arabic and English, and say where an answer came from. Until now the copilot searched short
typed articles with PostgreSQL's `simple` full-text configuration: no files, no web pages, no stemming,
nothing for misspellings or other wording, no citation finer than the article, one pool for everyone.

Build plan P2-08: upload PDF, Word and web pages; split them; a hybrid search; citations; knowledge sets
per AI agent; an admin page; on 200 questions in both languages the right article is in the top 3 at
least 90% of the time; unpublished articles are never used.

## Decision

### 1. Documents, sections, knowledge sets

- `kb_documents` holds one document: where it came from (upload, web page, typed text, or a knowledge
  article), the extracted text as blocks (headings h1-h3, paragraphs, page numbers), `status`
  (`draft`, `published`, `archived`) and `index_status` (`pending`, `indexing`, `ready`, `failed`).
- `kb_chunks` holds its sections: about 900 characters, at most 1,600, split at headings and paragraph
  ends, the last sentence carried over when a long passage is cut. Each section keeps its heading path
  and page, so a citation reads "Title › Heading, p. 3".
- `kb_collections` (knowledge sets) decide who answers from a document: every AI agent (`all_agents`),
  listed AI agents (`kb_collection_agents`), the copilot (`copilot`). Each company has one default set,
  "General" (every AI agent and the copilot), made on first use. A set with documents, or the default
  set, cannot be deleted.
- Knowledge articles (011) stay; a trigger (087) keeps one document per article in step (published while
  the article is enabled; edits make it read again), and existing articles were copied in. The copilot's
  hits still carry the article id, so its code did not change.

Every table has `tenant_id` and FORCE RLS on `app_current_tenant()`. `zen_app` gets DML on the four
tables; the indexer finds work across companies through `kb_due_index()`, a SECURITY DEFINER function
owned by `zen_definer` that returns ids only. Nothing is granted to `zen_report_reader`.

### 2. Reading files

PDF (`github.com/ledongthuc/pdf`, BSD; our own line grouping by baseline, right-to-left lines for
Arabic), Word `.docx` (document.xml: heading styles, lists, tables as "a | b" rows), HTML (menus, headers,
footers, forms, scripts and hidden elements left out; `main`/`article` preferred) and Markdown or text.
Old `.doc` and scanned PDFs without text are refused with a reason. Text is NFKC-normalised, so Arabic
presentation forms from PDFs become letters. Uploads are at most 10 MB (the console proxy's limit; the
service runs in 128 MB).

Web pages are fetched once, by the service, with an SSRF guard: http(s) only, ports 80/443/8080/8443,
no credentials in the address, at most 5 redirects, each checked again, and the resolved address must
not be loopback, private, link-local, CGNAT or documentation space unless the host is listed in
`KB_WEB_ALLOW_HOSTS` (an intranet help centre).

### 3. Search: three signals, fused by rank

One query runs three searches over the published sections in scope:

1. **Words**: a text search configuration `kb_text` (English stemming, Arabic words through the Arabic
   stemmer) over `kb_normalize(text)`: one spelling for alef forms, alef maqsura and ya, hamza on waw,
   Persian kaf and ya; no diacritics or tatweel; Western digits; a word-final ha for ta marbuta; the
   prefixes و ف ب ك ل before ال folded. Scored like BM25 without length normalisation: each query word
   a section holds adds its inverse document frequency, half again when it is in the title or heading.
2. **Spelling**: `pg_trgm` word similarity (≥ 0.55) of the query's longer words against the same
   normalised text, for misspellings and transliteration variants.
3. **Meaning**: cosine similarity of embeddings (`real[]`, unit length; minimum similarity 0.3).

The three lists are fused by weighted reciprocal rank (k = 60; words 1, meaning 1, spelling 0.5);
sections with the same score share a rank, so results do not depend on the order of random ids. One hit
per document (its best section), score normalised to 0..1. Go (`internal/kbtext`) and SQL
(`kb_normalize`) normalise the same way; a test keeps them equal.

### 4. Embeddings behind an interface; a deterministic mock until the owner picks a model

`kbtext.Embedder` has two methods (`Model`, `Embed(texts, purpose)`). The only implementation shipped is
`HashEmbedder` (`mock-hash-v1-256`): hashed stemmed words, character trigrams and an Arabic consonant
skeleton, offline and reproducible. `KB_EMBEDDINGS` accepts only `mock`. Choosing a real multilingual
model (and where it runs: local for "nothing leaves your network", or through the AI gateway) is an
open owner decision; when one is added, sections whose `embedding_model` differs are re-embedded by the
indexer automatically.

### 5. Indexing

Small documents are read at once when added (up to 10 s), so they are searchable on return; others, and
anything that failed, go to the indexer (a scan every 5 s, up to 10 documents a scan, embeddings 32 sections a call). Failures back off (attempts² minutes)
and stop after 5 with the reason on the document. A section's text is replaced only when the document's
version is still the one that was read.

### 6. API and roles

`/api/v1/tenants/{tid}/knowledge/collections`, `/documents` (+ publish, unpublish, archive, reindex) and
`/search` (see `services/conv-intel/openapi.yaml`). Company admins change everything; supervisors read
documents and sections; every signed-in person may search. Search scope: `agent=<id>`, `audience=
ai_agents` (the voice agent's default), `audience=any` (supervisors, admins, services), otherwise the
copilot's sets. Events `insight.knowledge_document_published|unpublished|deleted` on ZC_INSIGHT.

### 7. Large knowledge bases (migration 119)

Measured with 20,000 synthetic sections (1,000 articles, 1,536-dimension vectors) next to a small second
company (`make test-kb-scale`), one search took 9 to 30 s. Three causes, three changes:

- Under FORCE RLS the GIN indexes on `tsv` and `match_text` were never used (`@@` and `%>` are not
  leakproof, so they ran row by row after the company check). `kb_fts_ids(tsquery)` and
  `kb_trgm_ids(words, per_word)` run the match as `zen_definer`, whose read policy on `kb_chunks` is
  `true`, so the planner uses the index; the company comes from `app_current_tenant()` inside the function.
- The full-text query's CTEs were inlined and each word's document frequency was counted once per
  section. They are materialised now.
- The embedding search computed a dot product over every vector in SQL. A stored column keeps each
  vector's sign bits (`embedding_bits`); the 1,000 sections nearest by Hamming distance are fetched and
  scored exactly in the service.

Two limits only large knowledge bases notice: the spelling search skips a word found as written in 200
or more sections (full text covers it), and scores at most 200 sections per word. The trigram index has
GIN fast update off: 3,000 sections waiting in its pending list made a spelling search take 12 s.

Result at 20,000 sections: 0.15 to 0.48 s per search, the small company 35 ms; top 5 identical to
scoring every vector. Below 1,000 sections in scope nothing changes: the 200-question evaluation below
gives the same answers, question for question.

## Results

The evaluation set (`services/conv-intel/testdata/kbeval`): 50 synthetic help articles (25 topics, each
in English and Gulf Arabic) and 200 questions written the way customers ask (4 per article, 2 used while
tuning, 2 held out). With the mock embedder:

| How the articles were added | Top 3 | Top 1 | MRR |
| --- | --- | --- | --- |
| Mixed formats (Word, HTML, web page, PDF for English, typed text), `go test` | 86.0% | 72.0% | 0.783 |
| All Markdown, over HTTP on a running service (`tests/phase2p_test.sh`) | 90.0% | 72.5% | 0.805 |

The PDF route loses headings (no structure in a PDF), which costs a few points. The misses are wording
the mock cannot know (courier vs driver, "send it back" vs return, كاش vs نقدا). The plan's 90% target is
therefore set as a test for the real model; CI holds a regression floor of 85% for the mock.

## Consequences

- AI agents and the copilot only ever see published documents in their sets; drafts and archived
  documents are excluded in SQL, not in the caller.
- The console page lives at AI agents > Knowledge base (`/ai-agents/knowledge`); a menu entry of its own
  needs the shell's owner.
- A per-company synonym list, Confluence/SharePoint import, OCR for scanned PDFs and the real embedding
  model are follow-ups.
