import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Megaphone, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { dateTime } from "@/lib/format";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";
import type { StatusNotice } from "@/pages/StatusPage";

/** System > Status page: turns the public page at /status on and writes notices on it (ADR 0170). */

interface View { settings: { enabled: boolean; name_en: string; name_ar: string }; notices: StatusNotice[] }
const KINDS = [
  { value: "incident", label: "Incident" }, { value: "maintenance", label: "Planned work" }, { value: "info", label: "Information" },
];

/** A date for <input type="datetime-local">, in the viewer's own time. */
const local = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

function NoticeDialog({ tid, notice, onClose }: { tid: string; notice: Partial<StatusNotice> | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [v, setV] = useState({ kind: "incident", title_en: "", title_ar: "", body_en: "", body_ar: "", starts: "", ends: "" });
  const save = useMutation({
    mutationFn: () => svc("ops", `tenants/${tid}/system/status-page/notices${notice?.id ? `/${notice.id}` : ""}`, {
      method: notice?.id ? "PUT" : "POST",
      body: { kind: v.kind, title_en: v.title_en, title_ar: v.title_ar, body_en: v.body_en, body_ar: v.body_ar,
        ...(v.starts ? { starts_at: new Date(v.starts).toISOString() } : {}), ends_at: v.ends ? new Date(v.ends).toISOString() : null },
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid, "status-page"] }); toast.success("Notice saved"); onClose(); },
  });
  const reset = save.reset;
  useEffect(() => {
    if (!notice) return;
    reset();
    setV({ kind: notice.kind ?? "incident", title_en: notice.title_en ?? "", title_ar: notice.title_ar ?? "", body_en: notice.body_en ?? "", body_ar: notice.body_ar ?? "", starts: local(notice.starts_at ?? null), ends: local(notice.ends_at ?? null) });
  }, [notice, reset]);
  const err = (f: string) => (save.error instanceof ApiError ? save.error.fieldError(f) : undefined);
  const known = ["title_en", "title_ar", "body_en", "body_ar", "ends_at"].some(err);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((o) => ({ ...o, [k]: e.target.value }));
  return (
    <Dialog open={!!notice} onOpenChange={(o) => !o && onClose()} title={notice?.id ? "Change the notice" : "Write a notice"}
      description="Everybody can read it on the status page. Do not name customers or people."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Publish</Button></>}>
      <div className="space-y-3">
        <Field label="Kind" htmlFor="sn-kind"><Select id="sn-kind" value={v.kind} onValueChange={(k) => setV((o) => ({ ...o, kind: k }))} options={KINDS} /></Field>
        <Field label="Title in English" htmlFor="sn-ten" error={err("title_en")}><Input id="sn-ten" value={v.title_en} onChange={set("title_en")} aria-invalid={!!err("title_en")} /></Field>
        <Field label="Title in Arabic (optional)" htmlFor="sn-tar" error={err("title_ar")}><Input id="sn-tar" dir="rtl" lang="ar" value={v.title_ar} onChange={set("title_ar")} aria-invalid={!!err("title_ar")} /></Field>
        <Field label="Text in English (optional)" htmlFor="sn-ben" error={err("body_en")}><Textarea id="sn-ben" value={v.body_en} onChange={set("body_en")} /></Field>
        <Field label="Text in Arabic (optional)" htmlFor="sn-bar" error={err("body_ar")}><Textarea id="sn-bar" dir="rtl" lang="ar" value={v.body_ar} onChange={set("body_ar")} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="From" htmlFor="sn-from" hint="Empty: now. Your own time."><Input id="sn-from" type="datetime-local" value={v.starts} onChange={set("starts")} /></Field>
          <Field label="Until" htmlFor="sn-to" hint="Empty: until you end it." error={err("ends_at")}><Input id="sn-to" type="datetime-local" value={v.ends} onChange={set("ends")} aria-invalid={!!err("ends_at")} /></Field>
        </div>
        {save.error && !known && <p className="text-[13px] text-danger" role="alert">{errorText(save.error)}</p>}
      </div>
    </Dialog>
  );
}

