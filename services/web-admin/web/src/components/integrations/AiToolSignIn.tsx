import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, ApiError, errorText } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/input";
import { CopyField } from "@/components/ui/misc";
import { Switch } from "@/components/ui/switch";

/** The company's switch for AI tools that send administrators here to sign in instead of taking a key (ADR 0175). */
interface Settings { enabled: boolean; client_hosts: string[]; address: string | null }

export function AiToolSignIn({ tid, path, onSaved }: { tid: string; path: string; onSaved: () => void }) {
  const q = useQuery({ queryKey: ["ai-tool-sign-in", tid], queryFn: () => api<Settings>(`/tenants/${tid}/ai-tool-sign-in`), retry: false });
  const [open, setOpen] = useState(false);
  if (!q.data) return null;
  const s = q.data;
  return (
    <Card className="flex flex-wrap items-start gap-3 p-4" data-testid="ai-tool-sign-in" data-enabled={s.enabled}>
      <div className="min-w-0 flex-1 basis-60 space-y-1">
        <h3 className="flex flex-wrap items-center gap-2 text-[14px] font-medium">Sign-in for AI tools<Badge>{s.enabled ? "On" : "Off"}</Badge></h3>
        <p className="text-[13px] text-muted-fg">Some AI tools, such as ChatGPT, take no key. They send you here to sign in and approve them.</p>
        {s.enabled && <p className="break-words text-[13px]">{`Allowed to ask: ${s.client_hosts.join(", ")}`}</p>}
      </div>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)} aria-label="Set up sign-in for AI tools">Set up</Button>
      {open && <SetUp tid={tid} path={path} settings={s} onClose={() => setOpen(false)} onSaved={onSaved} />}
    </Card>
  );
}

function SetUp({ tid, path, settings, onClose, onSaved }: { tid: string; path: string; settings: Settings; onClose: () => void; onSaved: () => void }) {
  const qc = useQueryClient();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [hosts, setHosts] = useState((settings.client_hosts.length ? settings.client_hosts : ["chatgpt.com"]).join("\n"));
  const [err, setErr] = useState<string>();
  const save = useMutation({
    mutationFn: () => api<Settings>(`/tenants/${tid}/ai-tool-sign-in`, { method: "PUT", body: { enabled, client_hosts: hosts.split(/[\s,]+/).filter(Boolean) } }),
    onSuccess: (s) => { qc.setQueryData(["ai-tool-sign-in", tid], s); onSaved(); toast.success(s.enabled ? "The listed AI tools can now ask to connect" : "AI tools can no longer sign in"); onClose(); },
    onError: (e) => { setErr(e instanceof ApiError ? e.errors.find((x) => x.field.startsWith("client_hosts"))?.message : undefined); toast.error(errorText(e)); },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Sign-in for AI tools" description="An administrator still approves each AI tool and chooses what it may see and do."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-4">
        {settings.address ? null : <p className="rounded-lg bg-warning/10 px-3 py-2 text-[13px]">This server has no public https address yet, so AI tools cannot send people here. Ask whoever installed ZenConnect to set it.</p>}
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="ai-sign-in-on" className="text-[13px] font-medium">Let these AI tools ask to connect</label>
          <Switch id="ai-sign-in-on" checked={enabled} onCheckedChange={setEnabled} disabled={!settings.address && !enabled} />
        </div>
        <Field label="AI tools" htmlFor="ai-sign-in-hosts" error={err && `Check the list: ${err}`} hint="One web address on each line, without https://. List only makers your company trusts. Taking one off the list stops its AI tools at once.">
          <Textarea id="ai-sign-in-hosts" value={hosts} onChange={(e) => { setHosts(e.target.value); setErr(undefined); }} spellCheck={false} />
        </Field>
        {settings.address && <CopyField label="Address to enter in the AI tool" value={`${settings.address}${path}`} />}
        <p className="text-[12.5px] text-muted-fg">An AI tool on the internet must be able to reach this address, with a certificate it trusts.</p>
      </div>
    </Dialog>
  );
}
