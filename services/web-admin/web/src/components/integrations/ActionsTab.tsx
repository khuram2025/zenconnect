import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Clock, FlaskConical, MoreHorizontal, Network, Pencil, Plus, RotateCw, Trash2, Wand2, X } from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { relative } from "@/lib/format";
import { ConfirmDelete } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, PasswordInput, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";


/** Status pill. Success and danger use a coloured dot on a neutral pill: the tinted badges miss 4.5:1 in dark mode at this size. */
function Pill({ tone, children }: { tone: "success" | "danger" | "neutral" | "warning" | "info" | "primary"; children: ReactNode }) {
  if (tone !== "success" && tone !== "danger") return <Badge tone={tone}>{children}</Badge>;
  return <Badge><span aria-hidden className={tone === "success" ? "h-1.5 w-1.5 rounded-full bg-success" : "h-1.5 w-1.5 rounded-full bg-danger"} />{children}</Badge>;
}

/**
 * Actions tab of Integrations (build plan P3-10, P3-14; services/integrations/openapi.yaml):
 *   - custom actions: no-code REST calls an administrator builds from a template, tests and switches on,
 *     which AI agents then call as custom_action_read / custom_action_write;
 *   - allowed internal addresses: the only private addresses those calls (and webhooks) may reach;
 *   - changes waiting for a system that was down (the write queue), with retry and give up.
 * Supervisors see only the waiting changes, read-only.
 */

type FieldType = "string" | "integer" | "number" | "boolean" | "enum" | "phone" | "date";
interface InputField { name: string; label?: string; type: FieldType; required?: boolean; description?: string; enum?: string[]; pattern?: string; max_length?: number; min?: number; max?: number }
interface OutputField { name: string; path: string; label?: string }
interface Definition {
  name: string; label: string; description: string; kind: "read" | "write"; risk?: string; method: string; url: string;
  query?: Record<string, string> | null; headers?: Record<string, string> | null; body?: unknown; auth: { type: string; name?: string };
  input_fields: InputField[] | null; output_fields: OutputField[] | null; not_found_status?: number[] | null; timeout_ms?: number;
  queue_when_down?: boolean; unavailable_message?: string; enabled?: boolean;
}
export interface CustomAction extends Definition {
  id: string; version: number; enabled: boolean; secrets_set: string[] | null; secrets_needed: string[]; secrets_missing: string[];
  tool: string; breaker: { state: "closed" | "open"; failures_in_a_row: number; open_until?: string };
  last_test_at: string | null; last_test_status?: string; last_test_detail?: string;
}
interface Template { id: string; title: string; description: string; action: Definition }
interface AllowEntry { id: string; cidr: string; note?: string; created_at: string }
export interface QueuedWrite {
  id: string; run_id: string; tool: string; target: string; target_label: string; status: "queued" | "sending" | "done" | "failed" | "expired";
  attempts: number; next_attempt_at: string; expires_at: string; last_error?: string; conversation_id?: string; created_at: string; done_at?: string;
}
interface TestResult {
  ok: boolean; sent: boolean; request?: { method: string; url: string; headers?: Record<string, string>; body?: string };
  status?: number; latency_ms?: number; found?: boolean; fields?: Record<string, unknown>; answer_excerpt?: string; error?: string; error_kind?: string;
}

const base = (tid: string) => `tenants/${tid}/integrations`;
const TYPE_LABEL: Record<FieldType, string> = { string: "Text", integer: "Whole number", number: "Number", boolean: "Yes or no", enum: "One of a list", phone: "Phone number", date: "Date" };
const WRITE_STATUS: Record<QueuedWrite["status"], { label: string; tone: "neutral" | "info" | "success" | "danger" | "warning" }> = {
  queued: { label: "Waiting", tone: "warning" },
  sending: { label: "Sending", tone: "info" },
  done: { label: "Sent", tone: "success" },
  failed: { label: "Needs a person", tone: "danger" },
  expired: { label: "Gave up", tone: "danger" },
};
const TOOL_LABEL: Record<string, string> = { create_booking: "Booking", update_case: "Case update", custom_action_write: "Custom action" };

const lines = (m: Record<string, string> | null | undefined, sep: string) => Object.entries(m ?? {}).map(([k, v]) => `${k}${sep}${v}`).join("\n");
function parseLines(s: string, sep: RegExp): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of s.split("\n")) {
    const t = l.trim();
    if (!t) continue;
    const m = sep.exec(t);
    if (m) out[t.slice(0, m.index).trim()] = t.slice(m.index + m[0].length).trim();
    else out[t] = "";
  }
  return out;
}

