import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bot, Plus, TriangleAlert } from "lucide-react";
import { fromServer } from "@/i18n";
import { api, ApiError, errorText } from "@/lib/api";
import { relative } from "@/lib/format";
import { ConfirmDelete } from "@/components/admin";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { CopyField, EmptyState, Skeleton } from "@/components/ui/misc";
import { AiToolSignIn } from "@/components/integrations/AiToolSignIn";
import { EXPIRY, PermissionChoice, startingChoice, type Permission } from "@/components/integrations/PermissionChoice";

/**
 * Outside AI tools (ADR 0174): an administrator approves an AI tool that speaks the open Model Context Protocol
 * and chooses what it may see and do. Each gets its own key, shown once (/tenants/:tid/ai-tools).
 */
interface Tool {
  id: string; name: string; key_hint: string | null; signs_in_from: string | null; allowed: string[]; expires_at: string | null; last_used_at: string | null; created_at: string;
  approved_by: string | null; status: "active" | "paused" | "ended" | "expired"; key?: string;
}
interface Answer { items: Tool[]; permissions: Permission[]; path: string; ai_off: boolean }

const STATUS: Record<Tool["status"], { label: string; dot: string }> = {
  active: { label: "Connected", dot: "bg-success" }, paused: { label: "Paused", dot: "bg-warning" }, ended: { label: "Ended", dot: "bg-danger" }, expired: { label: "Expired", dot: "bg-danger" },
};

