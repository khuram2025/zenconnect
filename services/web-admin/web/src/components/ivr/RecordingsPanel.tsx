import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Mic, Square, Trash2, Upload } from "lucide-react";
import { errorText } from "@/lib/api";
import { rolesIn, useMe } from "@/lib/session";
import { ivr, promptAudioUrl, type PromptMeta } from "@/lib/ivr";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";

const MAX_BYTES = 5 * 1024 * 1024;
const RATE = 16_000;
const LANGS = [{ value: "en", label: "English" }, { value: "ar", label: "Arabic" }, { value: "ur", label: "Urdu" }, { value: "hi", label: "Hindi" }, { value: "fr", label: "French" }];

/**
 * Recorded prompts (greetings, menus, holiday messages). The phone system plays WAV
 * files (16-bit PCM, mono, 8 or 16 kHz); the browser converts whatever is uploaded or
 * recorded to 16 kHz mono first, so any common audio file works.
 */
export function RecordingsPanel({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin") || roles.has("developer");
  const list = useQuery({ queryKey: ["ivr", tid, "prompts"], queryFn: () => ivr<{ items: PromptMeta[] }>(tid, "prompts") });
  const [adding, setAdding] = useState<{ name?: string; language?: string } | null>(null);
  const [deleting, setDeleting] = useState<PromptMeta | null>(null);
  const remove = useMutation({
    mutationFn: (p: PromptMeta) => ivr(tid, `prompts/${encodeURIComponent(p.name)}/${encodeURIComponent(p.language)}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Recording deleted"); setDeleting(null); qc.invalidateQueries({ queryKey: ["ivr", tid, "prompts"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = list.data?.items ?? [];

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <p className="max-w-2xl text-[13px] text-muted-fg">
            Upload or record your own greetings and messages. Pick one as the receptionist's greeting, or use it in any play step on the canvas. Without a recording, callers hear the text read out by the system voice.
          </p>
          {canEdit && <Button onClick={() => setAdding({})}><Upload className="h-4 w-4" />Add recording</Button>}
        </div>
        {list.isLoading ? (
          <div className="space-y-2 p-5"><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
        ) : !items.length ? (
          <EmptyState icon={<Mic />} title="No recordings yet" description="Record a greeting in your own voice, or upload one from a studio (MP3, WAV, M4A and most other formats)." />
        ) : (
          <Table>
            <thead>
              <tr><Th>Name</Th><Th>Language</Th><Th>Length</Th><Th>Listen</Th><Th className="w-24" /></tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <Td>
                    <div className="font-mono text-[13px]">{p.name}</div>
                    {p.description && <div className="text-[12px] text-muted-fg">{p.description}</div>}
                  </Td>
                  <Td>{LANGS.find((l) => l.value === p.language)?.label ?? p.language}</Td>
                  <Td className="tabular">{(p.duration_ms / 1000).toFixed(1)} s</Td>
                  <Td><audio controls preload="none" src={promptAudioUrl(tid, p)} className="h-8 w-60" /></Td>
                  <Td className="text-right">
                    {canEdit && (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setAdding({ name: p.name, language: p.language })}>Replace</Button>
                        <Button size="iconSm" variant="ghost" aria-label={`Delete ${p.name}`} onClick={() => setDeleting(p)}><Trash2 className="h-4 w-4" /></Button>
                      </div>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {adding && <AddRecording tid={tid} initial={adding} onClose={() => setAdding(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""} (${deleting?.language ?? ""})?`}
        description="Flows that play it fall back to their spoken text. Published flows keep working."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

function AddRecording({ tid, initial, onClose }: { tid: string; initial: { name?: string; language?: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(initial.name ?? "");
  const [language, setLanguage] = useState(initial.language ?? "en");
  const [description, setDescription] = useState("");
  const [wav, setWav] = useState<{ bytes: Uint8Array; seconds: number; url: string } | null>(null);
  const [converting, setConverting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);

  useEffect(() => () => { if (wav) URL.revokeObjectURL(wav.url); }, [wav]);
  useEffect(() => () => recorder.current?.stream.getTracks().forEach((t) => t.stop()), []);

  const take = async (blob: Blob) => {
    setProblem(null);
    setConverting(true);
    try {
      const out = await toWav(blob);
      if (out.bytes.length > MAX_BYTES) throw new Error(`That is ${Math.round(out.seconds)} seconds; recordings can be up to about 160 seconds.`);
      setWav({ ...out, url: URL.createObjectURL(new Blob([out.bytes.buffer as ArrayBuffer], { type: "audio/wav" })) });
    } catch (e) {
      setProblem(e instanceof Error && e.message && !/decode/i.test(e.message) ? e.message : "The browser could not read that file. Try MP3, WAV or M4A.");
    } finally {
      setConverting(false);
    }
  };

  const startRecording = async () => {
    setProblem(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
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
      setProblem("The browser could not use a microphone. Allow microphone access, or upload a file instead.");
    }
  };
  const stopRecording = () => {
    recorder.current?.stop();
    recorder.current = null;
    setRecording(false);
  };

  const save = useMutation({
    mutationFn: () =>
      ivr<PromptMeta>(tid, `prompts/${encodeURIComponent(name)}/${encodeURIComponent(language)}`, {
        method: "PUT",
        body: { audio_base64: toBase64(wav!.bytes), description: description.trim() || null },
      }),
    onSuccess: (p) => {
      toast.success(`${p.name} saved`);
      qc.invalidateQueries({ queryKey: ["ivr", tid, "prompts"] });
      onClose();
    },
    onError: (e) => setProblem(errorText(e)),
  });
  const nameOk = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={initial.name ? `Replace ${initial.name}` : "Add a recording"}
      description="Record in a quiet room, or upload a file. It is converted to the phone system's format (16 kHz mono WAV) in your browser."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!wav || !nameOk || recording || converting}>Save recording</Button></>}
    >
      <div className="space-y-5">
        {problem && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{problem}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="rec-name" hint="Lower case, digits, - and _, e.g. main-greeting" error={name && !nameOk ? "Use a-z, 0-9, - and _ only" : undefined}>
            <Input id="rec-name" value={name} disabled={!!initial.name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))} className="font-mono" autoFocus={!initial.name} />
          </Field>
          <Field label="Language" htmlFor="rec-lang">
            {initial.language ? <Input id="rec-lang" value={LANGS.find((l) => l.value === language)?.label ?? language} disabled /> : <Select id="rec-lang" value={language} onValueChange={setLanguage} options={LANGS} />}
          </Field>
        </div>
        <Field label="Note" htmlFor="rec-desc" hint="Optional, e.g. what it says">
          <Input id="rec-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          {recording ? (
            <Button variant="danger" onClick={stopRecording}><Square className="h-4 w-4" />Stop recording</Button>
          ) : (
            <Button variant="secondary" onClick={startRecording} disabled={converting}><Mic className="h-4 w-4" />Record now</Button>
          )}
          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-[13.5px] font-medium shadow-sm hover:bg-muted">
            <Upload className="h-4 w-4" />Upload a file
            <input type="file" accept="audio/*" className="sr-only" onChange={(e) => e.target.files?.[0] && take(e.target.files[0])} disabled={recording || converting} />
          </label>
          {recording && <span className="flex items-center gap-1.5 text-[13px] text-danger"><span className="h-2 w-2 animate-pulse rounded-full bg-danger" />Recording…</span>}
          {converting && <span className="text-[13px] text-muted-fg">Converting…</span>}
        </div>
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

/** Decode any audio the browser understands and render it as 16 kHz, mono, 16-bit PCM WAV. */
async function toWav(blob: Blob): Promise<{ bytes: Uint8Array; seconds: number }> {
  const data = await blob.arrayBuffer();
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(data.slice(0));
  } finally {
    void ctx.close();
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * RATE));
  const off = new OfflineAudioContext(1, frames, RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const out = (await off.startRendering()).getChannelData(0);
  const bytes = new Uint8Array(44 + out.length * 2);
  const v = new DataView(bytes.buffer);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + out.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, out.length * 2, true);
  for (let i = 0; i < out.length; i++) {
    const s = Math.max(-1, Math.min(1, out[i]!));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return { bytes, seconds: out.length / RATE };
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
