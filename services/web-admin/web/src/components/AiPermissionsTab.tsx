import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState, Skeleton } from "@/components/ui/misc";

/**
 * Company AI action permissions (build plan P3-03, ADR 0023 section 8): for each action an AI agent or the
 * copilot can take, who may use it and what it needs. Company rules only make the shipped policy stricter;
 * once an action has rules, anyone not listed is refused. Supervisors see the rules read-only.
 */

type Effect = "allow" | "confirm" | "approve" | "deny";
interface RuleSummary { name: string; effect: Effect; approver_roles?: string[]; reason?: string }
interface Tool { name: string; effect: Effect; rules: RuleSummary[] }
interface Row { tool: string; actor: string; effect: Effect; max_amount: number | null; approver_roles: string[]; note: string; updated_at?: string }
interface Perms { tools: Tool[]; items: Row[]; actors: Array<{ id: string; label: string }>; can_edit: boolean; applies_within_seconds: number }

const EFFECT_LABEL: Record<Effect, string> = {
  allow: "Allowed",
  confirm: "Customer confirms",
  approve: "Needs approval",
  deny: "Not allowed",
};
const EFFECT_TONE: Record<Effect, "neutral" | "warning" | "danger"> = { allow: "neutral", confirm: "neutral", approve: "warning", deny: "danger" };
const label = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

interface Draft { actor: string; effect: Effect; max_amount: string; approver_roles: string; note: string }
const toDraft = (r: Row): Draft => ({ actor: r.actor, effect: r.effect, max_amount: r.max_amount == null ? "" : String(r.max_amount), approver_roles: r.approver_roles.join(", "), note: r.note ?? "" });

export function AiPermissionsTab({ tid }: { tid: string }) {
  const q = useQuery({ queryKey: ["ai-permissions", tid], queryFn: () => svc<Perms>("ai-gateway", `tenants/${tid}/ai/permissions`), retry: false });
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.isError || !q.data) {
    return <Card><EmptyState icon={<ShieldCheck />} title="AI permissions are not available" description="The AI gateway could not be reached. Actions follow the shipped policy." /></Card>;
  }
  const p = q.data;
  return (
    <div className="space-y-4" data-testid="ai-permissions">
      <div className="flex flex-wrap items-start gap-3">
        <p className="max-w-3xl flex-1 text-[13px] text-muted-fg">
          Decide who may use each action an AI agent or the copilot can take in your systems, and what it needs first. Your rules can only make the
          shipped policy stricter. Once an action has rules, anyone you have not listed is refused. Changes apply within {Math.round(p.applies_within_seconds / 60)} minute.
        </p>
        <a href={`/api/v1/svc/ai-gateway/tenants/${tid}/ai/permissions/report.csv`} download
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted">
          <Download className="h-3.5 w-3.5" />Export report
        </a>
      </div>
      {p.tools.length === 0 && <Card><EmptyState icon={<ShieldCheck />} title="No AI actions in this company's policy" /></Card>}
      {p.tools.map((t) => <ToolCard key={t.name} tid={tid} tool={t} rows={p.items.filter((r) => r.tool === t.name)} actors={p.actors} canEdit={p.can_edit} />)}
    </div>
  );
}

