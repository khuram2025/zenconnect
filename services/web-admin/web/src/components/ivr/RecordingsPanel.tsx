import { type FlowDef, langLabel, stepTitle } from "@/lib/ivr-flow";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Headphones, Search, Mic, Square, Trash2, Upload } from "lucide-react";
import { errorText } from "@/lib/api";
import { rolesIn, useMe } from "@/lib/session";
import { ivr, promptAudioUrl, type PromptMeta } from "@/lib/ivr";
import { toBase64, toWav } from "@/lib/wav";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";

const MAX_BYTES = 5 * 1024 * 1024;
const LANGS = [
  { value: "en", label: "English" },
  { value: "ar", label: "Arabic" },
  { value: "ur", label: "Urdu" },
  { value: "hi", label: "Hindi" },
  { value: "fr", label: "French" },
];

/**
 * Recorded prompts (greetings, menus, holiday messages). The phone system plays WAV
 * files (16-bit PCM, mono, 8 or 16 kHz); the browser converts whatever is uploaded or
 * recorded to 16 kHz mono first, so any common audio file works.
 */
export function RecordingsPanel({ tid, flow }: { tid: string; flow?: FlowDef }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin") || roles.has("developer");
  const list = useQuery({
    queryKey: ["ivr", tid, "prompts"],
    queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts"),
  });
  const [adding, setAdding] = useState<{ name?: string; language?: string } | null>(null);
  const [deleting, setDeleting] = useState<PromptMeta | null>(null);
  const remove = useMutation({
    mutationFn: (p: PromptMeta) =>
      ivr(tid, `prompts/${encodeURIComponent(p.name)}/${encodeURIComponent(p.language)}`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      toast.success("Recording deleted");
      setDeleting(null);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "prompts"] });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const [filter, setFilter] = useState(flow ? "flow" : "all"),
    [query, search] = useState(""),
    [lang, setLang] = useState("");
  const uses = flow ? mediaUses(flow) : new Map<string, string[]>();
  const all = list.data?.items ?? [];
  const items = all
    .filter(
      (p) =>
        (filter !== "flow" || uses.has(p.language + "/" + p.name)) &&
        (!lang || p.language === lang) &&
        [p.name, p.description, ...(uses.get(p.language + "/" + p.name) ?? [])]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase().trim()),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language));

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <p className="max-w-2xl text-[13px] text-muted-fg">
            Upload or record a message. Choose it on a step and publish the draft to change what callers hear.
          </p>
          {canEdit && (
            <Button onClick={() => setAdding({})}>
              <Upload className="h-4 w-4" />
              Add recording
            </Button>
          )}
        </div>
        <div className="space-y-3 border-b border-border p-3">
          {flow && (
            <div className="flex gap-2">
              {["flow", "all"].map((k) => (
                <Button
                  key={k}
                  size="sm"
                  variant={filter === k ? "primary" : "secondary"}
                  onClick={() => setFilter(k)}
                >
                  {k === "flow" ? "This flow" : "All recordings"}
                </Button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Search size={16} />
            <Input
              aria-label="Search IVR media"
              className="min-w-28 flex-1"
              value={query}
              onChange={(e) => search(e.target.value)}
              placeholder="Search by recording or step"
            />
            <select
              aria-label="Filter recordings by language"
              className="rounded-lg border border-border bg-card p-2 text-sm"
              value={lang}
              onChange={(e) => setLang(e.target.value)}
            >
              <option value="">All languages</option>
              {[...new Set(all.map((p) => p.language))].sort().map((l) => (
                <option value={l} key={l}>
                  {langLabel(l)}
                </option>
              ))}
            </select>
          </div>
          <p className="text-xs text-muted-fg">
            {items.length} recordings · Replace updates every use of that name and language, including live
            flows.
          </p>
        </div>
        {list.isError ? (
          <p role="alert" className="p-4 text-danger">
            Could not load media. <button onClick={() => list.refetch()}>Retry</button>
          </p>
        ) : list.isLoading ? (
          <div className="space-y-2 p-5">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : !items.length ? (
          <EmptyState
            icon={<Mic />}
            title={all.length ? "No matching recordings" : "No recordings yet"}
            description="Try another filter or add a recording from a microphone or local audio file."
          />
        ) : (
          <div className="divide-y divide-border">
            {items.map((p) => (
              <article key={p.id} className="space-y-2 px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md bg-subtle px-2 py-1 text-xs">{langLabel(p.language)}</span>
                  <strong className="break-all">{p.name}</strong>
                  <span className="ml-auto text-xs text-muted-fg">
                    {(p.duration_ms / 1000).toFixed(1)} s · {p.sample_rate / 1000} kHz
                  </span>
                </div>
                {uses.has(p.language + "/" + p.name) && (
                  <p className="text-xs text-primary">{uses.get(p.language + "/" + p.name)?.join(" · ")}</p>
                )}
                {p.description && (
                  <p className="text-xs text-muted-fg" dir="auto">
                    {p.description}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <MediaPlayer tid={tid} p={p} />
                  {canEdit && (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setAdding({ name: p.name, language: p.language })}
                      >
                        Replace
                      </Button>
                      {!flow && (
                        <Button
                          size="iconSm"
                          variant="ghost"
                          aria-label={"Delete " + p.name + " " + p.language}
                          onClick={() => setDeleting(p)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </Card>
      {adding && (
        <AddRecording
          tid={tid}
          initial={adding}
          onSaved={() => {
            setFilter("all");
            search("");
            setLang("");
          }}
          onClose={() => setAdding(null)}
        />
      )}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""} (${deleting?.language ?? ""})?`}
        description="This can silence greetings in published flows and queues. Check all uses before deleting this shared file."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

export function AddRecording({
  tid,
  initial,
  onSaved,
  onClose,
}: {
  onSaved?: (p: PromptMeta) => void;
  tid: string;
  initial: { name?: string; language?: string };
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(initial.name ?? "");
  const [language, setLanguage] = useState(initial.language ?? "en");
  const library = useQuery({
    queryKey: ["ivr", tid, "prompts"],
    queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts"),
  });
  const current = library.data?.items.find((p) => p.name === name && p.language === language);
  const [confirmed, confirm] = useState("");
  const [description, setDescription] = useState(
    library.data?.items.find((p) => p.name === initial.name && p.language === initial.language)
      ?.description ?? "",
  );
  const [wav, setWav] = useState<{ bytes: Uint8Array; seconds: number; url: string } | null>(null);
  const [converting, setConverting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);

  useEffect(
    () => () => {
      if (wav) URL.revokeObjectURL(wav.url);
    },
    [wav],
  );
  useEffect(() => () => recorder.current?.stream.getTracks().forEach((t) => t.stop()), []);

  const take = async (blob: Blob) => {
    setProblem(null);
    setWav(null);
    confirm("");
    setConverting(true);
    try {
      const out = await toWav(blob);
      if (out.bytes.length > MAX_BYTES)
        throw new Error(
          `That is ${Math.round(out.seconds)} seconds; recordings can be up to about 160 seconds.`,
        );
      setWav({
        ...out,
        url: URL.createObjectURL(new Blob([out.bytes.buffer as ArrayBuffer], { type: "audio/wav" })),
      });
    } catch (e) {
      setProblem(
        e instanceof Error && e.message && !/decode/i.test(e.message)
          ? e.message
          : "The browser could not read that file. Try MP3, WAV or M4A.",
      );
    } finally {
      setConverting(false);
    }
  };

  const startRecording = async () => {
    setProblem(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      const r = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        void take(new Blob(chunks, { type: r.mimeType }));
      };
      recorder.current = r;
      r.start();
      setRecording(true);
    } catch {
      setProblem(
        "The browser could not use a microphone. Allow microphone access, or upload a file instead.",
      );
    }
  };
  const stopRecording = () => {
    recorder.current?.stop();
    recorder.current = null;
    setRecording(false);
  };

  const save = useMutation({
    mutationFn: async () => {
      const latest = (await ivr<{ items: PromptMeta[] }>(tid, "prompts")).items.find(
        (p) => p.name === name && p.language === language,
      );
      if (initial.name ? !latest || confirmed !== latest.sha256 : !!latest)
        throw new Error("The library has changed. Reopen it and check this name before saving.");
      return ivr<PromptMeta>(tid, `prompts/${encodeURIComponent(name)}/${encodeURIComponent(language)}`, {
        method: "PUT",
        body: { audio_base64: toBase64(wav!.bytes), description: description.trim() || null },
      });
    },
    onSuccess: (p) => {
      toast.success(`${p.name} saved`);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "prompts"] });
      onSaved?.(p);
      onClose();
    },
    onError: (e) => setProblem(errorText(e)),
  });
  const nameOk = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && !save.isPending && onClose()}
      title={initial.name ? `Replace ${initial.name}` : "Add a recording"}
      description="Record in a quiet room, or upload a file. It is converted to the phone system's format (16 kHz mono WAV) in your browser."
      footer={
        <>
          <Button variant="secondary" disabled={save.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => save.mutate()}
            loading={save.isPending}
            disabled={
              !wav ||
              !nameOk ||
              recording ||
              converting ||
              !library.data ||
              library.isError ||
              (initial.name ? !current || confirmed !== current.sha256 : !!current)
            }
          >
            {initial.name ? "Replace everywhere" : initial.language ? "Save and select" : "Save recording"}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {library.isError && (
          <p role="alert" className="text-danger">
            Could not check the recording library. Reopen this form.
          </p>
        )}
        {current && !initial.name && (
          <p role="alert" className="text-sm text-danger">
            Already used for this language. Choose a new name to keep the original.
          </p>
        )}
        {initial.name && current && (
          <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
            <strong>Current recording · {langLabel(current.language)}</strong>
            <MediaPlayer p={current} tid={tid} />
            <p>
              Replacing changes all flows and queues using this file after synchronization. To change only one
              step, upload a new name from that step.
            </p>
          </div>
        )}
        {problem && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{problem}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Name"
            htmlFor="rec-name"
            hint="Lower case, digits, - and _, e.g. main-greeting"
            error={name && !nameOk ? "Use a-z, 0-9, - and _ only" : undefined}
          >
            <Input
              id="rec-name"
              value={name}
              disabled={!!initial.name}
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
              className="font-mono"
              autoFocus={!initial.name}
            />
          </Field>
          <Field label="Language" htmlFor="rec-lang">
            {initial.language ? (
              <Input
                id="rec-lang"
                value={LANGS.find((l) => l.value === language)?.label ?? language}
                disabled
              />
            ) : (
              <Select id="rec-lang" value={language} onValueChange={setLanguage} options={LANGS} />
            )}
          </Field>
        </div>
        <Field label="Note" htmlFor="rec-desc" hint="Optional, e.g. what it says">
          <Input
            id="rec-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={500}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          {recording ? (
            <Button variant="danger" onClick={stopRecording}>
              <Square className="h-4 w-4" />
              Stop recording
            </Button>
          ) : (
            <Button variant="secondary" onClick={startRecording} disabled={converting}>
              <Mic className="h-4 w-4" />
              Record now
            </Button>
          )}
          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-[13.5px] font-medium shadow-sm hover:bg-muted">
            <Upload className="h-4 w-4" />
            Upload a file
            <input
              type="file"
              accept="audio/*"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void take(file);
              }}
              disabled={recording || converting}
            />
          </label>
          {recording && (
            <span className="flex items-center gap-1.5 text-[13px] text-danger">
              <span className="h-2 w-2 animate-pulse rounded-full bg-danger" />
              Recording…
            </span>
          )}
          {converting && <span className="text-[13px] text-muted-fg">Converting…</span>}
        </div>
        {wav && initial.name && current && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={confirmed === current.sha256}
              onChange={(e) => confirm(e.target.checked ? current.sha256 : "")}
            />
            Replace this shared recording for all callers
          </label>
        )}
        {wav && (
          <div className="flex items-center gap-3 rounded-lg border border-border p-3">
            <audio controls src={wav.url} className="h-8 flex-1" />
            <span className="text-[12.5px] tabular text-muted-fg">{wav.seconds.toFixed(1)} s</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function MediaPlayer({ tid, p }: { tid: string; p: PromptMeta }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="min-w-36 flex-1">
      <audio
        key={p.sha256}
        controls
        preload="none"
        aria-label={"Play " + p.name + " " + langLabel(p.language)}
        className="h-9 w-full"
        src={promptAudioUrl(tid, p)}
        onError={() => setFailed(true)}
        onPlaying={() => setFailed(false)}
      />
      {failed && (
        <p role="alert" className="text-xs text-danger">
          Playback failed. Reopen the library to refresh this recording.
        </p>
      )}
    </div>
  );
}
export function mediaUses(flow: FlowDef) {
  const uses = new Map<string, string[]>();
  for (const n of flow.nodes) {
    for (const field of ["prompt", "retry_prompt", "invalid_prompt", "no_input_prompt"]) {
      const p = (n as unknown as Record<string, { audio?: Record<string, string> }>)[field];
      for (const [lang, name] of Object.entries(p?.audio ?? {})) {
        const k = lang + "/" + name;
        uses.set(k, [
          ...new Set([
            ...(uses.get(k) ?? []),
            stepTitle(n) + " · " + n.id + (field !== "prompt" ? " · " + field.replaceAll("_", " ") : ""),
          ]),
        ]);
      }
    }
  }
  return uses;
}
export function MediaLibrary({ tid, flow }: { tid: string; flow?: FlowDef }) {
  const [open, set] = useState(false);
  return (
    <>
      <Button variant="secondary" size={flow ? "sm" : "md"} onClick={() => set(true)}>
        <Headphones size={16} />
        IVR media
      </Button>
      {open && (
        <Dialog
          open
          wide
          onOpenChange={set}
          title="IVR media"
          description={
            flow
              ? "Recordings used by " +
                flow.name +
                ". To change one prompt, choose a step and upload or select a recording."
              : "Listen, upload or record in Arabic, English and other languages."
          }
        >
          <RecordingsPanel tid={tid} flow={flow} />
        </Dialog>
      )}
    </>
  );
}