export function ActionsTab({ tid, isAdmin }: { tid: string; isAdmin: boolean }) {
  return (
    <div className="space-y-6" data-testid="integrations-actions">
      {isAdmin && <CustomActions tid={tid} />}
      <WriteQueue tid={tid} canAct={isAdmin} />
      {isAdmin && <AllowedAddresses tid={tid} />}
    </div>
  );
}

// ---- custom actions -------------------------------------------------------------------------------

function CustomActions({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["custom-actions", tid], queryFn: () => svc<{ items: CustomAction[] }>("integrations", `${base(tid)}/custom_actions`) });
  const [editing, setEditing] = useState<{ action?: CustomAction } | null>(null);
  const [testing, setTesting] = useState<CustomAction | null>(null);
  const [deleting, setDeleting] = useState<CustomAction | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["custom-actions", tid] });
  const toggle = useMutation({
    mutationFn: (a: CustomAction) => svc<CustomAction>("integrations", `${base(tid)}/custom_actions/${a.id}`, { method: "PATCH", body: { enabled: !a.enabled, if_version: a.version } }),
    onSuccess: (a) => { refresh(); toast.success(a.enabled ? `${a.label} is on` : `${a.label} is paused`); },
    onError: (e) => toast.error(errorText(e)),
  });
  const del = useMutation({
    mutationFn: (a: CustomAction) => svc("integrations", `${base(tid)}/custom_actions/${a.id}`, { method: "DELETE" }),
    onSuccess: () => { refresh(); setDeleting(null); toast.success("Action deleted"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = list.data?.items ?? [];

  return (
    <section aria-labelledby="custom-actions-h" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="custom-actions-h" className="text-[15px] font-semibold">Custom actions</h2>
          <p className="text-[13px] text-muted-fg">
            Let AI agents look things up or make changes in any system with a web API, without code. Start from a template, try it, then switch it on.
            Credentials are stored encrypted, and calls to internal addresses only go to the ones you allow below.
          </p>
        </div>
        <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />New action</Button>
      </div>
      {list.isLoading ? <Skeleton className="h-32" /> : list.isError ? (
        <Card><EmptyState title="Custom actions are not available" description={errorText(list.error)} /></Card>
      ) : items.length === 0 ? (
        <Card><EmptyState icon={<Wand2 />} title="No custom actions yet" description="Start with the courier status template: it takes a few minutes." action={<Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />New action</Button>} /></Card>
      ) : (
        <ul className="grid min-w-0 gap-3 lg:grid-cols-2" aria-label="Custom actions">
          {items.map((a) => (
            <li key={a.id} className="min-w-0">
              <Card className="h-full p-4" data-testid={`action-${a.name}`}>
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[14px] font-semibold">{a.label || a.name}</h3>
                    <p className="font-mono text-[12px] text-muted-fg">{a.name}</p>
                  </div>
                  <Menu>
                    <MenuTrigger asChild>
                      <Button variant="ghost" size="iconSm" aria-label={`More for ${a.label || a.name}`}><MoreHorizontal className="h-4 w-4" /></Button>
                    </MenuTrigger>
                    <MenuContent>
                      <MenuItem icon={<Pencil />} onSelect={() => setEditing({ action: a })}>Edit</MenuItem>
                      <MenuItem onSelect={() => toggle.mutate(a)}>{a.enabled ? "Pause" : "Switch on"}</MenuItem>
                      <MenuSeparator />
                      <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(a)}>Delete</MenuItem>
                    </MenuContent>
                  </Menu>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Pill tone={a.kind === "write" ? "primary" : "neutral"}>{a.kind === "write" ? "Makes a change" : "Looks up"}</Pill>
                  {a.enabled ? <Pill tone="success">On</Pill> : <Badge>Paused</Badge>}
                  {a.kind === "write" && a.queue_when_down && <Badge tone="info">Waits if the system is down</Badge>}
                  {a.secrets_missing.length > 0 && <Badge tone="warning">Needs {a.secrets_missing.join(", ")}</Badge>}
                  {a.breaker.state === "open" && <Pill tone="danger">Resting after {a.breaker.failures_in_a_row} failures</Pill>}
                </div>
                <p className="mt-2 text-[13px] text-muted-fg">{a.description}</p>
                <p className="mt-2 truncate font-mono text-[12px]" title={`${a.method} ${a.url}`}><span className="font-semibold">{a.method}</span> {a.url}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setTesting(a)}><FlaskConical className="h-3.5 w-3.5" />Test</Button>
                  <span className="text-[12px] text-muted-fg">
                    {a.last_test_at ? <>Last test {relative(a.last_test_at)}: {a.last_test_status === "ok" ? "worked" : "failed"}{a.last_test_detail ? ` (${a.last_test_detail})` : ""}</> : "Not tested yet"}
                  </span>
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {editing && <ActionEditor tid={tid} action={editing.action} onClose={() => setEditing(null)} onSaved={(a) => { refresh(); setEditing(null); setTesting(a); }} />}
      {testing && <ActionTester tid={tid} action={testing} onClose={() => { setTesting(null); refresh(); }} />}
      <ConfirmDelete open={!!deleting} title={`Delete ${deleting?.label ?? ""}?`} description="AI agents can no longer call it. Changes already waiting for it are still sent."
        busy={del.isPending} onCancel={() => setDeleting(null)} onConfirm={() => deleting && del.mutate(deleting)} />
    </section>
  );
}

interface Draft {
  name: string; label: string; description: string; kind: "read" | "write"; risk: string; method: string; url: string;
  query: string; headers: string; body: string; authType: string; authName: string;
  inputs: Array<{ name: string; label: string; type: FieldType; required: boolean; description: string; enum: string }>;
  outputs: OutputField[]; notFound: string; timeout: string; queue: boolean; unavailable: string; enabled: boolean;
  secrets: Record<string, string>;
}

function toDraft(d?: Definition): Draft {
  return {
    name: d?.name ?? "", label: d?.label ?? "", description: d?.description ?? "", kind: d?.kind ?? "read", risk: d?.risk || "low",
    method: d?.method ?? "GET", url: d?.url ?? "https://", query: lines(d?.query, "="), headers: lines(d?.headers, ": "),
    body: d?.body === undefined || d?.body === null ? "" : JSON.stringify(d.body, null, 2), authType: d?.auth?.type || "none", authName: d?.auth?.name ?? "",
    inputs: (d?.input_fields ?? []).map((f) => ({ name: f.name, label: f.label ?? "", type: f.type, required: !!f.required, description: f.description ?? "", enum: (f.enum ?? []).join(", ") })),
    outputs: (d?.output_fields ?? []).map((f) => ({ ...f })), notFound: (d?.not_found_status ?? [404]).join(", "), timeout: String(d?.timeout_ms || 5000),
    queue: !!d?.queue_when_down, unavailable: d?.unavailable_message ?? "", enabled: d?.enabled ?? true, secrets: {},
  };
}

/** Secrets the draft refers to, as the service computes them (auth type plus {{secret.x}} placeholders). */
function secretsNeeded(d: Draft): string[] {
  const s = new Set<string>();
  if (d.authType === "bearer") s.add("token");
  if (d.authType === "basic") { s.add("username"); s.add("password"); }
  if (d.authType === "header" || d.authType === "query") s.add("api_key");
  for (const m of `${d.url}\n${d.query}\n${d.headers}`.matchAll(/\{\{\s*secret\.([a-z][a-z0-9_]*)\s*\}\}/g)) s.add(m[1]!);
  return [...s].sort();
}

function ActionEditor({ tid, action, onClose, onSaved }: { tid: string; action?: CustomAction; onClose: () => void; onSaved: (a: CustomAction) => void }) {
  const templates = useQuery({ queryKey: ["custom-action-templates", tid], queryFn: () => svc<{ items: Template[] }>("integrations", `${base(tid)}/custom_actions/templates`), enabled: !action, staleTime: 5 * 60_000 });
  const [picked, setPicked] = useState(!!action);
  const [d, setD] = useState<Draft>(() => toDraft(action));
  const [err, setErr] = useState<ApiError | null>(null);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const needed = secretsNeeded(d);
  const fieldErr = (f: string) => err?.errors.find((e) => e.field === f || e.field.startsWith(`${f}[`) || e.field.startsWith(`${f}.`))?.message;
  const save = useMutation({
    mutationFn: () => {
      let body: unknown = undefined;
      if (d.body.trim()) {
        try { body = JSON.parse(d.body); } catch { throw new ApiError(422, "validation_failed", "Body is not JSON", "The body must be JSON", [{ field: "body", message: "not valid JSON" }]); }
      }
      const secrets: Record<string, string | null> = {};
      for (const k of needed) if (d.secrets[k]?.trim()) secrets[k] = d.secrets[k]!.trim();
      const payload = {
        name: d.name.trim(), label: d.label.trim(), description: d.description.trim(), kind: d.kind, risk: d.kind === "write" ? d.risk : "low",
        method: d.method, url: d.url.trim(), query: parseLines(d.query, /=/), headers: parseLines(d.headers, /:/),
        ...(body !== undefined ? { body } : {}), auth: { type: d.authType, ...(d.authType === "header" || d.authType === "query" ? { name: d.authName.trim() } : {}) },
        input_fields: d.inputs.map((f) => ({ name: f.name.trim(), label: f.label.trim() || undefined, type: f.type, required: f.required, description: f.description.trim() || undefined,
          ...(f.type === "enum" ? { enum: f.enum.split(",").map((x) => x.trim()).filter(Boolean) } : {}) })),
        output_fields: d.outputs.filter((o) => o.name.trim() || o.path.trim()).map((o) => ({ name: o.name.trim(), path: o.path.trim(), ...(o.label ? { label: o.label } : {}) })),
        not_found_status: d.notFound.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0),
        timeout_ms: Number(d.timeout) || 5000, queue_when_down: d.kind === "write" && d.queue, unavailable_message: d.unavailable.trim(), enabled: d.enabled, secrets,
        ...(action ? { if_version: action.version } : {}),
      };
      return action
        ? svc<CustomAction>("integrations", `${base(tid)}/custom_actions/${action.id}`, { method: "PATCH", body: payload })
        : svc<CustomAction>("integrations", `${base(tid)}/custom_actions`, { method: "POST", body: payload });
    },
    onSuccess: (a) => { toast.success(`${a.label || a.name} saved`); onSaved(a); },
    onError: (e) => { if (e instanceof ApiError) setErr(e); toast.error(errorText(e)); },
  });
  const id = (f: string) => `ca-${f}`;

  if (!picked) {
    return (
      <Dialog open onOpenChange={(v) => !v && onClose()} title="New custom action" description="Pick a starting point. You can change everything on the next step." wide>
        {templates.isLoading ? <Skeleton className="h-40" /> : (
          <ul className="grid gap-2 sm:grid-cols-2" aria-label="Templates">
            {(templates.data?.items ?? []).map((t) => (
              <li key={t.id}>
                <button type="button" className="h-full w-full rounded-xl border border-border p-3 text-left transition-colors hover:bg-muted focus:outline-none focus-visible:ring-4 focus-visible:ring-primary/15"
                  onClick={() => { setD(toDraft(t.action)); setPicked(true); }}>
                  <span className="block text-[13.5px] font-semibold">{t.title}</span>
                  <span className="block text-[12.5px] text-muted-fg">{t.description}</span>
                </button>
              </li>
            ))}
            <li>
              <button type="button" className="h-full w-full rounded-xl border border-dashed border-border p-3 text-left transition-colors hover:bg-muted focus:outline-none focus-visible:ring-4 focus-visible:ring-primary/15"
                onClick={() => setPicked(true)}>
                <span className="block text-[13.5px] font-semibold">Start blank</span>
                <span className="block text-[12.5px] text-muted-fg">Any web API that answers in JSON.</span>
              </button>
            </li>
          </ul>
        )}
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={action ? `Edit ${action.label || action.name}` : "New custom action"} wide
      description="Use {{input.name}} for what the caller gives, and {{secret.name}} for credentials in query or headers."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => { setErr(null); save.mutate(); }}>Save</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name for the AI" htmlFor={id("name")} hint="Lower case, digits and _" error={fieldErr("name")}>
            <Input id={id("name")} value={d.name} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} disabled={!!action} className="font-mono" />
          </Field>
          <Field label="Label" htmlFor={id("label")} error={fieldErr("label")}>
            <Input id={id("label")} value={d.label} onChange={(e) => set({ label: e.target.value })} />
          </Field>
        </div>
        <Field label="What it does" htmlFor={id("desc")} hint="AI agents read this to decide when to use it." error={fieldErr("description")}>
          <Textarea id={id("desc")} value={d.description} onChange={(e) => set({ description: e.target.value })} className="min-h-[60px]" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Kind" htmlFor={id("kind")}>
            <Select id={id("kind")} value={d.kind} onValueChange={(v) => set({ kind: v as Draft["kind"] })} options={[{ value: "read", label: "Looks something up" }, { value: "write", label: "Makes a change" }]} />
          </Field>
          <Field label="Method" htmlFor={id("method")} error={fieldErr("method")}>
            <Select id={id("method")} value={d.method} onValueChange={(v) => set({ method: v })} options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))} />
          </Field>
          {d.kind === "write" && (
            <Field label="Risk" htmlFor={id("risk")}>
              <Select id={id("risk")} value={d.risk} onValueChange={(v) => set({ risk: v })} options={[{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }]} />
            </Field>
          )}
        </div>
        <Field label="Address" htmlFor={id("url")} error={fieldErr("url")}>
          <Input id={id("url")} value={d.url} onChange={(e) => set({ url: e.target.value })} className="font-mono" spellCheck={false} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Query parameters" htmlFor={id("query")} hint="One per line: name=value" error={fieldErr("query")}>
            <Textarea id={id("query")} value={d.query} onChange={(e) => set({ query: e.target.value })} className="min-h-[60px] font-mono text-[12.5px]" spellCheck={false} />
          </Field>
          <Field label="Headers" htmlFor={id("headers")} hint="One per line: Name: value" error={fieldErr("headers")}>
            <Textarea id={id("headers")} value={d.headers} onChange={(e) => set({ headers: e.target.value })} className="min-h-[60px] font-mono text-[12.5px]" spellCheck={false} />
          </Field>
        </div>
        {d.method !== "GET" && d.method !== "DELETE" && (
          <Field label="Body (JSON)" htmlFor={id("body")} error={fieldErr("body")} hint='Values like "{{input.amount}}" keep the input&apos;s type.'>
            <Textarea id={id("body")} value={d.body} onChange={(e) => set({ body: e.target.value })} className="font-mono text-[12.5px]" spellCheck={false} />
          </Field>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Sign-in" htmlFor={id("auth")} error={fieldErr("auth")}>
            <Select id={id("auth")} value={d.authType} onValueChange={(v) => set({ authType: v })}
              options={[{ value: "none", label: "None" }, { value: "bearer", label: "Bearer token" }, { value: "basic", label: "User name and password" }, { value: "header", label: "API key in a header" }, { value: "query", label: "API key in the address" }]} />
          </Field>
          {(d.authType === "header" || d.authType === "query") && (
            <Field label={d.authType === "header" ? "Header name" : "Parameter name"} htmlFor={id("authname")}>
              <Input id={id("authname")} value={d.authName} onChange={(e) => set({ authName: e.target.value })} className="font-mono" />
            </Field>
          )}
        </div>
        {needed.length > 0 && (
          <fieldset className="space-y-2 rounded-xl border border-border p-3">
            <legend className="px-1 text-[13px] font-medium">Credentials (stored encrypted, never shown again)</legend>
            {needed.map((k) => (
              <Field key={k} label={k} htmlFor={id(`secret-${k}`)} hint={action?.secrets_set?.includes(k) ? "Stored. Leave empty to keep it." : undefined} error={fieldErr(`secrets.${k}`)}>
                <PasswordInput id={id(`secret-${k}`)} value={d.secrets[k] ?? ""} autoComplete="off" onChange={(e) => set({ secrets: { ...d.secrets, [k]: e.target.value } })} />
              </Field>
            ))}
          </fieldset>
        )}
        <fieldset className="space-y-2 rounded-xl border border-border p-3">
          <legend className="px-1 text-[13px] font-medium">What the caller gives</legend>
          {fieldErr("input_fields") && <p className="text-[12.5px] text-danger">{fieldErr("input_fields")}</p>}
          {d.inputs.map((f, i) => (
            <div key={i} className="grid gap-2 rounded-lg border border-border p-2 sm:grid-cols-[1fr_1fr_9rem_auto]">
              <Field label="Name" htmlFor={id(`in-${i}-name`)}>
                <Input id={id(`in-${i}-name`)} value={f.name} className="h-8 font-mono text-[12.5px]" onChange={(e) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
              </Field>
              <Field label="Label" htmlFor={id(`in-${i}-label`)}>
                <Input id={id(`in-${i}-label`)} value={f.label} className="h-8 text-[13px]" onChange={(e) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
              </Field>
              <Field label="Type" htmlFor={id(`in-${i}-type`)}>
                <Select id={id(`in-${i}-type`)} value={f.type} className="h-8 text-[13px]" onValueChange={(v) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, type: v as FieldType } : x)) })}
                  options={(Object.keys(TYPE_LABEL) as FieldType[]).map((t) => ({ value: t, label: TYPE_LABEL[t] }))} />
              </Field>
              <div className="flex items-end gap-2 pb-1">
                <label className="flex items-center gap-1.5 text-[12.5px]" htmlFor={id(`in-${i}-req`)}>
                  <Switch id={id(`in-${i}-req`)} checked={f.required} onCheckedChange={(v) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, required: v } : x)) })} />Required
                </label>
                <Button variant="ghost" size="iconSm" aria-label={`Remove input ${f.name || i + 1}`} onClick={() => set({ inputs: d.inputs.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
              </div>
              {f.type === "enum" && (
                <div className="sm:col-span-4">
                  <Field label="Choices" htmlFor={id(`in-${i}-enum`)} hint="Separated by commas">
                    <Input id={id(`in-${i}-enum`)} value={f.enum} className="h-8 text-[13px]" onChange={(e) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, enum: e.target.value } : x)) })} />
                  </Field>
                </div>
              )}
            </div>
          ))}
          <Button variant="secondary" size="sm" onClick={() => set({ inputs: [...d.inputs, { name: "", label: "", type: "string", required: true, description: "", enum: "" }] })}><Plus className="h-3.5 w-3.5" />Add input</Button>
        </fieldset>
        <fieldset className="space-y-2 rounded-xl border border-border p-3">
          <legend className="px-1 text-[13px] font-medium">What the AI gets back</legend>
          <p className="text-[12.5px] text-muted-fg">Pick values from the JSON answer, like $.shipment.status. Only these reach the AI.</p>
          {fieldErr("output_fields") && <p className="text-[12.5px] text-danger">{fieldErr("output_fields")}</p>}
          {d.outputs.map((o, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1.4fr_auto]">
              <Field label="Name" htmlFor={id(`out-${i}-name`)}>
                <Input id={id(`out-${i}-name`)} value={o.name} className="h-8 font-mono text-[12.5px]" onChange={(e) => set({ outputs: d.outputs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
              </Field>
              <Field label="Path in the answer" htmlFor={id(`out-${i}-path`)}>
                <Input id={id(`out-${i}-path`)} value={o.path} className="h-8 font-mono text-[12.5px]" onChange={(e) => set({ outputs: d.outputs.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)) })} />
              </Field>
              <div className="flex items-end pb-0.5">
                <Button variant="ghost" size="iconSm" aria-label={`Remove output ${o.name || i + 1}`} onClick={() => set({ outputs: d.outputs.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
              </div>
            </div>
          ))}
          <Button variant="secondary" size="sm" onClick={() => set({ outputs: [...d.outputs, { name: "", path: "$." }] })}><Plus className="h-3.5 w-3.5" />Add value</Button>
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Means not found" htmlFor={id("nf")} hint="HTTP statuses, separated by commas">
            <Input id={id("nf")} value={d.notFound} onChange={(e) => set({ notFound: e.target.value })} />
          </Field>
          <Field label="Time limit (ms)" htmlFor={id("timeout")} error={fieldErr("timeout_ms")}>
            <Input id={id("timeout")} value={d.timeout} inputMode="numeric" onChange={(e) => set({ timeout: e.target.value.replace(/\D/g, "") })} />
          </Field>
        </div>
        <Field label="What the AI says when the system does not answer" htmlFor={id("unavail")}>
          <Input id={id("unavail")} value={d.unavailable} onChange={(e) => set({ unavailable: e.target.value })} placeholder="I can't reach that system right now." />
        </Field>
        {d.kind === "write" && (
          <label className="flex items-start gap-2 text-[13px]" htmlFor={id("queue")}>
            <Switch id={id("queue")} checked={d.queue} onCheckedChange={(v) => set({ queue: v })} />
            <span>If the system is down, keep the change and send it when it is back (up to 24 hours). The AI tells the caller and offers a person.</span>
          </label>
        )}
        <label className="flex items-center gap-2 text-[13px]" htmlFor={id("enabled")}>
          <Switch id={id("enabled")} checked={d.enabled} onCheckedChange={(v) => set({ enabled: v })} />AI agents may use it
        </label>
      </div>
    </Dialog>
  );
}

function ActionTester({ tid, action, onClose }: { tid: string; action: CustomAction; onClose: () => void }) {
  const [input, setInput] = useState<Record<string, string>>({});
  const [res, setRes] = useState<TestResult | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const run = useMutation({
    mutationFn: (send: boolean) => {
      const typed: Record<string, unknown> = {};
      for (const f of action.input_fields ?? []) {
        const v = (input[f.name] ?? "").trim();
        if (!v) continue;
        typed[f.name] = f.type === "integer" || f.type === "number" ? Number(v) : f.type === "boolean" ? v === "true" || v === "yes" : v;
      }
      return svc<TestResult>("integrations", `${base(tid)}/custom_actions/${action.id}/test`, { method: "POST", body: { input: typed, send } });
    },
    onSuccess: (r) => { setErr(null); setRes(r); },
    onError: (e) => { if (e instanceof ApiError) setErr(e); setRes(null); },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Test ${action.label || action.name}`} wide
      description={action.kind === "write" ? "Preview shows the request. Send test makes the change for real in the connected system." : "Preview shows the request; Send test calls the system once."}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Done</Button>
        <Button variant="secondary" loading={run.isPending && run.variables === false} onClick={() => run.mutate(false)}>Preview request</Button>
        <Button loading={run.isPending && run.variables === true} onClick={() => run.mutate(true)}>Send test</Button>
      </>}>
      <div className="space-y-3" data-testid="action-tester">
        {(action.input_fields ?? []).map((f) => (
          <Field key={f.name} label={`${f.label || f.name}${f.required ? "" : " (optional)"}`} htmlFor={`t-${f.name}`} error={err?.fieldError(f.name)} hint={f.description}>
            {f.type === "enum" ? (
              <Select id={`t-${f.name}`} value={input[f.name] ?? ""} onValueChange={(v) => setInput({ ...input, [f.name]: v })} options={(f.enum ?? []).map((x) => ({ value: x, label: x }))} placeholder="Choose" />
            ) : (
              <Input id={`t-${f.name}`} value={input[f.name] ?? ""} onChange={(e) => setInput({ ...input, [f.name]: e.target.value })} type={f.type === "date" ? "date" : "text"} />
            )}
          </Field>
        ))}
        {err && !err.errors.length && <p className="text-[13px] text-danger" role="alert">{errorText(err)}</p>}
        {res && (
          <div className="space-y-2" role="status">
            {res.request && (
              <div>
                <h3 className="text-[12.5px] font-medium text-muted-fg">Request (credentials hidden)</h3>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-2 font-mono text-[12px]">
                  {`${res.request.method} ${res.request.url}${Object.entries(res.request.headers ?? {}).map(([k, v]) => `\n${k}: ${v}`).join("")}${res.request.body ? `\n\n${res.request.body}` : ""}`}
                </pre>
              </div>
            )}
            {res.sent && (
              <div className="flex flex-wrap items-center gap-2 text-[13px]">
                {res.ok ? <Pill tone="success">Worked</Pill> : <Pill tone="danger">Failed</Pill>}
                {!!res.status && <span>HTTP {res.status}</span>}
                {res.latency_ms !== undefined && <span className="text-muted-fg">{res.latency_ms} ms</span>}
                {res.ok && res.found === false && <Badge tone="warning">Not found</Badge>}
              </div>
            )}
            {res.error && <p className="text-[13px] text-danger">{res.error}</p>}
            {res.fields && Object.keys(res.fields).length > 0 && (
              <Table aria-label="Values the AI gets">
                <thead><tr><Th>Value</Th><Th>Answer</Th></tr></thead>
                <tbody>{Object.entries(res.fields).map(([k, v]) => <tr key={k}><Td className="font-mono text-[12.5px]">{k}</Td><Td className="break-all">{typeof v === "string" ? v : JSON.stringify(v)}</Td></tr>)}</tbody>
              </Table>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ---- write queue ----------------------------------------------------------------------------------

function WriteQueue({ tid, canAct }: { tid: string; canAct: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["write-queue", tid],
    queryFn: () => svc<{ items: QueuedWrite[]; waiting: number }>("integrations", `${base(tid)}/write_queue?limit=50`),
    refetchInterval: 10_000,
  });
  const act = useMutation({
    mutationFn: ({ w, what }: { w: QueuedWrite; what: "retry" | "discard" }) => svc<QueuedWrite>("integrations", `${base(tid)}/write_queue/${w.id}/${what}`, { method: "POST", body: {} }),
    onSuccess: (_r, v) => { qc.invalidateQueries({ queryKey: ["write-queue", tid] }); toast.success(v.what === "retry" ? "Sending now" : "Given up: a person follows up"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = q.data?.items ?? [];
  return (
    <section aria-labelledby="write-queue-h" className="space-y-3">
      <div>
        <h2 id="write-queue-h" className="flex items-center gap-2 text-[15px] font-semibold">
          Changes waiting for a system
          {!!q.data?.waiting && <Badge tone="warning">{q.data.waiting} waiting</Badge>}
        </h2>
        <p className="max-w-3xl text-[13px] text-muted-fg">
          When a system is down, AI agents keep the change here instead of losing it, tell the caller, and offer a person. Each change is sent once the system answers, for up to 24 hours.
        </p>
      </div>
      <Card>
        {q.isLoading ? <div className="p-5"><Skeleton className="h-24" /></div> : q.isError ? (
          <EmptyState title="Waiting changes are not available" description={errorText(q.error)} />
        ) : items.length === 0 ? (
          <EmptyState icon={<Clock />} title="Nothing is waiting" description="Every change reached its system." />
        ) : (
          <Table aria-label="Changes waiting for a system">
            <thead><tr><Th>Change</Th><Th>System</Th><Th>Status</Th><Th>Tries</Th><Th>Next try</Th>{canAct && <Th className="relative"><span className="sr-only">Actions</span></Th>}</tr></thead>
            <tbody>
              {items.map((w) => (
                <tr key={w.id} data-status={w.status}>
                  <Td>{TOOL_LABEL[w.tool] ?? w.tool}<div className="text-[12px] text-muted-fg">{relative(w.created_at)}</div></Td>
                  <Td>{w.target_label || w.target}</Td>
                  <Td><Pill tone={WRITE_STATUS[w.status].tone}>{WRITE_STATUS[w.status].label}</Pill>{w.last_error && <div className="max-w-[16rem] truncate text-[12px] text-muted-fg" title={w.last_error}>{w.last_error}</div>}</Td>
                  <Td className="tabular">{w.attempts}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{w.status === "queued" ? relative(w.next_attempt_at) : w.done_at ? relative(w.done_at) : ""}</Td>
                  {canAct && (
                    <Td className="whitespace-nowrap text-right">
                      {w.status === "queued" && (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => act.mutate({ w, what: "retry" })} aria-label={`Send now: ${TOOL_LABEL[w.tool] ?? w.tool} to ${w.target_label || w.target}`}><RotateCw className="h-3.5 w-3.5" />Send now</Button>
                          <Button size="sm" variant="ghost" onClick={() => act.mutate({ w, what: "discard" })} aria-label={`Give up: ${TOOL_LABEL[w.tool] ?? w.tool} to ${w.target_label || w.target}`}><X className="h-3.5 w-3.5" />Give up</Button>
                        </>
                      )}
                    </Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </section>
  );
}

// ---- allowed internal addresses --------------------------------------------------------------------

function AllowedAddresses({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["egress-allow", tid], queryFn: () => svc<{ items: AllowEntry[] }>("integrations", `${base(tid)}/egress_allow`) });
  const [cidr, setCidr] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["egress-allow", tid] });
  const add = useMutation({
    mutationFn: () => svc("integrations", `${base(tid)}/egress_allow`, { method: "POST", body: { cidr: cidr.trim(), note: note.trim() } }),
    onSuccess: () => { setCidr(""); setNote(""); setErr(null); refresh(); toast.success("Address allowed"); },
    onError: (e) => { if (e instanceof ApiError) setErr(e); toast.error(errorText(e)); },
  });
  const del = useMutation({
    mutationFn: (e: AllowEntry) => svc("integrations", `${base(tid)}/egress_allow/${e.id}`, { method: "DELETE" }),
    onSuccess: () => { refresh(); toast.success("Address removed"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = q.data?.items ?? [];
  return (
    <section aria-labelledby="egress-h" className="space-y-3">
      <div>
        <h2 id="egress-h" className="text-[15px] font-semibold">Allowed internal addresses</h2>
        <p className="max-w-3xl text-[13px] text-muted-fg">
          Custom actions and webhooks may call internet addresses, but internal ones (like 10.x, 192.168.x or this server) only when listed here.
          Plain http is only allowed to listed addresses. Cloud metadata addresses are always blocked.
        </p>
      </div>
      <Card>
        <form className="flex flex-wrap items-end gap-3 border-b border-border px-5 py-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          <div className="min-w-[12rem] flex-1">
            <Field label="Address or network" htmlFor="egress-cidr" error={err?.fieldError("cidr") ?? (err && !err.errors.length ? errorText(err) : undefined)}>
              <Input id="egress-cidr" value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="10.20.0.0/16" className="font-mono" />
            </Field>
          </div>
          <div className="min-w-[12rem] flex-1">
            <Field label="Note" htmlFor="egress-note">
              <Input id="egress-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Order system" />
            </Field>
          </div>
          <Button type="submit" variant="secondary" loading={add.isPending} disabled={!cidr.trim()}><Plus className="h-4 w-4" />Allow</Button>
        </form>
        {q.isLoading ? <div className="p-5"><Skeleton className="h-16" /></div> : items.length === 0 ? (
          <EmptyState icon={<Network />} title="No internal addresses allowed" description="Only internet addresses can be reached." />
        ) : (
          <Table aria-label="Allowed internal addresses">
            <thead><tr><Th>Address</Th><Th>Note</Th><Th>Added</Th><Th className="relative"><span className="sr-only">Remove</span></Th></tr></thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id}>
                  <Td className="font-mono">{e.cidr}</Td>
                  <Td>{e.note}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{relative(e.created_at)}</Td>
                  <Td className="text-right"><Button size="iconSm" variant="ghost" aria-label={`Remove ${e.cidr}`} onClick={() => del.mutate(e)}><Trash2 className="h-4 w-4" /></Button></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </section>
  );
}
