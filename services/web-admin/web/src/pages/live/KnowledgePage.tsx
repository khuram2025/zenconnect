import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Archive, BookOpen, FileText, FileUp, FolderTree, Globe, Library, Loader2, MoreHorizontal, PencilLine, Plus, RotateCw, Search, Send, Trash2, Undo2 } from "lucide-react";
import {
  ACCEPT, audienceText, fileProblem, formatBytes, indexState, languageLabel, sourceLabel, statusLabel, useKnowledgeActions, useKnowledgeDoc,
  useKnowledgeDocs, useKnowledgeSearch, useKnowledgeSets, type KnowledgeDoc, type KnowledgeSet, type SearchAs,
} from "@/lib/knowledge";
import { useRegistryAgents } from "@/lib/aiAgentRegistry";
import { ApiError, errorText } from "@/lib/api";
import { relative } from "@/lib/format";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { ConfirmDelete, Tabs, fe } from "@/components/admin";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { DataTable, KpiTile, SegmentedControl, StatusPill, type Column } from "@/components/ds";

type Tab = "documents" | "sets" | "search";
type StatusFilter = "all" | "published" | "draft" | "archived";

const LANGS = [
  { value: "auto", label: "Detect from the text" },
  { value: "en", label: "English" },
  { value: "ar", label: "Arabic" },
];

/**
 * Knowledge base (build plan P2-08): the documents AI agents and the agent copilot answer from.
 * Company admins upload PDF, Word, HTML and text files, add web pages or write articles, group them in
 * knowledge sets for chosen AI agents, publish and archive; supervisors see the same screen read-only.
 * Only published documents are ever used, and every answer cites the document and section it came from.
 */
export function KnowledgePage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const [tab, setTab] = useState<Tab>("documents");
  const [adding, setAdding] = useState(false);
  return (
    <div className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
      <PageHeader
        eyebrow={<Link to={tenantPath(tid, "ai-agents")} className="hover:underline">AI agents</Link>}
        title="Knowledge base"
        description="Help articles, policies and guides your AI agents and the agent copilot answer from. Only published documents are used, and every answer cites its source."
        actions={canEdit ? <Button onClick={() => setAdding(true)}><Plus className="h-4 w-4" />Add knowledge</Button> : undefined}
      />
      <ServiceGate service="conv-intel">
        <Summary tid={tid} />
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: "documents" as const, label: "Documents" },
            { id: "sets" as const, label: "Knowledge sets" },
            { id: "search" as const, label: "Try a search" },
          ]}
        />
        <div role="tabpanel" aria-label={tab === "documents" ? "Documents" : tab === "sets" ? "Knowledge sets" : "Try a search"}>
          {tab === "documents" && <DocumentsTab tid={tid} canEdit={canEdit} onAdd={() => setAdding(true)} />}
          {tab === "sets" && <SetsTab tid={tid} canEdit={canEdit} />}
          {tab === "search" && <SearchTab tid={tid} />}
        </div>
        {adding && <AddDialog tid={tid} onClose={() => setAdding(false)} />}
      </ServiceGate>
    </div>
  );
}

function Summary({ tid }: { tid: string }) {
  const docs = useKnowledgeDocs(tid, {});
  const sets = useKnowledgeSets(tid);
  const items = docs.data?.items ?? [];
  const n = (f: (d: KnowledgeDoc) => boolean) => (docs.data ? items.filter(f).length : null);
  return (
    <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <KpiTile label="Published" value={n((d) => d.status === "published")} icon={<BookOpen />} loading={docs.isLoading} hint="Used by AI agents and the copilot" />
      <KpiTile label="Drafts" value={n((d) => d.status === "draft")} icon={<PencilLine />} loading={docs.isLoading} hint="Not used until published" />
      <KpiTile label="Being read or failed" value={n((d) => d.index_status !== "ready")} icon={<FileText />} loading={docs.isLoading} />
      <KpiTile label="Knowledge sets" value={sets.data ? sets.data.items.length : null} icon={<FolderTree />} loading={sets.isLoading} />
    </div>
  );
}

