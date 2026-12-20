import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Mic, Square, Trash2, Upload } from "lucide-react";
import { api, del, errorText } from "@/lib/api";
import { toBase64, toWav } from "@/lib/wav";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export type GreetingKind = "default" | "available" | "away" | "dnd" | "out_of_office" | "lunch" | "business_trip" | "busy";
interface Greeting { kind: GreetingKind; duration_ms: number; sha256: string; updated_at: string }

const KINDS: Array<{ kind: GreetingKind; title: string; hint: string }> = [
  { kind: "default", title: "Default greeting", hint: "Plays in every status that has no greeting of its own" },
  { kind: "available", title: "Available", hint: "Didn't answer while available" },
  { kind: "busy", title: "Busy", hint: "Already on a call" },
  { kind: "away", title: "Away", hint: "Status is away" },
  { kind: "dnd", title: "Do not disturb", hint: "Status is DND" },
  { kind: "out_of_office", title: "Out of office", hint: "Status is out of office" },
  { kind: "lunch", title: "Lunch", hint: "Status is lunch (without one: the Available greeting)" },
  { kind: "business_trip", title: "Business trip", hint: "Status is business trip (without one: the Out of office greeting)" },
];
const MAX_BYTES = 5 * 1024 * 1024;

/** Recorded voicemail greetings per status: record in the browser or upload any audio file. */
export function VoicemailGreetings({ tid, extId, canEdit }: { tid: string; extId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const base = `/tenants/${tid}/extensions/${extId}/greetings`;
  const list = useQuery({ queryKey: ["greetings", tid, extId], queryFn: () => api<{ items: Greeting[] }>(base) });
  const have = new Map((list.data?.items ?? []).map((g) => [g.kind, g]));
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["greetings", tid, extId] });
    qc.invalidateQueries({ queryKey: ["ext-settings", tid] });
  };
  return (
    <div className="divide-y divide-border rounded-xl border border-border">
      {KINDS.map((k) => (
        <GreetingRow key={k.kind} {...k} url={`/api/v1${base}/${k.kind}`} greeting={have.get(k.kind)} canEdit={canEdit}
          onSave={async (bytes) => {
            await api(`${base}/${k.kind}`, { method: "PUT", body: { audio_base64: toBase64(bytes) } });
            toast.success(`${k.title} saved`);
            refresh();
          }}
          onDelete={async () => {
            await del(`${base}/${k.kind}`);
            toast.success(`${k.title} removed`);
            refresh();
          }}
        />
      ))}
    </div>
  );
}

function GreetingRow({ title, hint, url, greeting, canEdit, onSave, onDelete }: {
  title: string; hint: string; url: string; greeting?: Greeting; canEdit: boolean;
  onSave: (bytes: Uint8Array) => Promise<void>; onDelete: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<"rec" | "work" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  useEffect(() => () => recorder.current?.stream.getTracks().forEach((t) => t.stop()), []);

  const take = async (blob: Blob) => {
    setBusy("work");
    setProblem(null);
    try {
      const out = await toWav(blob);
      if (out.bytes.length > MAX_BYTES) throw new Error("Greetings can be up to about 160 seconds.");
      await onSave(out.bytes);
    } catch (e) {
      setProblem(e instanceof Error && e.message && !/decode/i.test(e.message) && !(e as { status?: number }).status ? e.message : errorText(e));
    }
    setBusy(null);
  };
  const record = async () => {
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
      setBusy("rec");
    } catch {
      setProblem("The browser could not use a microphone. Allow access, or upload a file.");
    }
  };
  const stop = () => {
    recorder.current?.stop();
    recorder.current = null;
  };

  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-[180px] flex-1">
        <div className="flex items-center gap-2 text-[13.5px] font-medium">{title}{greeting ? <Badge tone="success">{(greeting.duration_ms / 1000).toFixed(1)} s</Badge> : <Badge>Standard message</Badge>}</div>
        <div className="text-[12.5px] text-muted-fg">{hint}</div>
        {problem && <div className="mt-1 text-[12.5px] text-danger">{problem}</div>}
      </div>
      {greeting && <audio controls preload="none" src={`${url}?v=${greeting.sha256.slice(0, 12)}`} className="h-8 w-56" />}
      {canEdit && (
        <div className="flex items-center gap-1.5">
          {busy === "rec" ? (
            <Button size="sm" variant="danger" onClick={stop}><Square className="h-3.5 w-3.5" />Stop</Button>
          ) : (
            <Button size="sm" variant="secondary" onClick={record} disabled={!!busy}><Mic className="h-3.5 w-3.5" />Record</Button>
          )}
          <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm hover:bg-muted">
            <Upload className="h-3.5 w-3.5" />{busy === "work" ? "Saving…" : "Upload"}
            <input type="file" accept="audio/*" className="sr-only" disabled={!!busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void take(f); }} />
          </label>
          {greeting && <Button size="iconSm" variant="ghost" aria-label={`Remove ${title}`} onClick={() => onDelete().catch((e) => setProblem(errorText(e)))}><Trash2 className="h-4 w-4" /></Button>}
        </div>
      )}
    </div>
  );
}
