import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, errorText, readJson } from "@/lib/api";
import { svc } from "@/lib/svc";

/**
 * Knowledge base (build plan P2-08, ADR 0028): conv-intel's knowledge sets, documents and hybrid
 * search through the console proxy (/api/v1/svc/conv-intel/...). Only published documents are ever
 * used by AI agents and the copilot.
 */
export interface KnowledgeSet {
  id: string;
  name: string;
  description: string;
  all_agents: boolean;
  copilot: boolean;
  is_default: boolean;
  agent_ids: string[];
  documents: number;
  published: number;
  updated_at: string;
}

export type DocStatus = "draft" | "published" | "archived";
export type IndexStatus = "pending" | "indexing" | "ready" | "failed";

export interface KnowledgeDoc {
  id: string;
  collection_id: string;
  collection_name: string;
  title: string;
  source_kind: "upload" | "web" | "text" | "article";
  format: "pdf" | "docx" | "html" | "text" | "markdown";
  file_name: string | null;
  source_url: string | null;
  size_bytes: number;
  lang: string;
  tags: string[];
  content_chars: number;
  status: DocStatus;
  index_status: IndexStatus;
  index_error: string | null;
  section_count: number;
  embedding_model: string | null;
  indexed_at: string | null;
  version: number;
  article_id: string | null;
  created_by: string | null;
  published_by: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeSection { id: string; ord: number; heading: string; content: string; page: number | null; lang: string; embedded: boolean; citation: string }

export interface KnowledgeHit {
  document_id: string;
  section_id: string;
  collection_id: string;
  title: string;
  heading: string;
  snippet: string;
  citation: string;
  score: number;
  source_url: string | null;
  file_name: string | null;
  format: string;
  page: number | null;
  lang: string;
  signals: { keyword?: number; fuzzy?: number; meaning?: number; similarity?: number };
}

/** Largest file the console proxy forwards. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const ACCEPT = ".pdf,.docx,.html,.htm,.md,.markdown,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/html,text/markdown,text/plain";

const base = (tid: string) => `tenants/${tid}/knowledge`;

/** "PDF", "Word", "Web page", "Article" ... for a document. */
export function sourceLabel(d: Pick<KnowledgeDoc, "source_kind" | "format">): string {
  if (d.source_kind === "article") return "Article";
  if (d.source_kind === "web") return "Web page";
  if (d.source_kind === "text") return "Written here";
  return { pdf: "PDF", docx: "Word", html: "HTML file", text: "Text file", markdown: "Markdown" }[d.format] ?? d.format;
}

export function languageLabel(code: string): string {
  const c = code.split("-")[0]!.toLowerCase();
  return c === "ar" ? "Arabic" : c === "en" ? "English" : c === "mul" ? "Arabic and English" : code;
}

/** What the index state means to an administrator. */
export function indexState(d: Pick<KnowledgeDoc, "index_status" | "section_count" | "index_error">): { label: string; tone: "neutral" | "info" | "warning" | "danger" } {
  switch (d.index_status) {
    case "ready": return { label: d.section_count === 1 ? "1 section" : `${d.section_count} sections`, tone: "neutral" };
    case "failed": return { label: "Could not be read", tone: "danger" };
    case "indexing": return { label: "Reading", tone: "info" };
    default: return { label: d.index_error ? "Retrying" : "Waiting to be read", tone: "warning" };
  }
}

export function statusLabel(s: DocStatus): { label: string; tone: "info" | "neutral" | "warning" } {
  return s === "published" ? { label: "Published", tone: "info" } : s === "draft" ? { label: "Draft", tone: "warning" } : { label: "Archived", tone: "neutral" };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / 104857.6) / 10} MB`;
}

/** Who a set is for, in one line. */
export function audienceText(s: Pick<KnowledgeSet, "all_agents" | "copilot" | "agent_ids">, agentName: (id: string) => string = (id) => id): string {
  const parts: string[] = [];
  if (s.all_agents) parts.push("Every AI agent");
  else if (s.agent_ids.length) parts.push(s.agent_ids.map(agentName).join(", "));
  if (s.copilot) parts.push("agent copilot");
  if (!parts.length) return "Nobody yet";
  const t = parts.join(" and ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Query string of an upload: the file goes as the raw body, its details in the address. */
export function uploadQuery(f: { name: string }, o: { collection_id: string; title?: string; lang?: string; publish: boolean }): string {
  const q = new URLSearchParams({ file_name: f.name, collection_id: o.collection_id, publish: o.publish ? "true" : "false" });
  if (o.title?.trim()) q.set("title", o.title.trim());
  if (o.lang && o.lang !== "auto") q.set("lang", o.lang);
  return q.toString();
}

/** Checks a file before it is sent; returns the reason it cannot be, or null. */
export function fileProblem(f: { name: string; size: number }): string | null {
  if (f.size === 0) return "The file is empty.";
  if (f.size > MAX_UPLOAD_BYTES) return "The file is larger than 10 MB. Split it, or save it as PDF without images.";
  const ext = f.name.toLowerCase().split(".").pop() ?? "";
  if (ext === "doc") return "Old Word files (.doc) cannot be read. Save it as .docx or PDF.";
  if (!["pdf", "docx", "html", "htm", "md", "markdown", "txt"].includes(ext)) return "Upload a PDF, Word (.docx), HTML, Markdown or text file.";
  return null;
}

export function useKnowledgeSets(tid: string) {
  return useQuery({
    queryKey: ["knowledge", tid, "sets"],
    queryFn: () => svc<{ items: KnowledgeSet[] }>("conv-intel", `${base(tid)}/collections`),
    retry: false,
  });
}

export function useKnowledgeDocs(tid: string, f: { collection_id?: string; status?: string; q?: string }) {
  const q = new URLSearchParams({ limit: "200" });
  if (f.collection_id) q.set("collection_id", f.collection_id);
  if (f.status) q.set("status", f.status);
  if (f.q?.trim()) q.set("q", f.q.trim());
  return useQuery({
    queryKey: ["knowledge", tid, "docs", f],
    queryFn: () => svc<{ items: KnowledgeDoc[] }>("conv-intel", `${base(tid)}/documents?${q}`),
    retry: false,
    // a document being read refreshes until it is ready
    refetchInterval: (query) => (query.state.data?.items.some((d) => d.index_status === "pending" || d.index_status === "indexing") ? 2000 : false),
  });
}

export function useKnowledgeDoc(tid: string, id: string | null) {
  return useQuery({
    queryKey: ["knowledge", tid, "doc", id],
    queryFn: () => svc<{ document: KnowledgeDoc; sections: KnowledgeSection[] }>("conv-intel", `${base(tid)}/documents/${id}`),
    enabled: !!id,
    retry: false,
  });
}

export interface SearchAs { audience: "any" | "copilot" | "ai_agents" | "agent"; agent?: string }

export function knowledgeSearchPath(tid: string, q: string, as: SearchAs, limit = 5): string {
  const p = new URLSearchParams({ q, limit: String(limit) });
  if (as.audience === "agent" && as.agent) p.set("agent", as.agent);
  else p.set("audience", as.audience);
  return `${base(tid)}/search?${p}`;
}

export function useKnowledgeSearch(tid: string, q: string, as: SearchAs) {
  return useQuery({
    queryKey: ["knowledge", tid, "search", q, as],
    queryFn: () => svc<{ items: KnowledgeHit[] }>("conv-intel", knowledgeSearchPath(tid, q, as)),
    enabled: q.trim().length > 1,
    retry: false,
  });
}

async function uploadFile(tid: string, file: File, o: { collection_id: string; title?: string; lang?: string; publish: boolean }): Promise<KnowledgeDoc> {
  const path = `/svc/conv-intel/${base(tid)}/documents?${uploadQuery(file, o)}`;
  const res = await fetch(`/api/v1${path}`, {
    method: "POST", credentials: "same-origin",
    headers: { Accept: "application/json", "X-Requested-With": "zenconnect", "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  const data = await readJson(res, path);
  if (!res.ok) throw new ApiError(res.status, data?.code ?? "error", data?.title ?? res.statusText, data?.detail, [], data);
  return data as KnowledgeDoc;
}

export type NewDoc =
  | { kind: "file"; file: File; collection_id: string; title?: string; lang?: string; publish: boolean }
  | { kind: "web"; url: string; collection_id: string; title?: string; lang?: string; publish: boolean }
  | { kind: "text"; text: string; title: string; collection_id: string; lang?: string; publish: boolean };

export function useKnowledgeActions(tid: string) {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ["knowledge", tid] });
  const fail = (e: unknown) => toast.error(errorText(e));
  const lang = (l?: string) => (l && l !== "auto" ? l : undefined);
  return {
    add: useMutation({
      mutationFn: (n: NewDoc) => n.kind === "file"
        ? uploadFile(tid, n.file, n)
        : svc<KnowledgeDoc>("conv-intel", `${base(tid)}/documents`, {
          method: "POST",
          body: n.kind === "web"
            ? { url: n.url.trim(), collection_id: n.collection_id, title: n.title?.trim() || undefined, lang: lang(n.lang), publish: n.publish }
            : { text: n.text, format: "markdown", title: n.title.trim(), collection_id: n.collection_id, lang: lang(n.lang), publish: n.publish },
        }),
      onSuccess: (d) => { done(); toast.success(d.status === "published" ? `Added and published "${d.title}"` : `Added "${d.title}" as a draft`); },
    }),
    setStatus: useMutation({
      mutationFn: ({ id, to }: { id: string; to: "publish" | "unpublish" | "archive" }) =>
        svc<KnowledgeDoc>("conv-intel", `${base(tid)}/documents/${id}/${to}`, { method: "POST" }),
      onSuccess: (d) => { done(); toast.success(d.status === "published" ? `Published "${d.title}"` : d.status === "archived" ? `Archived "${d.title}"` : `"${d.title}" is a draft again`); },
      onError: fail,
    }),
    reindex: useMutation({
      mutationFn: (id: string) => svc<KnowledgeDoc>("conv-intel", `${base(tid)}/documents/${id}/reindex`, { method: "POST" }),
      onSuccess: () => { done(); toast.success("Read again"); },
      onError: fail,
    }),
    move: useMutation({
      mutationFn: ({ id, collection_id }: { id: string; collection_id: string }) =>
        svc<KnowledgeDoc>("conv-intel", `${base(tid)}/documents/${id}`, { method: "PATCH", body: { collection_id } }),
      onSuccess: (d) => { done(); toast.success(`Moved to ${d.collection_name}`); },
      onError: fail,
    }),
    remove: useMutation({
      mutationFn: (id: string) => svc<void>("conv-intel", `${base(tid)}/documents/${id}`, { method: "DELETE" }),
      onSuccess: () => { done(); toast.success("Deleted"); },
      onError: fail,
    }),
    saveSet: useMutation({
      mutationFn: (s: { id?: string; name: string; description: string; all_agents: boolean; copilot: boolean; agent_ids: string[] }) =>
        svc<KnowledgeSet>("conv-intel", s.id ? `${base(tid)}/collections/${s.id}` : `${base(tid)}/collections`, {
          method: s.id ? "PUT" : "POST",
          body: { name: s.name.trim(), description: s.description.trim(), all_agents: s.all_agents, copilot: s.copilot, agent_ids: s.all_agents ? [] : s.agent_ids },
        }),
      onSuccess: (s) => { done(); toast.success(`Saved "${s.name}"`); },
    }),
    removeSet: useMutation({
      mutationFn: (id: string) => svc<void>("conv-intel", `${base(tid)}/collections/${id}`, { method: "DELETE" }),
      onSuccess: () => { done(); toast.success("Knowledge set deleted"); },
      onError: fail,
    }),
  };
}