export function StatusPageTab({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const key = ["ops", tid, "status-page"];
  const res = useQuery({ queryKey: key, queryFn: () => svc<View>("ops", `tenants/${tid}/system/status-page`) });
  const [form, setForm] = useState<View["settings"] | null>(null);
  const [editing, setEditing] = useState<Partial<StatusNotice> | null>(null);
  const [removing, setRemoving] = useState<StatusNotice | null>(null);
  const save = useMutation({
    mutationFn: (s: View["settings"]) => svc("ops", `tenants/${tid}/system/status-page`, { method: "PUT", body: { enabled: s.enabled, name_en: s.name_en, name_ar: s.name_ar } }),
    onSuccess: (_r, s) => { setForm(null); void qc.invalidateQueries({ queryKey: key }); toast.success(s.enabled ? "The status page is on" : "The status page is off"); },
  });
  const end = useMutation({
    mutationFn: (n: StatusNotice) => svc("ops", `tenants/${tid}/system/status-page/notices/${n.id}`, { method: "PUT", body: { kind: n.kind, title_en: n.title_en, title_ar: n.title_ar, body_en: n.body_en, body_ar: n.body_ar, starts_at: n.starts_at, ends_at: new Date().toISOString() } }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: key }); toast.success("Notice ended"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => svc("ops", `tenants/${tid}/system/status-page/notices/${id}`, { method: "DELETE" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: key }); setRemoving(null); toast.success("Notice removed"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (res.isLoading) return <Skeleton className="h-64" />;
  if (!res.data) return <Card><EmptyState icon={<Megaphone />} title="The settings are not available" description={errorText(res.error)} /></Card>;
  const s = form ?? res.data.settings;
  const err = (f: string) => (save.error instanceof ApiError ? save.error.fieldError(f) : undefined);
  const now = Date.now();
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Public status page" description="Shows anybody, without signing in, whether calls, queues, the console and the other parts work, and how they did in the last 90 days. It never shows numbers of calls, names, versions or addresses."
          action={res.data.settings.enabled ? <a className="inline-flex items-center gap-1 text-[13px] font-medium text-primary" href="/status" target="_blank" rel="noreferrer">Open<ExternalLink className="h-3.5 w-3.5" aria-hidden /></a> : undefined} />
        <div className="space-y-3 px-5 pb-5">
          <div className="flex items-center gap-2">
            <Switch id="sp-on" checked={s.enabled} onCheckedChange={(v) => setForm({ ...s, enabled: v })} />
            <label htmlFor="sp-on" className="text-[13px]">Everybody who can reach this server can open {window.location.origin}/status</label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name in English" htmlFor="sp-en" error={err("name_en")}><Input id="sp-en" value={s.name_en} onChange={(e) => setForm({ ...s, name_en: e.target.value })} aria-invalid={!!err("name_en")} /></Field>
            <Field label="Name in Arabic (optional)" htmlFor="sp-ar" error={err("name_ar")}><Input id="sp-ar" dir="rtl" lang="ar" value={s.name_ar} onChange={(e) => setForm({ ...s, name_ar: e.target.value })} aria-invalid={!!err("name_ar")} /></Field>
          </div>
          {save.error && !err("name_en") && !err("name_ar") && <p className="text-[13px] text-danger" role="alert">{errorText(save.error)}</p>}
          <Button disabled={!form} loading={save.isPending} onClick={() => save.mutate(s)}>Save</Button>
          <p className="text-[12px] text-muted-fg">The page is on this server, so it is gone when the server is off, unless a standby server takes over. For a warning from outside, let a monitoring service open its address.</p>
        </div>
      </Card>
      <Card>
        <CardHeader title="Notices" description="Incidents in your own words and planned work. They stay on the page for 14 days after they end." action={<Button size="sm" onClick={() => setEditing({})}>Write a notice</Button>} />
        {res.data.notices.length === 0 ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No notices.</p> : (
          <ul className="divide-y divide-border border-t border-border" aria-label="Notices">
            {res.data.notices.map((n) => {
              const over = !!n.ends_at && Date.parse(n.ends_at) <= now;
              return (
                <li key={n.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-[13px]">
                  <Badge tone={over ? "neutral" : n.kind === "incident" ? "danger" : "info"} className={over || n.kind !== "incident" ? undefined : "dark:text-red-300"}>{over ? "ended" : KINDS.find((k) => k.value === n.kind)?.label}</Badge>
                  <span className="min-w-[12rem] flex-1"><span className="font-medium">{n.title_en}</span>
                    <span className="block text-[12px] text-muted-fg">{dateTime(n.starts_at)}{n.ends_at ? ` to ${dateTime(n.ends_at)}` : ", open"}{n.title_ar ? "" : " · no Arabic text"}</span></span>
                  {!over && Date.parse(n.starts_at) <= now && <Button size="sm" variant="secondary" loading={end.isPending && end.variables?.id === n.id} onClick={() => end.mutate(n)}>End now</Button>}
                  <Button size="iconSm" variant="ghost" aria-label={`Change ${n.title_en}`} onClick={() => setEditing(n)}><Pencil className="h-4 w-4" /></Button>
                  <Button size="iconSm" variant="ghost" aria-label={`Remove ${n.title_en}`} onClick={() => setRemoving(n)}><Trash2 className="h-4 w-4" /></Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <NoticeDialog tid={tid} notice={editing} onClose={() => setEditing(null)} />
      <ConfirmDelete open={!!removing} title="Remove this notice?" description="It disappears from the status page. To close an incident, end it instead: people can then still read what happened." busy={remove.isPending}
        onCancel={() => setRemoving(null)} onConfirm={() => removing && remove.mutate(removing.id)} action="Remove" />
    </div>
  );
}