function ToolCard({ tid, tool, rows, actors, canEdit }: { tid: string; tool: Tool; rows: Row[]; actors: Perms["actors"]; canEdit: boolean }) {
  const qc = useQueryClient();
  const [drafts, setDrafts] = useState<Draft[]>(rows.map(toDraft));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const key = JSON.stringify(rows.map(toDraft));
  useEffect(() => { setDrafts(JSON.parse(key) as Draft[]); setErrors({}); }, [key]);
  const dirty = JSON.stringify(drafts) !== key;
  const save = useMutation({
    mutationFn: (d: Draft[]) => svc<Perms>("ai-gateway", `tenants/${tid}/ai/permissions/${tool.name}`, {
      method: "PUT",
      body: { rules: d.map((x) => ({ actor: x.actor, effect: x.effect, max_amount: x.max_amount.trim() ? Number(x.max_amount) : null,
        approver_roles: x.effect === "approve" ? x.approver_roles.split(",").map((s) => s.trim()).filter(Boolean) : [], note: x.note.trim() })) },
    }),
    onSuccess: (p) => { qc.setQueryData(["ai-permissions", tid], p); toast.success(`Saved: ${label(tool.name)}`); },
    onError: (e) => {
      if (e instanceof ApiError && e.errors.length > 0) {
        const m: Record<string, string> = {};
        for (const x of e.errors) m[x.field] = x.message;
        setErrors(m);
      }
      toast.error(errorText(e));
    },
  });
  const set = (i: number, patch: Partial<Draft>) => setDrafts((d) => d.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const free = actors.filter((a) => !drafts.some((d) => d.actor === a.id));
  const actorLabel = (id: string) => cap(actors.find((a) => a.id === id)?.label ?? id.replace(/^agent:/, "AI agent "));
  const id = (i: number, f: string) => `perm-${tool.name}-${i}-${f}`;
  const base = `${label(tool.name)}`;

  return (
    <Card className="p-4" aria-labelledby={`perm-${tool.name}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`perm-${tool.name}`} className="font-mono text-[14px] font-semibold">{tool.name}</h3>
        <Badge tone={EFFECT_TONE[tool.effect] ?? "neutral"}>Policy: {EFFECT_LABEL[tool.effect] ?? tool.effect}</Badge>
        {rows.length > 0 ? <Badge tone="warning">Company rules: anyone not listed is refused</Badge> : <Badge>Policy only</Badge>}
      </div>
      {tool.rules.some((r) => r.reason) && (
        <ul className="mt-1.5 list-disc pl-5 text-[12.5px] text-muted-fg">
          {tool.rules.filter((r) => r.reason).map((r) => <li key={r.name}>{r.reason}{r.effect === "approve" && r.approver_roles?.length ? ` (approved by ${r.approver_roles.join(", ")})` : ""}</li>)}
        </ul>
      )}
      {drafts.length > 0 && (
        <div className="mt-3 space-y-2">
          {drafts.map((d, i) => (
            <div key={i} className="grid gap-2 rounded-lg border border-border p-2.5 sm:grid-cols-[minmax(9rem,1fr)_minmax(9rem,1fr)_7rem_minmax(8rem,1fr)_auto]">
              <div>
                <label htmlFor={id(i, "actor")} className="text-[11.5px] font-medium text-muted-fg">Who</label>
                {d.actor.startsWith("agent:") || !canEdit ? (
                  <Input id={id(i, "actor")} value={actorLabel(d.actor)} readOnly disabled={!canEdit} className="h-8 text-[13px]" />
                ) : (
                  <Select id={id(i, "actor")} value={d.actor} onValueChange={(v) => set(i, { actor: v })} className="h-8 text-[13px]"
                    options={[...actors.filter((a) => a.id === d.actor || !drafts.some((x) => x.actor === a.id)).map((a) => ({ value: a.id, label: cap(a.label) }))]} />
                )}
                {errors[`rules[${i}].actor`] && <p className="text-[11.5px] text-danger">{errors[`rules[${i}].actor`]}</p>}
              </div>
              <div>
                <label htmlFor={id(i, "effect")} className="text-[11.5px] font-medium text-muted-fg">Needs</label>
                <Select id={id(i, "effect")} value={d.effect} onValueChange={(v) => set(i, { effect: v as Effect })} disabled={!canEdit} className="h-8 text-[13px]"
                  options={(Object.keys(EFFECT_LABEL) as Effect[]).map((e) => ({ value: e, label: EFFECT_LABEL[e] }))} />
              </div>
              <div>
                <label htmlFor={id(i, "amount")} className="text-[11.5px] font-medium text-muted-fg">Amount limit</label>
                <Input id={id(i, "amount")} value={d.max_amount} onChange={(e) => set(i, { max_amount: e.target.value.replace(/[^\d.]/g, "") })} disabled={!canEdit}
                  inputMode="decimal" placeholder="None" className="h-8 text-[13px]" />
                {errors[`rules[${i}].max_amount`] && <p className="text-[11.5px] text-danger">{errors[`rules[${i}].max_amount`]}</p>}
              </div>
              <div>
                <label htmlFor={id(i, "roles")} className="text-[11.5px] font-medium text-muted-fg">Approved by</label>
                <Input id={id(i, "roles")} value={d.approver_roles} onChange={(e) => set(i, { approver_roles: e.target.value })} disabled={!canEdit || d.effect !== "approve"}
                  placeholder={d.effect === "approve" ? "supervisor" : "Only for approval"} className="h-8 text-[13px]" />
              </div>
              {canEdit && (
                <div className="flex items-end">
                  <Button variant="ghost" size="sm" onClick={() => setDrafts((x) => x.filter((_, j) => j !== i))} aria-label={`Remove the rule for ${actorLabel(d.actor)} on ${base}`}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {canEdit && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" disabled={free.length === 0}
            onClick={() => setDrafts((d) => [...d, { actor: free[0]!.id, effect: tool.effect === "deny" ? "deny" : "approve", max_amount: "", approver_roles: "supervisor", note: "" }])}>
            <Plus className="h-3.5 w-3.5" />Add rule
          </Button>
          {dirty && <Button size="sm" loading={save.isPending} onClick={() => save.mutate(drafts)}>Save {base}</Button>}
          {dirty && <Button variant="ghost" size="sm" onClick={() => { setDrafts(JSON.parse(key) as Draft[]); setErrors({}); }}>Discard</Button>}
          {drafts.length === 0 && rows.length > 0 && !dirty && null}
          {dirty && drafts.length === 0 && <span className="text-[12.5px] text-muted-fg">Saving with no rules hands this action back to the shipped policy.</span>}
        </div>
      )}
    </Card>
  );
}
