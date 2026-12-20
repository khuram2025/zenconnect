import { AddRecording, MediaPlayer } from "./RecordingsPanel";
import { useTenantId } from "@/lib/session";
import { isQueueNumber } from "@/lib/ivr";
import { useEffect, useState, type ReactNode } from "react";
import { Plus, Star, Trash2, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { PromptMeta } from "@/lib/ivr";
import {
  langLabel,
  newNode,
  portsOf,
  RUNTIME_NOTE,
  STEP,
  stepTitle,
  type AiAgentNode,
  type CollectNode,
  type Condition,
  type ConditionNode,
  type ConditionOp,
  type FlowDef,
  type FlowNode,
  type HttpNode,
  type Issue,
  type NodeType,
  type Prompt,
  type RouteNode,
  type TransferNode,
} from "@/lib/ivr-flow";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

export interface InspectorCtx {
  queues: Array<{ name: string; label: string; number: string | null }>;
  extensions: Array<{ number: string; name: string | null }>;
  prompts: PromptMeta[];
}

const NEW_TYPES: NodeType[] = [
  "play",
  "collect_dtmf",
  "condition",
  "route",
  "transfer",
  "http_tool",
  "ai_agent",
  "hangup",
];

/** Settings of one step. Exits pick the next step, or create a new one. */
export function StepInspector({
  flow,
  node,
  ctx,
  issues,
  onChange,
  onRename,
  onDelete,
  onSetStart,
  onCreate,
}: {
  flow: FlowDef;
  node: FlowNode;
  ctx: InspectorCtx;
  issues: Issue[];
  onChange: (n: FlowNode) => void;
  onRename: (to: string) => string | null;
  onDelete: () => void;
  onSetStart: () => void;
  /** Make a new step of `type` and point this step's exit `port` at it. */
  onCreate: (type: NodeType, port: string) => void;
}) {
  const set = <K extends keyof FlowNode>(k: K, v: FlowNode[K]) => onChange({ ...node, [k]: v } as FlowNode);
  const goTo = (port: string, value: string, apply: (v: string) => void, label: string, hint?: string) => (
    <GoTo
      key={port}
      label={label}
      hint={hint}
      flow={flow}
      self={node.id}
      value={value}
      onChange={(v) => (v.startsWith("new:") ? onCreate(v.slice(4) as NodeType, port) : apply(v))}
    />
  );
  const lang = flow.default_language;

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">
            {STEP[node.type].label}
          </div>
          <div className="truncate text-[16px] font-semibold tracking-tight">{stepTitle(node)}</div>
        </div>
        <div className="flex gap-1">
          {flow.start !== node.id && node.type !== "hangup" && (
            <Button
              size="iconSm"
              variant="ghost"
              title="Make this the first step"
              aria-label="Make this the first step"
              onClick={onSetStart}
            >
              <Star className="h-4 w-4" />
            </Button>
          )}
          <Button
            size="iconSm"
            variant="ghost"
            title="Delete step"
            aria-label="Delete step"
            onClick={onDelete}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {RUNTIME_NOTE[node.type] && (
        <p className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
          {RUNTIME_NOTE[node.type]}
        </p>
      )}
      {issues.length > 0 && (
        <div className="space-y-1.5">
          {issues.map((i, k) => (
            <p
              key={k}
              className={cn(
                "rounded-lg px-3 py-2 text-[12.5px]",
                i.severity === "error" ? "bg-danger/5 text-danger" : "bg-warning/10 text-warning",
              )}
            >
              {i.message}
            </p>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Field label="Name on the diagram" htmlFor="s-label">
          <Input
            id="s-label"
            value={node.label ?? ""}
            placeholder={stepTitle({ ...node, label: undefined })}
            onChange={(e) => set("label", e.target.value || undefined)}
            maxLength={80}
          />
        </Field>
        <IdField id={node.id} onRename={onRename} />
      </div>

      {node.type === "answer" && goTo("next", node.next, (v) => onChange({ ...node, next: v }), "Then")}

      {node.type === "play" && (
        <>
          <PromptField
            flow={flow}
            prompt={node.prompt}
            prompts={ctx.prompts}
            onChange={(p) => onChange({ ...node, prompt: p ?? {} })}
            label="Message"
          />
          {goTo("next", node.next, (v) => onChange({ ...node, next: v }), "Then")}
        </>
      )}

      {node.type === "collect_dtmf" && (
        <CollectForm flow={flow} node={node} ctx={ctx} onChange={onChange} goTo={goTo} />
      )}
      {node.type === "condition" && <ConditionForm flow={flow} node={node} onChange={onChange} goTo={goTo} />}
      {node.type === "route" && <RouteForm node={node} ctx={ctx} onChange={onChange} goTo={goTo} />}
      {node.type === "transfer" && <TransferForm node={node} onChange={onChange} goTo={goTo} />}
      {node.type === "http_tool" && <HttpForm node={node} onChange={onChange} goTo={goTo} />}
      {node.type === "ai_agent" && <AgentForm flow={flow} node={node} onChange={onChange} goTo={goTo} />}
      {node.type === "hangup" && (
        <Field label="Reason (for reports)" htmlFor="s-reason" hint="Optional, e.g. after_hours">
          <Input
            id="s-reason"
            value={node.reason ?? ""}
            onChange={(e) => onChange({ ...node, reason: e.target.value || undefined })}
          />
        </Field>
      )}

      {lang && portsOf(node).length === 0 && node.type !== "hangup" && (
        <p className="text-[12.5px] text-muted-fg">This step has no exits.</p>
      )}
    </div>
  );
}

type GoToFn = (
  port: string,
  value: string,
  apply: (v: string) => void,
  label: string,
  hint?: string,
) => ReactNode;

function IdField({ id, onRename }: { id: string; onRename: (to: string) => string | null }) {
  const [v, setV] = useState(id);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setV(id);
    setErr(null);
  }, [id]);
  const commit = () => {
    if (v === id) return;
    const e = onRename(v);
    setErr(e);
    if (e) setV(id);
  };
  return (
    <Field label="Step id" htmlFor="s-id" error={err ?? undefined} hint="Used in reports">
      <Input
        id="s-id"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        className="font-mono"
      />
    </Field>
  );
}

export function GoTo({
  label,
  hint,
  flow,
  self,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  flow: FlowDef;
  self: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const opts = [
    ...flow.nodes.map((n) => ({
      value: n.id,
      label: `${stepTitle(n)}${n.id === self ? " (this step)" : ""} · ${STEP[n.type].label}`,
    })),
    ...NEW_TYPES.map((t) => ({
      value: `new:${t}`,
      label: <span className="text-primary">＋ New: {STEP[t].label}</span>,
    })),
  ];
  const missing = value && !flow.nodes.some((n) => n.id === value);
  return (
    <Field
      label={label}
      hint={missing ? undefined : hint}
      error={!value ? "Choose where callers go next" : missing ? `There is no step "${value}"` : undefined}
    >
      <Select
        value={missing ? "" : value}
        onValueChange={onChange}
        options={opts}
        placeholder="Choose the next step"
      />
    </Field>
  );
}

export function PromptField({
  flow,
  prompt,
  prompts,
  onChange,
  label,
  optional,
}: {
  flow: FlowDef;
  prompt: Prompt | undefined;
  prompts: PromptMeta[];
  onChange: (p: Prompt | undefined) => void;
  label: string;
  optional?: boolean;
}) {
  const p = prompt ?? {};
  const tid = useTenantId();
  const [upload, showUpload] = useState<string>();
  const setSay = (l: string, t: string) => {
    const say = { ...(p.say ?? {}) };
    if (t) say[l] = t;
    else delete say[l];
    const next: Prompt = { ...p, say: Object.keys(say).length ? say : undefined };
    onChange(optional && !next.say && !next.audio ? undefined : next);
  };
  const setAudio = (l: string, name: string) => {
    const audio = { ...(p.audio ?? {}) };
    if (name) audio[l] = name;
    else delete audio[l];
    const next: Prompt = { ...p, audio: Object.keys(audio).length ? audio : undefined };
    onChange(optional && !next.say && !next.audio ? undefined : next);
  };
  return (
    <div className="space-y-3">
      <div className="text-[13px] font-medium">
        {label}
        {optional && <span className="font-normal text-muted-fg"> (optional)</span>}
      </div>
      {flow.languages.map((l) => {
        const recs = prompts.filter((x) => x.language === l).sort((a, b) => a.name.localeCompare(b.name));
        const selected = recs.find((x) => x.name === p.audio?.[l]);
        const fallback =
          !selected && l !== flow.default_language
            ? prompts.find(
                (x) => x.language === flow.default_language && x.name === p.audio?.[flow.default_language],
              )
            : undefined;
        const needsRecording = !l.startsWith("en") && !p.audio?.[l] && !!p.say?.[l];
        return (
          <div key={l} className="space-y-1.5 rounded-lg border border-border p-2.5">
            <div className="flex items-center justify-between gap-2">
              <Badge>{langLabel(l)}</Badge>
              <div className="min-w-0 flex-1">
                <Select
                  value={p.audio?.[l] ?? "~text"}
                  onValueChange={(v) => setAudio(l, v === "~text" ? "" : v)}
                  options={[
                    { value: "~text", label: "Use text or default audio" },
                    ...recs.map((r) => ({ value: r.name, label: `Recording: ${r.name}` })),
                  ]}
                />
              </div>
            </div>
            {(selected || fallback) && (
              <MediaPlayer key={(selected ?? fallback)!.sha256} tid={tid} p={(selected ?? fallback)!} />
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="secondary"
                size="sm"
                aria-label={"Upload or record " + langLabel(l) + " " + label}
                onClick={() => showUpload(l)}
              >
                Upload or record
              </Button>
              {selected && (
                <span className="text-xs tabular-nums text-muted-fg">
                  {(selected.duration_ms / 1000).toFixed(1)} s · {selected.sample_rate / 1000} kHz
                </span>
              )}
            </div>
            {p.audio?.[l] && !selected && (
              <p className="text-xs text-warning">Recording unavailable · {p.audio[l]}</p>
            )}
            {fallback && (
              <p className="text-xs text-warning">
                Uses the default {langLabel(fallback.language)} recording · {fallback.name}
              </p>
            )}
            {selected && (
              <p className="text-xs text-muted-fg">Callers hear the recording. The text is for reference.</p>
            )}
            <Textarea
              value={p.say?.[l] ?? ""}
              onChange={(e) => setSay(l, e.target.value)}
              rows={2}
              placeholder={
                l === "ar" ? "مثال: شكراً لاتصالك" : "e.g. Thank you for calling. For sales, press 1."
              }
              dir={l === "ar" || l === "ur" ? "rtl" : undefined}
              aria-label={`${label} in ${langLabel(l)}`}
            />
            {needsRecording && !fallback && (
              <p className="text-[12px] text-warning">
                Spoken text is English only for now, so callers won't hear this. Choose or upload a recording
                here.
              </p>
            )}
          </div>
        );
      })}
      {upload && (
        <AddRecording
          tid={tid}
          initial={{ language: upload }}
          onSaved={(p) => setAudio(p.language, p.name)}
          onClose={() => showUpload(undefined)}
        />
      )}
      <p className="text-[11.5px] text-muted-fg">
        Use {"{{variable}}"} to read out a value, e.g. {"{{account.name}}"}.
      </p>
    </div>
  );
}

function Num({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  hint,
  id,
}: {
  label: string;
  value: number | undefined;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  hint?: string;
  id: string;
}) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <Input
        id={id}
        type="number"
        value={value ?? ""}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </Field>
  );
}

// ---- menu / keypad ----

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "*", "#"];

function CollectForm({
  flow,
  node,
  ctx,
  onChange,
  goTo,
}: {
  flow: FlowDef;
  node: CollectNode;
  ctx: InspectorCtx;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  const set = (patch: Partial<CollectNode>) => onChange({ ...node, ...patch });
  const options = node.options ?? {};
  const free = KEYS.filter((k) => !options[k]);
  const setMode = (m: "menu" | "input") =>
    m === "menu"
      ? set({
          mode: "menu",
          options: Object.keys(options).length ? options : { "1": { next: node.next ?? "" } },
          next: undefined,
          save_as: undefined,
          pattern: undefined,
          min_digits: 1,
          max_digits: 1,
        })
      : set({
          mode: "input",
          next: node.next ?? Object.values(options)[0]?.next ?? "",
          options: undefined,
          direct_dial: undefined,
          save_as: node.save_as ?? "digits",
          min_digits: 1,
          max_digits: 10,
          terminator: "#",
        });
  return (
    <>
      <div className="inline-flex rounded-lg bg-muted p-1" role="tablist">
        {(["menu", "input"] as const).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={node.mode === m}
            onClick={() => setMode(m)}
            className={cn(
              "rounded-md px-3 py-1 text-[12.5px] font-medium",
              node.mode === m ? "bg-card shadow-sm" : "text-muted-fg",
            )}
          >
            {m === "menu" ? "Menu (press 1 for…)" : "Collect digits"}
          </button>
        ))}
      </div>
      <PromptField
        flow={flow}
        prompt={node.prompt}
        prompts={ctx.prompts}
        onChange={(p) => set({ prompt: p ?? {} })}
        label={node.mode === "menu" ? "Menu message" : "Ask for the digits"}
      />

      {node.mode === "menu" ? (
        <div className="space-y-2">
          <div className="text-[13px] font-medium">Options</div>
          {Object.entries(options).map(([k, o]) => (
            <div key={k} className="flex items-end gap-2 rounded-lg border border-border p-2.5">
              <div className="w-16">
                <Field label="Key">
                  <Select
                    value={k}
                    onValueChange={(nk) => {
                      const c = { ...options };
                      delete c[k];
                      c[nk] = o;
                      set({ options: c });
                    }}
                    options={[k, ...free].map((x) => ({ value: x, label: x }))}
                  />
                </Field>
              </div>
              <div className="min-w-0 flex-1">
                {goTo(
                  `option:${k}`,
                  o.next,
                  (v) => set({ options: { ...options, [k]: { ...o, next: v } } }),
                  "Goes to",
                )}
              </div>
              <Button
                size="iconSm"
                variant="ghost"
                aria-label={`Remove option ${k}`}
                onClick={() => {
                  const c = { ...options };
                  delete c[k];
                  set({ options: c });
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}
          {free.length > 0 && Object.keys(options).length < 12 && (
            <Button
              size="sm"
              variant="subtle"
              onClick={() => set({ options: { ...options, [free[0]!]: { next: "" } } })}
            >
              <Plus className="h-4 w-4" />
              Add option
            </Button>
          )}
          <label className="flex items-center justify-between gap-3 rounded-lg border border-border p-2.5 text-[13px]">
            <span>Callers may dial an extension number at this menu</span>
            <Switch
              checked={!!node.direct_dial}
              onCheckedChange={(v) =>
                set({
                  direct_dial: v ? { timeout_s: 25, on_failure: node.on_failure } : undefined,
                  max_digits: v ? Math.max(node.max_digits, 4) : 1,
                })
              }
            />
          </label>
          {node.direct_dial && (
            <div className="grid grid-cols-2 gap-3">
              <Num
                id="dd-t"
                label="Ring the extension for (s)"
                value={node.direct_dial.timeout_s}
                min={5}
                max={300}
                onChange={(v) => set({ direct_dial: { ...node.direct_dial!, timeout_s: v } })}
              />
              <div>
                {goTo(
                  "direct_dial",
                  node.direct_dial.on_failure,
                  (v) => set({ direct_dial: { ...node.direct_dial!, on_failure: v } }),
                  "If it isn't answered",
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Num
              id="c-min"
              label="Fewest digits"
              value={node.min_digits}
              min={1}
              max={32}
              onChange={(v) => set({ min_digits: v })}
            />
            <Num
              id="c-max"
              label="Most digits"
              value={node.max_digits}
              min={1}
              max={32}
              onChange={(v) => set({ max_digits: v })}
            />
            <Field label="Save as" htmlFor="c-save" hint="Name to use later, e.g. account">
              <Input
                id="c-save"
                value={node.save_as ?? ""}
                onChange={(e) => set({ save_as: e.target.value || undefined })}
                className="font-mono"
              />
            </Field>
            <Field label="Finish key" htmlFor="c-term">
              <Select
                id="c-term"
                value={node.terminator ?? "none"}
                onValueChange={(v) => set({ terminator: v === "none" ? undefined : v })}
                options={[
                  { value: "none", label: "None" },
                  { value: "#", label: "#" },
                  { value: "*", label: "*" },
                ]}
              />
            </Field>
          </div>
          <Field
            label="Must match (pattern)"
            htmlFor="c-pat"
            hint="Optional regular expression, e.g. ^[0-9]{8}$"
          >
            <Input
              id="c-pat"
              value={node.pattern ?? ""}
              onChange={(e) => set({ pattern: e.target.value || undefined })}
              className="font-mono"
            />
          </Field>
          <label className="flex items-center justify-between gap-3 rounded-lg border border-border p-2.5 text-[13px]">
            <span>Sensitive (card numbers, PINs): masked in logs, never sent to AI</span>
            <Switch checked={!!node.sensitive} onCheckedChange={(v) => set({ sensitive: v || undefined })} />
          </label>
          {goTo("next", node.next ?? "", (v) => set({ next: v }), "When digits are entered")}
        </div>
      )}

      <details className="rounded-lg border border-border p-2.5">
        <summary className="cursor-pointer text-[13px] font-medium">Timing and retries</summary>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <Num
            id="c-to"
            label="Wait for a key (s)"
            value={node.timeout_ms / 1000}
            min={1}
            max={60}
            onChange={(v) => set({ timeout_ms: Math.round(v * 1000) })}
          />
          <Num
            id="c-att"
            label="Tries"
            value={node.max_attempts}
            min={1}
            max={5}
            onChange={(v) => set({ max_attempts: v })}
            hint="Before giving up"
          />
          <Num
            id="c-id"
            label="Between digits (s)"
            value={(node.inter_digit_timeout_ms ?? 2000) / 1000}
            min={0.5}
            max={10}
            step={0.5}
            onChange={(v) => set({ inter_digit_timeout_ms: Math.round(v * 1000) })}
          />
        </div>
        <div className="mt-3">
          <PromptField
            flow={flow}
            prompt={node.retry_prompt}
            prompts={ctx.prompts}
            onChange={(p) => set({ retry_prompt: p })}
            label="Said before trying again"
            optional
          />
        </div>
      </details>
      <div className="space-y-3 rounded-lg border border-border bg-subtle/40 p-3">
        <b className="text-sm">After the last attempt</b>
        {goTo(
          "on_failure",
          node.on_failure,
          (v) => set({ on_failure: v }),
          "Fallback destination",
          "Used unless a separate path is set below.",
        )}
        <label className="flex items-center justify-between gap-2 text-[13px]">
          Separate path for silence
          <Switch
            checked={!!(node.on_no_input || node.on_timeout)}
            onCheckedChange={(v) =>
              set({ on_timeout: undefined, on_no_input: v ? node.on_failure : undefined })
            }
          />
        </label>
        {(node.on_no_input || node.on_timeout) &&
          goTo(
            node.on_no_input ? "on_no_input" : "on_timeout",
            node.on_no_input || node.on_timeout!,
            (v) =>
              set(
                node.on_no_input
                  ? { on_no_input: v, ...(node.on_timeout ? { on_timeout: v } : {}) }
                  : { on_timeout: v },
              ),
            "No key pressed",
          )}
        <label className="flex items-center justify-between gap-2 text-[13px]">
          Separate path for invalid input
          <Switch
            checked={!!node.on_invalid}
            onCheckedChange={(v) => set({ on_invalid: v ? node.on_failure : undefined })}
          />
        </label>
        {node.on_invalid &&
          goTo("on_invalid", node.on_invalid, (v) => set({ on_invalid: v }), "Invalid input")}
      </div>
    </>
  );
}

// ---- checks ----

const OPS: Array<{ value: ConditionOp; label: string }> = [
  { value: "eq", label: "is" },
  { value: "neq", label: "is not" },
  { value: "in", label: "is one of" },
  { value: "exists", label: "is set" },
  { value: "not_exists", label: "is not set" },
  { value: "gt", label: "is more than" },
  { value: "lt", label: "is less than" },
  { value: "matches", label: "matches" },
];

function ConditionForm({
  flow,
  node,
  onChange,
  goTo,
}: {
  flow: FlowDef;
  node: ConditionNode;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  const schedules = Object.keys(flow.schedules ?? {});
  const setBranch = (i: number, when: Condition) =>
    onChange({ ...node, branches: node.branches.map((b, j) => (j === i ? { ...b, when } : b)) });
  return (
    <>
      <p className="text-[12.5px] text-muted-fg">
        Checks run top to bottom; the first one that is true decides where the call goes.
      </p>
      {node.branches.map((b, i) => {
        const w = b.when;
        const kind = "schedule" in w ? "schedule" : "var" in w ? "var" : "advanced";
        return (
          <div key={i} className="space-y-2.5 rounded-lg border border-border p-2.5">
            <div className="flex items-center gap-2">
              <Select
                value={kind}
                onValueChange={(k) =>
                  setBranch(
                    i,
                    k === "schedule"
                      ? { schedule: schedules[0] ?? "business_hours", is: "open" }
                      : k === "var"
                        ? { var: "language", op: "eq", value: "" }
                        : w,
                  )
                }
                options={[
                  { value: "schedule", label: "Business hours" },
                  { value: "var", label: "A value" },
                  ...(kind === "advanced" ? [{ value: "advanced", label: "Combined (advanced)" }] : []),
                ]}
                className="w-44"
              />
              <span className="flex-1" />
              {node.branches.length > 1 && (
                <Button
                  size="iconSm"
                  variant="ghost"
                  aria-label="Remove check"
                  onClick={() => onChange({ ...node, branches: node.branches.filter((_, j) => j !== i) })}
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
            {"schedule" in w && (
              <div className="grid grid-cols-2 gap-2">
                <Select
                  value={w.schedule}
                  onValueChange={(v) => setBranch(i, { ...w, schedule: v })}
                  options={(schedules.includes(w.schedule) ? schedules : [w.schedule, ...schedules]).map(
                    (s) => ({ value: s, label: s }),
                  )}
                />
                <Select
                  value={w.is}
                  onValueChange={(v) => setBranch(i, { ...w, is: v as "open" })}
                  options={[
                    { value: "open", label: "is open" },
                    { value: "closed", label: "is closed (incl. holidays)" },
                    { value: "holiday", label: "is a holiday" },
                  ]}
                />
              </div>
            )}
            {"var" in w && (
              <div className="grid grid-cols-3 gap-2">
                <Input
                  value={w.var}
                  onChange={(e) => setBranch(i, { ...w, var: e.target.value })}
                  className="font-mono"
                  aria-label="Variable"
                  placeholder="language"
                />
                <Select
                  value={w.op}
                  onValueChange={(v) => setBranch(i, { ...w, op: v as ConditionOp })}
                  options={OPS}
                />
                {w.op !== "exists" && w.op !== "not_exists" ? (
                  <Input
                    value={Array.isArray(w.value) ? w.value.join(", ") : String(w.value ?? "")}
                    onChange={(e) =>
                      setBranch(i, {
                        ...w,
                        value:
                          w.op === "in"
                            ? e.target.value
                                .split(",")
                                .map((x) => x.trim())
                                .filter(Boolean)
                            : e.target.value,
                      })
                    }
                    aria-label="Value"
                    placeholder={w.op === "in" ? "a, b, c" : "ar"}
                  />
                ) : (
                  <span />
                )}
              </div>
            )}
            {kind === "advanced" && (
              <pre className="overflow-x-auto rounded bg-subtle p-2 text-[11.5px]">
                {JSON.stringify(w, null, 1)}
              </pre>
            )}
            {goTo(
              `branch:${i}`,
              b.next,
              (v) =>
                onChange({
                  ...node,
                  branches: node.branches.map((x, j) => (j === i ? { ...x, next: v } : x)),
                }),
              "Then go to",
            )}
          </div>
        );
      })}
      {node.branches.length < 20 && (
        <Button
          size="sm"
          variant="subtle"
          onClick={() =>
            onChange({
              ...node,
              branches: [
                ...node.branches,
                { when: { schedule: schedules[0] ?? "business_hours", is: "holiday" }, next: "" },
              ],
            })
          }
        >
          <Plus className="h-4 w-4" />
          Add a check
        </Button>
      )}
      {!schedules.length && (
        <p className="text-[12px] text-warning">
          This flow has no business hours yet. Add them under Flow settings.
        </p>
      )}
      {goTo("else", node.else, (v) => onChange({ ...node, else: v }), "Otherwise")}
    </>
  );
}

// ---- send to ----

function RouteForm({
  node,
  ctx,
  onChange,
  goTo,
}: {
  node: RouteNode;
  ctx: InspectorCtx;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  const t = node.target;
  const value = t.kind === "queue" ? t.queue : t.extension;
  const options =
    t.kind === "queue"
      ? ctx.queues.flatMap((q) => {
          // Preserve the stored identifier when inspecting an imported numbered route.
          const number = q.number && isQueueNumber(q.number) ? q.number : null;
          const key = number && (value === number || isQueueNumber(q.name)) ? number : q.name;
          if (!number && isQueueNumber(q.name)) return [];
          return [{ value: key, label: `${q.label}${number ? ` · ${number}` : ""}` }];
        })
      : ctx.extensions.map((x) => ({ value: x.number, label: `${x.number}${x.name ? ` · ${x.name}` : ""}` }));
  const setValue = (v: string) =>
    onChange({
      ...node,
      target: t.kind === "queue" ? { kind: "queue", queue: v } : { kind: t.kind, extension: v },
    });
  return (
    <>
      <Field label="Send the call to">
        <div className="grid grid-cols-3 gap-1.5">
          {(["queue", "extension", "voicemail"] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={t.kind === k}
              onClick={() =>
                onChange({
                  ...node,
                  target:
                    k === "queue"
                      ? { kind: "queue", queue: "" }
                      : { kind: k, extension: t.kind !== "queue" ? t.extension : "" },
                })
              }
              className={cn(
                "rounded-lg border px-2 py-1.5 text-[12.5px] font-medium",
                t.kind === k ? "border-primary bg-primary/5 text-primary" : "border-border hover:bg-subtle",
              )}
            >
              {k === "queue" ? "Queue" : k === "extension" ? "Extension" : "Voicemail"}
            </button>
          ))}
        </div>
      </Field>
      <Field
        label={t.kind === "queue" ? "Queue" : t.kind === "voicemail" ? "Mailbox of extension" : "Extension"}
      >
        {options.length ? (
          <Select
            value={value}
            onValueChange={setValue}
            options={
              options.some((o) => o.value === value) || !value
                ? options
                : [{ value, label: `${value} (not found)` }, ...options]
            }
            placeholder={`Choose ${t.kind === "queue" ? "a queue" : "an extension"}`}
          />
        ) : (
          <Input value={value} onChange={(e) => setValue(e.target.value)} className="font-mono" />
        )}
      </Field>
      {t.kind !== "voicemail" && (
        <div className="grid grid-cols-2 gap-3">
          <Num
            id="r-t"
            label={t.kind === "queue" ? "Longest wait in queue (s)" : "Ring for (s)"}
            value={node.timeout_s}
            min={5}
            max={3600}
            onChange={(v) => onChange({ ...node, timeout_s: v })}
          />
          {t.kind === "queue" && (
            <Num
              id="r-p"
              label="Priority (0–9)"
              value={node.priority ?? 0}
              min={0}
              max={9}
              onChange={(v) => onChange({ ...node, priority: v || undefined })}
              hint="9 is answered first"
            />
          )}
        </div>
      )}
      {t.kind === "queue" && (
        <details className="rounded-lg border border-border p-2.5">
          <summary className="cursor-pointer text-[13px] font-medium">Skills and reason</summary>
          <div className="mt-3 space-y-3">
            <Field label="Agent must have skills" htmlFor="r-sk" hint="Comma separated, e.g. lang_ar, vip">
              <Input
                id="r-sk"
                value={(node.required_skills ?? []).join(", ")}
                onChange={(e) =>
                  onChange({
                    ...node,
                    required_skills: e.target.value
                      .split(",")
                      .map((x) => x.trim())
                      .filter(Boolean),
                  })
                }
              />
            </Field>
            <Field label="Reason shown to the agent" htmlFor="r-in" hint="e.g. lost_card">
              <Input
                id="r-in"
                value={node.intent ?? ""}
                onChange={(e) => onChange({ ...node, intent: e.target.value || undefined })}
                className="font-mono"
              />
            </Field>
          </div>
        </details>
      )}
      {goTo(
        "on_failure",
        node.on_failure,
        (v) => onChange({ ...node, on_failure: v }),
        t.kind === "queue"
          ? "If nobody answers in time"
          : t.kind === "voicemail"
            ? "If the mailbox can't take it"
            : "If there is no answer or it's busy",
      )}
    </>
  );
}

function TransferForm({
  node,
  onChange,
  goTo,
}: {
  node: TransferNode;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  return (
    <>
      <Field label="Number" htmlFor="t-to" hint="International format (+971…) or a SIP address">
        <Input
          id="t-to"
          value={node.to}
          onChange={(e) => onChange({ ...node, to: e.target.value })}
          className="font-mono"
        />
      </Field>
      <Num
        id="t-t"
        label="Ring for (s)"
        value={node.timeout_s}
        min={5}
        max={300}
        onChange={(v) => onChange({ ...node, timeout_s: v })}
      />
      {goTo(
        "on_failure",
        node.on_failure,
        (v) => onChange({ ...node, on_failure: v }),
        "If it isn't answered",
      )}
    </>
  );
}

function HttpForm({
  node,
  onChange,
  goTo,
}: {
  node: HttpNode;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  const [body, setBody] = useState(node.body === undefined ? "" : JSON.stringify(node.body, null, 2));
  const [bodyErr, setBodyErr] = useState<string | null>(null);
  useEffect(() => {
    setBody(node.body === undefined ? "" : JSON.stringify(node.body, null, 2));
  }, [node.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const headers = Object.entries(node.headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  return (
    <>
      <div className="grid grid-cols-[100px_1fr] gap-2">
        <Select
          value={node.method}
          onValueChange={(v) => onChange({ ...node, method: v as HttpNode["method"] })}
          options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))}
        />
        <Input
          value={node.url}
          onChange={(e) => onChange({ ...node, url: e.target.value })}
          className="font-mono"
          aria-label="URL"
          placeholder="https://crm.example.com/api/lookup?phone={{caller_number}}"
        />
      </div>
      <Field
        label="Headers"
        htmlFor="h-h"
        hint="One per line, Name: value. Use a secret reference, never a password."
      >
        <Textarea
          id="h-h"
          defaultValue={headers}
          key={node.id}
          rows={2}
          className="font-mono text-[12.5px]"
          onBlur={(e) =>
            onChange({
              ...node,
              headers: Object.fromEntries(
                e.target.value
                  .split("\n")
                  .map((l) => l.split(/:(.*)/s))
                  .filter((p) => p[0]?.trim() && p[1] !== undefined)
                  .map((p) => [p[0]!.trim(), p[1]!.trim()]),
              ),
            })
          }
        />
      </Field>
      {node.method !== "GET" && node.method !== "DELETE" && (
        <Field label="Body (JSON)" htmlFor="h-b" error={bodyErr ?? undefined}>
          <Textarea
            id="h-b"
            value={body}
            rows={4}
            className="font-mono text-[12.5px]"
            onChange={(e) => setBody(e.target.value)}
            onBlur={() => {
              try {
                onChange({ ...node, body: body.trim() ? JSON.parse(body) : undefined });
                setBodyErr(null);
              } catch {
                setBodyErr("This is not valid JSON.");
              }
            }}
          />
        </Field>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Num
          id="h-t"
          label="Timeout (ms)"
          value={node.timeout_ms}
          min={100}
          max={10000}
          step={100}
          onChange={(v) => onChange({ ...node, timeout_ms: v })}
        />
        <Field label="Save the answer as" htmlFor="h-s" hint="Read as {{name.field}}">
          <Input
            id="h-s"
            value={node.save_as ?? ""}
            onChange={(e) => onChange({ ...node, save_as: e.target.value || undefined })}
            className="font-mono"
          />
        </Field>
      </div>
      {goTo("next", node.next, (v) => onChange({ ...node, next: v }), "On success")}
      {goTo("on_error", node.on_error, (v) => onChange({ ...node, on_error: v }), "If it fails or times out")}
    </>
  );
}

function AgentForm({
  flow,
  node,
  onChange,
  goTo,
}: {
  flow: FlowDef;
  node: AiAgentNode;
  onChange: (n: FlowNode) => void;
  goTo: GoToFn;
}) {
  const [newOutcome, setNewOutcome] = useState("");
  return (
    <>
      <Field label="Agent" htmlFor="a-ag" hint="The AI agent profile (persona, model and tools)">
        <Input
          id="a-ag"
          value={node.agent}
          onChange={(e) => onChange({ ...node, agent: e.target.value })}
          className="font-mono"
        />
      </Field>
      <Field label="Instructions for this call" htmlFor="a-in">
        <Textarea
          id="a-in"
          value={node.instructions ?? ""}
          rows={3}
          onChange={(e) => onChange({ ...node, instructions: e.target.value || undefined })}
          placeholder="Answer questions about opening hours and orders. Offer a person if the caller asks."
        />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Language">
          <Select
            value={node.language ?? "caller"}
            onValueChange={(v) => onChange({ ...node, language: v })}
            options={[
              { value: "caller", label: "Caller's" },
              ...flow.languages.map((l) => ({ value: l, label: langLabel(l) })),
            ]}
          />
        </Field>
        <Num
          id="a-mt"
          label="Max turns"
          value={node.max_turns}
          min={1}
          max={100}
          onChange={(v) => onChange({ ...node, max_turns: v })}
        />
        <Num
          id="a-to"
          label="Max time (s)"
          value={node.timeout_s}
          min={10}
          max={1800}
          onChange={(v) => onChange({ ...node, timeout_s: v })}
        />
      </div>
      <div className="space-y-2">
        <div className="text-[13px] font-medium">Outcomes</div>
        {Object.entries(node.outcomes).map(([k, t]) => (
          <div key={k} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              {goTo(
                `outcome:${k}`,
                t,
                (v) => onChange({ ...node, outcomes: { ...node.outcomes, [k]: v } }),
                `When "${k}"`,
              )}
            </div>
            {Object.keys(node.outcomes).length > 1 && (
              <Button
                size="iconSm"
                variant="ghost"
                aria-label={`Remove outcome ${k}`}
                onClick={() => {
                  const o = { ...node.outcomes };
                  delete o[k];
                  onChange({ ...node, outcomes: o });
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
        ))}
        <div className="flex gap-2">
          <Input
            value={newOutcome}
            onChange={(e) => setNewOutcome(e.target.value.replace(/[^a-z0-9_]/gi, "_").toLowerCase())}
            placeholder="e.g. wants_person"
            className="font-mono"
            aria-label="New outcome"
          />
          <Button
            size="md"
            variant="subtle"
            disabled={!newOutcome || newOutcome in node.outcomes}
            onClick={() => {
              onChange({ ...node, outcomes: { ...node.outcomes, [newOutcome]: "" } });
              setNewOutcome("");
            }}
          >
            Add
          </Button>
        </div>
      </div>
      {goTo("on_error", node.on_error, (v) => onChange({ ...node, on_error: v }), "If it fails")}
    </>
  );
}

/** Small helper for the editor: a new step of `type` placed after `from`. */
export function createStep(flow: FlowDef, type: NodeType): FlowNode {
  return newNode(type, flow.nodes, flow.default_language);
}