export function AiToolsSection({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["ai-tools", tid], queryFn: () => api<Answer>(`/tenants/${tid}/ai-tools`) });
  const [editing, setEditing] = useState<{ tool?: Tool } | null>(null);
  const [shown, setShown] = useState<Tool | null>(null);
  const [ending, setEnding] = useState<Tool | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["ai-tools", tid] });
  const end = useMutation({
    mutationFn: (t: Tool) => api<Tool>(`/tenants/${tid}/ai-tools/${t.id}/revoke`, { method: "POST", body: {} }),
    onSuccess: (t) => { refresh(); setEnding(null); toast.success(`${t.name} can no longer connect`); },
    onError: (e) => toast.error(errorText(e)),
  });
  const title = (name: string) => fromServer(q.data?.permissions.find((p) => p.name === name)?.title ?? name);
  const address = `${window.location.origin}${q.data?.path ?? ""}`;
  const items = q.data?.items ?? [];
  return (
    <section aria-labelledby="ai-tools-h" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="ai-tools-h" className="text-[15px] font-semibold">Outside AI tools</h2>
          <p className="text-[13px] text-muted-fg">Let an AI assistant your company uses answer questions from ZenConnect, through the open MCP standard. It sees only what you approve, and each use is in the audit log.</p>
        </div>
        <Button onClick={() => setEditing({})} disabled={!q.data}><Plus className="h-4 w-4" />Approve an AI tool</Button>
      </div>
      {q.data?.ai_off && (
        <p className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-[13px]"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />AI is switched off for your company, so none of these tools can connect.</p>
      )}
      {q.isLoading ? <Skeleton className="h-24" /> : q.isError ? (
        <Card><EmptyState title="Outside AI tools are not available" description={errorText(q.error)} /></Card>
      ) : items.length === 0 ? (
        <Card><EmptyState icon={<Bot />} title="No AI tools approved" description="Nothing outside ZenConnect can use this until you approve it." /></Card>
      ) : (
        <ul className="space-y-3" aria-label="Outside AI tools">
          {items.map((t) => (
            <li key={t.id}>
              <Card className="flex flex-wrap items-start gap-3 p-4" data-testid={`ai-tool-${t.name}`} data-status={t.status}>
                <div className="min-w-0 flex-1 basis-60 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium">
                    <span className="break-words">{t.name}</span>
                    <Badge><span aria-hidden className={`h-1.5 w-1.5 rounded-full ${STATUS[t.status].dot}`} />{STATUS[t.status].label}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1">{t.allowed.map((n) => <Badge key={n}>{title(n)}</Badge>)}</div>
                  <p className="text-[12.5px] text-muted-fg">
                    {t.approved_by ? `Approved by ${t.approved_by} ${relative(t.created_at)}. ` : `Approved ${relative(t.created_at)}. `}
                    {t.last_used_at ? `Last used ${relative(t.last_used_at)}. ` : "Not used yet. "}
                    {t.status === "active" && t.expires_at ? `Ends ${relative(t.expires_at)}. ` : ""}
                    {t.signs_in_from ? `Signs in from ${t.signs_in_from}.` : ""}
                  </p>
                  {t.status === "paused" && <p className="text-[12.5px]">It cannot connect now: sign-in is switched off, its maker is not on your list, or the person who approved it is no longer an administrator.</p>}
                </div>
                {(t.status === "active" || t.status === "paused") && (
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setEditing({ tool: t })} aria-label={`Change what ${t.name} may do`}>Change</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEnding(t)} aria-label={`End ${t.name}`}>End</Button>
                  </div>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}
      <AiToolSignIn tid={tid} path={q.data?.path ?? ""} onSaved={refresh} />
      {editing && q.data && (
        <Approve tid={tid} tool={editing.tool} permissions={q.data.permissions} onClose={() => setEditing(null)}
          onSaved={(t) => { setEditing(null); refresh(); if (t.key) setShown(t); else toast.success(`${t.name} updated`); }} />
      )}
      <Dialog open={!!shown} onOpenChange={(v) => !v && setShown(null)} title={`Connect ${shown?.name ?? ""}`} description="Enter these two in the AI tool's MCP settings. The key is shown only now."
        footer={<Button onClick={() => setShown(null)}>I stored it</Button>}>
        <div className="space-y-3">
          <CopyField label="Address" value={address} />
          {shown?.key && <CopyField label="Key" value={shown.key} />}
          <p className="text-[12.5px] text-muted-fg">
            The tool must send the key in the header <code className="font-mono">Authorization: Bearer &lt;key&gt;</code>. A tool that signs in by itself, like ChatGPT, needs no key: use "Sign-in for AI tools" instead. An AI tool on the internet must be able to reach this address.
          </p>
        </div>
      </Dialog>
      <ConfirmDelete open={!!ending} title={`End ${ending?.name ?? ""}?`} action="End connection"
        description="The AI tool is refused within a minute. To use it again, approve it again."
        busy={end.isPending} onCancel={() => setEnding(null)} onConfirm={() => ending && end.mutate(ending)} />
    </section>
  );
}

function Approve({ tid, tool, permissions, onClose, onSaved }: { tid: string; tool?: Tool; permissions: Permission[]; onClose: () => void; onSaved: (t: Tool) => void }) {
  const [name, setName] = useState(tool?.name ?? "");
  const [picked, setPicked] = useState<string[]>(tool?.allowed ?? startingChoice(permissions));
  const [expiry, setExpiry] = useState("90");
  const [err, setErr] = useState<ApiError | null>(null);
  const save = useMutation({
    mutationFn: () => tool
      ? api<Tool>(`/tenants/${tid}/ai-tools/${tool.id}`, { method: "PATCH", body: { allowed: picked } })
      : api<Tool>(`/tenants/${tid}/ai-tools`, { method: "POST", body: { name: name.trim(), allowed: picked, ...(expiry !== "never" ? { expires_in_days: Number(expiry) } : {}) } }),
    onSuccess: onSaved,
    onError: (e) => { if (e instanceof ApiError) setErr(e); toast.error(errorText(e)); },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={tool ? `What ${tool.name} may do` : "Approve an AI tool"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={(!tool && !name.trim()) || picked.length === 0} onClick={() => save.mutate()}>{tool ? "Save" : "Approve"}</Button></>}>
      <div className="space-y-4">
        {!tool && (
          <Field label="Name" htmlFor="ai-tool-name" hint="The AI tool and who uses it, like Sales team assistant" error={err?.fieldError("name")}>
            <Input id="ai-tool-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        )}
        <PermissionChoice permissions={permissions} picked={picked} onChange={setPicked} />
        {!tool && (
          <Field label="Ends" htmlFor="ai-tool-expiry">
            <Select id="ai-tool-expiry" value={expiry} onValueChange={setExpiry}
              options={EXPIRY} />
          </Field>
        )}
      </div>
    </Dialog>
  );
}