function DocumentsTab({ tid, canEdit, onAdd }: { tid: string; canEdit: boolean; onAdd: () => void }) {
  const [q, setQ] = useState("");
  const [setId, setSetId] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const sets = useKnowledgeSets(tid);
  const docs = useKnowledgeDocs(tid, { collection_id: setId || undefined, status: status === "all" ? undefined : status, q });
  const [open, setOpen] = useState<string | null>(null);
  const act = useKnowledgeActions(tid);
  const [deleting, setDeleting] = useState<KnowledgeDoc | null>(null);

  const columns: Array<Column<KnowledgeDoc>> = [
    {
      key: "title", header: "Document", sort: (d) => d.title.toLowerCase(),
      cell: (d) => (
        <button type="button" className="whitespace-normal rounded text-left font-medium hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          onClick={(e) => { e.stopPropagation(); setOpen(d.id); }}>
          <span className="sr-only">Open </span><span dir="auto">{d.title}</span>
          <span className="block text-[12px] font-normal text-muted-fg">
            {sourceLabel(d)}
            <span className="hidden sm:inline">{d.file_name ? ` · ${d.file_name}` : ""}{d.size_bytes > 0 && d.source_kind !== "article" ? ` · ${formatBytes(d.size_bytes)}` : ""}</span>
          </span>
        </button>
      ),
    },
    {
      key: "status", header: "Status", sort: (d) => d.status,
      cell: (d) => { const s = statusLabel(d.status); return <StatusPill tone={s.tone} dot>{s.label}</StatusPill>; },
    },
    {
      key: "index", header: "Read", sort: (d) => d.index_status, priority: 2,
      cell: (d) => {
        const s = indexState(d);
        return <StatusPill tone={s.tone} icon={d.index_status === "indexing" || d.index_status === "pending" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : undefined}>{s.label}</StatusPill>;
      },
    },
    { key: "set", header: "Knowledge set", sort: (d) => d.collection_name, cell: (d) => d.collection_name, priority: 2 },
    { key: "lang", header: "Language", cell: (d) => languageLabel(d.lang), priority: 3 },
    { key: "updated", header: "Changed", sort: (d) => d.updated_at, cell: (d) => relative(d.updated_at), priority: 2 },
    ...(canEdit ? [{
      key: "actions", header: <span className="sr-only">Actions</span>, align: "right" as const,
      cell: (d: KnowledgeDoc) => <DocMenu doc={d} act={act} onDelete={() => setDeleting(d)} />,
    }] : []),
  ];

  const filtered = !!(q.trim() || setId || status !== "all");
  return (
    <>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
          <Input aria-label="Find a document by title" placeholder="Find by title" value={q} onChange={(e) => setQ(e.target.value)} className="pl-9" />
        </div>
        <div className="w-full sm:w-56">
          <label htmlFor="kb-filter-set" className="sr-only">Knowledge set</label>
          <Select id="kb-filter-set" value={setId || "all"} onValueChange={(v) => setSetId(v === "all" ? "" : v)}
            options={[{ value: "all", label: "Every knowledge set" }, ...(sets.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))]} />
        </div>
        <SegmentedControl label="Status" value={status} onChange={setStatus} size="sm"
          options={[{ value: "all", label: "Current" }, { value: "published", label: "Published" }, { value: "draft", label: "Drafts" }, { value: "archived", label: "Archived" }]} />
      </div>
      {!docs.isLoading && !docs.isError && (docs.data?.items.length ?? 0) === 0 && !filtered ? (
        <Card>
          <EmptyState icon={<Library />} title="No knowledge yet"
            description="Add your help articles, return policy or product guides. AI agents and the copilot answer from what you publish here."
            action={canEdit ? <Button onClick={onAdd}><Plus className="h-4 w-4" />Add knowledge</Button> : undefined} />
        </Card>
      ) : (
        <DataTable
          caption="Knowledge documents, their status and knowledge set"
          columns={columns}
          rows={docs.data?.items ?? []}
          rowKey={(d) => d.id}
          initialSort={{ key: "updated", dir: "desc" }}
          onRowClick={(d) => setOpen(d.id)}
          empty={docs.isError ? `Documents could not be loaded. ${errorText(docs.error)}` : docs.isLoading ? "Loading documents" : "No documents match"}
        />
      )}
      {open && <DocDialog tid={tid} id={open} canEdit={canEdit} onClose={() => setOpen(null)} onDelete={(d) => { setOpen(null); setDeleting(d); }} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete "${deleting?.title ?? ""}"?`}
        description={deleting?.source_kind === "article"
          ? "This also deletes the knowledge article it comes from. AI agents and the copilot stop using it at once."
          : "AI agents and the copilot stop using it at once. To keep it without using it, archive it instead."}
        busy={act.remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && act.remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) })}
      />
    </>
  );
}

type Actions = ReturnType<typeof useKnowledgeActions>;

function DocMenu({ doc, act, onDelete }: { doc: KnowledgeDoc; act: Actions; onDelete: () => void }) {
  return (
    <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="ghost" size="iconSm" aria-label={`Actions for ${doc.title}`}><MoreHorizontal className="h-4 w-4" /></Button>
        </MenuTrigger>
        <MenuContent>
          {doc.status !== "published" && <MenuItem icon={<Send className="h-4 w-4" />} onSelect={() => act.setStatus.mutate({ id: doc.id, to: "publish" })}>Publish</MenuItem>}
          {doc.status === "published" && <MenuItem icon={<Undo2 className="h-4 w-4" />} onSelect={() => act.setStatus.mutate({ id: doc.id, to: "unpublish" })}>Back to draft</MenuItem>}
          {doc.status !== "archived" && doc.source_kind !== "article" && <MenuItem icon={<Archive className="h-4 w-4" />} onSelect={() => act.setStatus.mutate({ id: doc.id, to: "archive" })}>Archive</MenuItem>}
          <MenuItem icon={<RotateCw className="h-4 w-4" />} onSelect={() => act.reindex.mutate(doc.id)}>Read again</MenuItem>
          <MenuSeparator />
          <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={onDelete}>Delete</MenuItem>
        </MenuContent>
      </Menu>
    </span>
  );
}

function DocDialog({ tid, id, canEdit, onClose, onDelete }: { tid: string; id: string; canEdit: boolean; onClose: () => void; onDelete: (d: KnowledgeDoc) => void }) {
  const q = useKnowledgeDoc(tid, id);
  const sets = useKnowledgeSets(tid);
  const act = useKnowledgeActions(tid);
  const d = q.data?.document;
  const sections = q.data?.sections ?? [];
  const st = d ? statusLabel(d.status) : null;
  const ix = d ? indexState(d) : null;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide
      title={d ? <span dir="auto">{d.title}</span> : "Document"}
      description={d ? `${sourceLabel(d)} in ${d.collection_name}. ${d.status === "published" ? "AI agents and the copilot can use it." : "Not used until it is published."}` : undefined}
      footer={d && canEdit ? (
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button variant="outlineDanger" className="dark:text-red-300" onClick={() => onDelete(d)}><Trash2 className="h-4 w-4" />Delete</Button>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" loading={act.reindex.isPending} onClick={() => act.reindex.mutate(d.id)}><RotateCw className="h-4 w-4" />Read again</Button>
            {d.status !== "archived" && d.source_kind !== "article" && (
              <Button variant="secondary" loading={act.setStatus.isPending && act.setStatus.variables?.to === "archive"}
                onClick={() => act.setStatus.mutate({ id: d.id, to: "archive" })}><Archive className="h-4 w-4" />Archive</Button>
            )}
            {d.status === "published"
              ? <Button variant="secondary" loading={act.setStatus.isPending && act.setStatus.variables?.to === "unpublish"} onClick={() => act.setStatus.mutate({ id: d.id, to: "unpublish" })}><Undo2 className="h-4 w-4" />Back to draft</Button>
              : <Button loading={act.setStatus.isPending && act.setStatus.variables?.to === "publish"} onClick={() => act.setStatus.mutate({ id: d.id, to: "publish" })}><Send className="h-4 w-4" />Publish</Button>}
          </div>
        </div>
      ) : <Button variant="secondary" onClick={onClose}>Close</Button>}>
      {q.isLoading && <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>}
      {q.isError && <p role="alert" className="text-[13px] text-danger">{errorText(q.error)}</p>}
      {d && st && ix && (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-2">
            <div className="flex items-center gap-2"><dt className="text-muted-fg">Status</dt><dd><StatusPill tone={st.tone} dot>{st.label}</StatusPill></dd></div>
            <div className="flex items-center gap-2"><dt className="text-muted-fg">Read</dt><dd><StatusPill tone={ix.tone}>{ix.label}</StatusPill></dd></div>
            <div className="flex items-center gap-2"><dt className="text-muted-fg">Language</dt><dd>{languageLabel(d.lang)}</dd></div>
            <div className="flex items-center gap-2"><dt className="text-muted-fg">Changed</dt><dd>{relative(d.updated_at)}</dd></div>
            {d.source_url && (
              <div className="flex min-w-0 items-center gap-2 sm:col-span-2"><dt className="text-muted-fg">Address</dt>
                <dd className="min-w-0 truncate"><a className="text-primary underline-offset-2 hover:underline" href={d.source_url} target="_blank" rel="noreferrer noopener">{d.source_url}</a></dd></div>
            )}
            {d.published_at && <div className="flex items-center gap-2"><dt className="text-muted-fg">Published</dt><dd>{relative(d.published_at)}</dd></div>}
          </dl>
          {d.index_error && <p role="alert" className="rounded-md bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300">{d.index_error}</p>}
          {canEdit && sets.data && sets.data.items.length > 1 && (
            <Field label="Knowledge set" htmlFor="kb-move" hint="Which AI agents use this document depends on its set.">
              <Select id="kb-move" value={d.collection_id} disabled={act.move.isPending}
                onValueChange={(v) => v !== d.collection_id && act.move.mutate({ id: d.id, collection_id: v })}
                options={sets.data.items.map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
          )}
          <section aria-labelledby="kb-sections">
            <h3 id="kb-sections" className="mb-2 text-[13px] font-semibold">
              Sections {sections.length > 0 && <span className="font-normal text-muted-fg">({sections.length}{d.section_count > sections.length ? ` of ${d.section_count}` : ""})</span>}
            </h3>
            {sections.length === 0 && <p className="text-[13px] text-muted-fg">{d.index_status === "ready" ? "No text was found in this document." : "Sections appear once the document has been read."}</p>}
            <ol className="max-h-[50vh] space-y-2 overflow-y-auto pr-1" tabIndex={0} aria-label="Sections of the document">
              {sections.map((s) => (
                <li key={s.id} className="rounded-lg border border-border p-3">
                  <p className="mb-1 text-[12px] font-medium text-muted-fg" dir="auto">{s.citation}</p>
                  <p className="whitespace-pre-line text-[13px] leading-5" dir="auto">{s.content.length > 600 ? `${s.content.slice(0, 600)}…` : s.content}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </Dialog>
  );
}

type Source = "file" | "web" | "text";

function AddDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const sets = useKnowledgeSets(tid);
  const { add } = useKnowledgeActions(tid);
  const [source, setSource] = useState<Source>("file");
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [setId, setSetId] = useState("");
  const [lang, setLang] = useState("auto");
  const [publish, setPublish] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const items = sets.data?.items ?? [];
  const collection = setId || items.find((s) => s.is_default)?.id || items[0]?.id || "";
  const problem = file ? fileProblem(file) : null;
  const err = add.error instanceof ApiError ? add.error : null;
  const ready = !!collection && (source === "file" ? !!file && !problem : source === "web" ? /^https?:\/\/\S+$/i.test(url.trim()) : !!text.trim() && !!title.trim());
  const submit = () => {
    if (!ready) return;
    const common = { collection_id: collection, lang, publish };
    const n = source === "file" ? { kind: "file" as const, file: file!, title, ...common }
      : source === "web" ? { kind: "web" as const, url, title, ...common }
      : { kind: "text" as const, text, title, ...common };
    add.mutate(n, { onSuccess: onClose });
  };
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Add knowledge"
      description="Upload a file, add a page from your website or write an article. It is split into sections that answers can cite."
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} loading={add.isPending} disabled={!ready}>{publish ? "Add and publish" : "Add as draft"}</Button>
      </>}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <SegmentedControl label="Source" value={source} onChange={(v) => { setSource(v); add.reset(); }}
          options={[
            { value: "file", label: <span className="inline-flex items-center gap-1.5"><FileUp className="h-4 w-4" aria-hidden />File</span> },
            { value: "web", label: <span className="inline-flex items-center gap-1.5"><Globe className="h-4 w-4" aria-hidden />Web page</span> },
            { value: "text", label: <span className="inline-flex items-center gap-1.5"><PencilLine className="h-4 w-4" aria-hidden />Write</span> },
          ]} />
        {source === "file" && (
          <Field label="File" htmlFor="kb-file" hint="PDF, Word (.docx), HTML, Markdown or text, up to 10 MB. Scanned PDFs without text cannot be read yet." error={problem ?? undefined}>
            <input ref={input} id="kb-file" type="file" accept={ACCEPT} aria-invalid={!!problem}
              className="block w-full text-[13px] file:mr-3 file:rounded-md file:border file:border-border file:bg-card file:px-3 file:py-1.5 file:text-[13px] file:font-medium file:text-fg hover:file:bg-muted"
              onChange={(e) => { setFile(e.target.files?.[0] ?? null); add.reset(); }} />
          </Field>
        )}
        {source === "web" && (
          <Field label="Page address" htmlFor="kb-url" hint="A public page, such as an article in your help centre. Menus and footers are left out." error={fe(add.error, "url")}>
            <Input id="kb-url" type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://help.example.com/returns" spellCheck={false} />
          </Field>
        )}
        <Field label={source === "text" ? "Title" : "Title (optional)"} htmlFor="kb-title"
          hint={source === "text" ? undefined : "Taken from the document when left empty."} error={fe(add.error, "title")}>
          <Input id="kb-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} dir="auto" />
        </Field>
        {source === "text" && (
          <Field label="Article" htmlFor="kb-text" hint="Start a line with ## for a section heading. Each section can be cited on its own." error={fe(add.error, "text")}>
            <Textarea id="kb-text" value={text} onChange={(e) => setText(e.target.value)} rows={8} dir="auto"
              placeholder={"## How to return an item\nYou can return most items within 30 days..."} />
          </Field>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Knowledge set" htmlFor="kb-set">
            <Select id="kb-set" value={collection} onValueChange={setSetId} options={items.map((s) => ({ value: s.id, label: s.name }))} placeholder="Choose a set" />
          </Field>
          <Field label="Language" htmlFor="kb-lang">
            <Select id="kb-lang" value={lang} onValueChange={setLang} options={LANGS} />
          </Field>
        </div>
        <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
          <label htmlFor="kb-publish" className="text-[13px]">
            <span className="font-medium">Publish now</span>
            <span className="block text-muted-fg">Leave off to check the sections first. Drafts are never used in answers.</span>
          </label>
          <Switch id="kb-publish" checked={publish} onCheckedChange={setPublish} />
        </div>
        {err && !err.errors.length && <p role="alert" className="text-[13px] text-danger">{errorText(err)}</p>}
        {add.error && !(add.error instanceof ApiError) && <p role="alert" className="text-[13px] text-danger">{errorText(add.error)}</p>}
      </form>
    </Dialog>
  );
}

function SetsTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const sets = useKnowledgeSets(tid);
  const agents = useRegistryAgents(tid);
  const act = useKnowledgeActions(tid);
  const [editing, setEditing] = useState<KnowledgeSet | "new" | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeSet | null>(null);
  const names = useMemo(() => new Map((agents.data?.items ?? []).map((a) => [a.agent_id, a.name])), [agents.data]);
  const name = (id: string) => names.get(id) ?? id;
  if (sets.isLoading) return <div className="grid gap-3 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-32" />)}</div>;
  if (sets.isError) return <p role="alert" className="text-[13px] text-danger">Knowledge sets could not be loaded. {errorText(sets.error)}</p>;
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-[13px] text-muted-fg">A knowledge set decides who answers from its documents: every AI agent, chosen AI agents, the agent copilot, or a mix.</p>
        {canEdit && <Button variant="secondary" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New knowledge set</Button>}
      </div>
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {(sets.data?.items ?? []).map((s) => (
          <li key={s.id}>
            <Card className="flex h-full flex-col p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-[15px] font-semibold" dir="auto">{s.name}</h3>
                  {s.is_default && <StatusPill tone="info" className="mt-1">Default for new documents</StatusPill>}
                </div>
                {canEdit && (
                  <div className="flex shrink-0 gap-1">
                    <Button variant="ghost" size="iconSm" aria-label={`Edit ${s.name}`} onClick={() => setEditing(s)}><PencilLine className="h-4 w-4" /></Button>
                    {!s.is_default && <Button variant="ghost" size="iconSm" aria-label={`Delete ${s.name}`} onClick={() => setDeleting(s)}><Trash2 className="h-4 w-4" /></Button>}
                  </div>
                )}
              </div>
              {s.description && <p className="mt-2 text-[13px] text-muted-fg" dir="auto">{s.description}</p>}
              <dl className="mt-auto space-y-1 pt-3 text-[13px]">
                <div><dt className="inline text-muted-fg">Used by: </dt><dd className="inline">{audienceText(s, name)}</dd></div>
                <div><dt className="inline text-muted-fg">Documents: </dt><dd className="inline">{s.published} published{s.documents > s.published ? `, ${s.documents - s.published} not published` : ""}</dd></div>
              </dl>
            </Card>
          </li>
        ))}
      </ul>
      {editing && <SetDialog tid={tid} set={editing === "new" ? null : editing} agents={agents.data?.items ?? []} agentsMissing={agents.isError} onClose={() => setEditing(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete "${deleting?.name ?? ""}"?`}
        description="Only an empty set can be deleted. Move its documents to another set first."
        busy={act.removeSet.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && act.removeSet.mutate(deleting.id, { onSuccess: () => setDeleting(null) })}
      />
    </>
  );
}

