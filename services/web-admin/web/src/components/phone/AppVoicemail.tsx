import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Mail, MailOpen, Phone, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api, del, errorText, post } from "@/lib/api";
import { phone as fmtPhone, shortDuration } from "@/lib/format";
import { displayZone } from "@/lib/zone";
import type { VoicemailMessage } from "@/pages/PhonePage";
import { VoicemailText } from "./VoicemailText";

const from = (m: VoicemailMessage) => m.caller_name || fmtPhone(m.caller_number) || "Unknown caller";
const at = (m: VoicemailMessage) => m.created_at
  ? new Date(m.created_at).toLocaleString(undefined, { timeZone: displayZone(), month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

/** The recording, fetched with the phone's own session (an <audio src> cannot carry its header). */
function Recording({ path }: { path: string }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let made = "";
    const stop = new AbortController();
    fetch("/api/v1" + path, { headers: { "X-Zen-Phone": "1" }, signal: stop.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const blob = await r.blob();
        if (!stop.signal.aborted) setUrl(made = URL.createObjectURL(blob));
      })
      .catch(() => { if (!stop.signal.aborted) setFailed(true); });
    return () => { stop.abort(); if (made) URL.revokeObjectURL(made); };
  }, [path]);
  if (failed) return <p role="alert">The recording is not available.</p>;
  return url ? <audio controls src={url} className="w-full" aria-label="Voicemail recording" /> : <p>Loading the recording…</p>;
}

/** The phone app's voicemail: the list, then one message with its recording and its text. */
export function AppVoicemail({ tid, extension, canCall, call }: {
  tid: string; extension: string; canCall: boolean; call: (number: string, name?: string) => void;
}) {
  const qc = useQueryClient();
  const base = `/tenants/${tid}/me/voicemail`;
  const key = ["app-voicemail", tid, extension];
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: VoicemailMessage[] }>(base), refetchInterval: 30000 });
  const read = useMutation({ mutationFn: (id: string) => post(`${base}/${id}`, { action: "read" }), onSettled: () => qc.invalidateQueries({ queryKey: key }) });
  const remove = useMutation({
    mutationFn: (id: string) => del(`${base}/${id}`),
    onSuccess: () => { setOpen(null); void qc.invalidateQueries({ queryKey: key }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const m = q.data?.items.find((x) => x.id === open);
  if (m) {
    return (
      <section className="space-y-4">
        <Button variant="ghost" onClick={() => setOpen(null)}><ChevronLeft size={17} />Voicemail</Button>
        <h2 dir="auto">{from(m)}</h2>
        <p>{fmtPhone(m.caller_number)} · {at(m)} · {shortDuration(m.duration_seconds)}</p>
        {m.audio ? <Recording key={m.id} path={`${base}/${m.id}/audio`} /> : <p>This message has no audio.</p>}
        <VoicemailText transcript={m.transcript} />
        <div className="flex flex-wrap gap-3">
          <Button size="lg" disabled={!canCall || !m.caller_number} onClick={() => m.caller_number && call(m.caller_number, m.caller_name ?? undefined)}><Phone size={18} />Call back</Button>
          <Button size="lg" variant="outlineDanger" loading={remove.isPending}
            onClick={() => { if (window.confirm("Delete this message? This can't be undone.")) remove.mutate(m.id); }}><Trash2 size={18} />Delete</Button>
        </div>
      </section>
    );
  }
  return (
    <>
      <h2>Voicemail</h2>
      {q.isError ? <Button onClick={() => void q.refetch()}>Retry voicemail</Button>
        : !q.data?.items.length ? <p>{q.isLoading ? "Loading voicemail…" : "No messages."}</p>
        : q.data.items.map((v) => (
          <button key={v.id} type="button" className="zp-row w-full text-left" onClick={() => { setOpen(v.id); if (!v.read_at) read.mutate(v.id); }}>
            {v.read_at ? <MailOpen size={21} className="shrink-0 text-muted-fg" aria-label="Heard" /> : <Mail size={21} className="shrink-0 text-primary" aria-label="New" />}
            <span className="min-w-0 flex-1">
              <b dir="auto">{from(v)}</b>
              <VoicemailText transcript={v.transcript} short />
              <small>{at(v)} · {shortDuration(v.duration_seconds)}</small>
            </span>
          </button>
        ))}
    </>
  );
}