function SetDialog({ tid, set, agents, agentsMissing, onClose }: {
  tid: string; set: KnowledgeSet | null; agents: Array<{ agent_id: string; name: string }>; agentsMissing: boolean; onClose: () => void;
}) {
  const { saveSet } = useKnowledgeActions(tid);
  const [name, setName] = useState(set?.name ?? "");
  const [description, setDescription] = useState(set?.description ?? "");
  const [allAgents, setAllAgents] = useState(set?.all_agents ?? false);
  const [copilot, setCopilot] = useState(set?.copilot ?? false);
  const [chosen, setChosen] = useState<string[]>(set?.agent_ids ?? []);
  const [extra, setExtra] = useState("");
  const err = saveSet.error instanceof ApiError ? saveSet.error : null;
  // agents chosen earlier that are no longer in the registry stay listed so they can be removed
  const options = [...agents.map((a) => ({ id: a.agent_id, name: a.name })), ...chosen.filter((id) => !agents.some((a) => a.agent_id === id)).map((id) => ({ id, name: id }))];
  const toggle = (id: string, on: boolean) => setChosen((c) => (on ? [...c, id] : c.filter((x) => x !== id)));
  const submit = () => saveSet.mutate({ id: set?.id, name, description, all_agents: allAgents, copilot, agent_ids: chosen }, { onSuccess: onClose });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={set ? `Edit ${set.name}` : "New knowledge set"}
      description="Choose who answers from the documents in this set."
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} loading={saveSet.isPending} disabled={!name.trim()}>Save</Button>
      </>}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label="Name" htmlFor="ks-name" error={fe(saveSet.error, "name")}>
          <Input id="ks-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Billing" dir="auto" autoFocus />
        </Field>
        <Field label="Description (optional)" htmlFor="ks-desc">
          <Input id="ks-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} dir="auto" />
        </Field>
        <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
          <label htmlFor="ks-copilot" className="text-[13px]"><span className="font-medium">Agent copilot</span>
            <span className="block text-muted-fg">Suggest these documents to people on calls and chats.</span></label>
          <Switch id="ks-copilot" checked={copilot} onCheckedChange={setCopilot} />
        </div>
        <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
          <label htmlFor="ks-all" className="text-[13px]"><span className="font-medium">Every AI agent</span>
            <span className="block text-muted-fg">Including AI agents added later.</span></label>
          <Switch id="ks-all" checked={allAgents} onCheckedChange={setAllAgents} />
        </div>
        {!allAgents && (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-[13px] font-medium">Chosen AI agents</legend>
            {options.length === 0 && <p className="text-[13px] text-muted-fg">{agentsMissing ? "AI agents could not be listed. Add one by its id below." : "No AI agents yet."}</p>}
            {options.map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={chosen.includes(a.id)} onChange={(e) => toggle(a.id, e.target.checked)} />
                <span>{a.name}</span>{a.name !== a.id && <span className="text-muted-fg">{a.id}</span>}
              </label>
            ))}
            {agentsMissing && (
              <div className="flex gap-2">
                <Input aria-label="AI agent id" value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="billing_bot" spellCheck={false} />
                <Button type="button" variant="secondary" disabled={!extra.trim()} onClick={() => { toggle(extra.trim(), true); setExtra(""); }}>Add</Button>
              </div>
            )}
            {fe(saveSet.error, "agent_ids") && <p className="text-[13px] text-danger">{fe(saveSet.error, "agent_ids")}</p>}
          </fieldset>
        )}
        {err && !err.errors.length && <p role="alert" className="text-[13px] text-danger">{errorText(err)}</p>}
      </form>
    </Dialog>
  );
}

function SearchTab({ tid }: { tid: string }) {
  const agents = useRegistryAgents(tid);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [as, setAs] = useState("any");
  const searchAs: SearchAs = as.startsWith("agent:") ? { audience: "agent", agent: as.slice(6) } : { audience: as as SearchAs["audience"] };
  const res = useKnowledgeSearch(tid, query, searchAs);
  const hits = res.data?.items ?? [];
  return (
    <Card className="p-4 sm:p-5">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); setQuery(text.trim()); }}>
        <div className="min-w-0 flex-1 basis-64">
          <Field label="Question" htmlFor="kb-q">
            <Input id="kb-q" value={text} onChange={(e) => setText(e.target.value)} placeholder="How long does a refund take?" dir="auto" />
          </Field>
        </div>
        <div className="w-full sm:w-64">
          <Field label="Answer as" htmlFor="kb-as">
            <Select id="kb-as" value={as} onValueChange={setAs} options={[
              { value: "any", label: "Everything published" },
              { value: "copilot", label: "Agent copilot" },
              { value: "ai_agents", label: "Any AI agent" },
              ...(agents.data?.items ?? []).map((a) => ({ value: `agent:${a.agent_id}`, label: a.name })),
            ]} />
          </Field>
        </div>
        <Button type="submit" disabled={text.trim().length < 2}><Search className="h-4 w-4" />Search</Button>
      </form>
      <div className="mt-4" aria-live="polite">
        {!query && <p className="text-[13px] text-muted-fg">Ask a question the way a customer would, in English or Arabic, to see which sections an AI agent would answer from.</p>}
        {query && res.isFetching && <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>}
        {query && res.isError && <p role="alert" className="text-[13px] text-danger">{errorText(res.error)}</p>}
        {query && res.isSuccess && !res.isFetching && hits.length === 0 && <p className="text-[13px]">Nothing published answers this yet.</p>}
        {hits.length > 0 && !res.isFetching && (
          <ol className="space-y-2" aria-label="Search results">
            {hits.map((h, i) => (
              <li key={h.section_id} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] font-semibold" dir="auto">{i + 1}. {h.citation}</p>
                  <span className="flex flex-wrap gap-1">
                    {h.signals.keyword && <StatusPill tone="neutral" title="Matched words">Words</StatusPill>}
                    {h.signals.fuzzy && <StatusPill tone="neutral" title="Matched despite a different spelling">Spelling</StatusPill>}
                    {h.signals.meaning && <StatusPill tone="ai" title={`Similar meaning (${h.signals.similarity ?? ""})`}>Meaning</StatusPill>}
                    <StatusPill tone="info" title="Relevance, 0 to 1">{h.score.toFixed(2)}</StatusPill>
                  </span>
                </div>
                <p className="mt-1 text-[13px] leading-5 text-muted-fg" dir="auto">{h.snippet}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Card>
  );
}
