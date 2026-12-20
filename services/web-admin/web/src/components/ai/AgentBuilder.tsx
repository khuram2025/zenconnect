import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, PhoneCall, Rocket } from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { AGENT_ID, idFromName, topicsFromText, useRegistryActions, type AgentDefinition } from "@/lib/aiAgentRegistry";
import { gateOf, useEvalActions, useEvalRuns } from "@/lib/aiPlatform";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { StatusPill } from "@/components/ds";
import { RunSummary } from "@/components/ai/EvalPanel";
import { cn } from "@/lib/cn";

/**
 * "New AI agent" builder (build plan P2-02): five steps, role and languages, knowledge, actions, guardrails and
 * hand-over, test. The last step creates the draft with Arabic and English starter evaluation cases (P2-18),
 * shows the evaluation as it runs, offers a test call and publishes. Publishing needs a hand-over queue (the
 * server refuses without one, and the button says so).
 */

export const STEPS = ["Role and languages", "Knowledge", "Actions", "Guardrails and hand-over", "Test"] as const;

interface QueueOption { name: string; display_name: string; number: string | null }
interface ActionInfo { name: string; description: string; input_schema?: Record<string, unknown>; kind?: string; risk?: string }

const KNOWLEDGE_TOOL = {
  name: "search_knowledge",
  description: "Search the company knowledge base (policies, opening hours, how-tos) before answering such questions.",
  parameters: { type: "object", properties: { query: { type: "string" }, lang: { enum: ["en", "ar"] } }, required: ["query"] },
  executor: { type: "knowledge", limit: 3 },
};

const LANGS = [{ code: "en", label: "English" }, { code: "ar", label: "Arabic" }];
const DEFAULT_GREETING: Record<string, (n: string) => string> = {
  en: (n) => `Hello, this is ${n}, the virtual assistant. How can I help you?`,
  ar: (n) => `مرحباً، معك ${n}، المساعد الافتراضي. كيف يمكنني مساعدتك؟`,
};
const DEFAULT_DISCLOSURE: Record<string, string> = {
  en: "You are talking to an AI assistant. Say 'agent' at any time to reach a person.",
  ar: "أنت تتحدث مع مساعد ذكي. قل 'موظف' في أي وقت للتحدث مع شخص.",
};

export interface BuilderState {
  name: string; agentId: string; idTouched: boolean; role: string; languages: string[]; defaultLanguage: string;
  greeting: Record<string, string>; useKnowledge: boolean; facts: string; tools: string[]; queue: string; topics: string;
  onRequest: boolean; maxTurns: number; survey: boolean;
}

/** The definition the builder saves (pure, for tests). */
export function definitionFrom(s: BuilderState, actions: ActionInfo[]): AgentDefinition {
  const instructions = [s.role.trim(), s.facts.trim() ? `Facts to rely on:\n${s.facts.trim()}` : ""].filter(Boolean).join("\n\n");
  const tools: Array<Record<string, unknown> & { name: string; description: string }> = [];
  if (s.useKnowledge) tools.push(KNOWLEDGE_TOOL);
  for (const name of s.tools) {
    const a = actions.find((x) => x.name === name);
    if (a) tools.push({ name: a.name, description: a.description.slice(0, 500), parameters: a.input_schema ?? { type: "object" }, executor: { type: "integration" } });
  }
  const greeting = Object.fromEntries(s.languages.map((l) => [l, (s.greeting[l] ?? "").trim() || DEFAULT_GREETING[l]?.(s.name.trim()) || s.name.trim()]));
  const topics = topicsFromText(s.topics);
  return {
    name: s.name.trim(),
    profile: "appliance",
    instructions,
    languages: s.languages,
    default_language: s.languages.includes(s.defaultLanguage) ? s.defaultLanguage : s.languages[0]!,
    greeting,
    disclosure: Object.fromEntries(s.languages.filter((l) => DEFAULT_DISCLOSURE[l]).map((l) => [l, DEFAULT_DISCLOSURE[l]!])),
    ...(tools.length ? { tools } : {}),
    handoff: { ...(s.queue ? { queue: s.queue } : {}), on_caller_request: s.onRequest, ...(topics.length ? { topics } : {}) },
    max_turns: s.maxTurns,
    ...(s.survey ? { survey: { enabled: true } } : {}),
  };
}

/** What is missing to leave a step ("" = nothing). */
export function stepProblem(step: number, s: BuilderState): string {
  if (step === 0) {
    if (!s.name.trim()) return "Give the agent a name";
    if (!AGENT_ID.test(s.agentId)) return "The agent id needs 2-40 lower-case letters, digits, - and _, starting with a letter";
    if (!s.languages.length) return "Choose at least one language";
    if (!s.role.trim()) return "Say what the agent is for";
  }
  return "";
}

function useQueues(tid: string) {
  return useQuery({
    queryKey: ["acd", tid, "queues"],
    queryFn: () => svc<{ items: QueueOption[] }>("acd", `tenants/${tid}/queues?limit=200`),
    retry: false,
    staleTime: 60_000,
  });
}

function useActions(tid: string) {
  return useQuery({
    queryKey: ["integrations", tid, "tools"],
    queryFn: () => svc<{ items: ActionInfo[] }>("integrations", `tenants/${tid}/tools`),
    retry: false,
    staleTime: 60_000,
  });
}

export function AgentBuilder({ tid, onClose, onOpen, onTest }: {
  tid: string; onClose: () => void; onOpen: (aid: string) => void; onTest: (aid: string, name: string) => void;
}) {
  const started = useRef(Date.now());
  const [step, setStep] = useState(0);
  const [s, setS] = useState<BuilderState>({
    name: "", agentId: "", idTouched: false, role: "", languages: ["en", "ar"], defaultLanguage: "ar", greeting: {},
    useKnowledge: true, facts: "", tools: [], queue: "", topics: "", onRequest: true, maxTurns: 30, survey: true,
  });
  const set = (p: Partial<BuilderState>) => setS((x) => ({ ...x, ...p }));
  const agentId = s.idTouched ? s.agentId : idFromName(s.name);
  const state = { ...s, agentId };
  const queues = useQueues(tid);
  const actions = useActions(tid);
  const { create, publish } = useRegistryActions(tid);
  const [created, setCreated] = useState<string | null>(null);
  const evals = useEvalActions(tid, created ?? agentId);
  const def = useMemo(() => definitionFrom(state, actions.data?.items ?? []), [state, actions.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const problem = stepProblem(step, state);
  const err = [create.error, publish.error].find((e) => e instanceof ApiError) as ApiError | undefined;
  const minutes = () => {
    const sec = Math.round((Date.now() - started.current) / 1000);
    return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
  };

  const createDraft = () => create.mutate(
    { agent_id: agentId, definition: def, note: `Built with the agent builder in ${minutes()}` },
    { onSuccess: () => { setCreated(agentId); evals.starter.mutate(); } },
  );

  const footer = (
    <>
      {step > 0 && !created && <Button variant="secondary" onClick={() => setStep(step - 1)}><ChevronLeft className="h-4 w-4" />Back</Button>}
      <span className="flex-1" />
      {step < STEPS.length - 1 && (
        <Button onClick={() => setStep(step + 1)} disabled={!!problem} title={problem || undefined}>Next<ChevronRight className="h-4 w-4" /></Button>
      )}
      {step === STEPS.length - 1 && !created && (
        <Button onClick={createDraft} loading={create.isPending}><Check className="h-4 w-4" />Create and evaluate</Button>
      )}
      {created && <Button variant="secondary" onClick={() => onOpen(created)}>Open the agent</Button>}
    </>
  );

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title="New AI agent"
      description={`Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`} footer={footer}>
      <ol className="mb-5 grid grid-cols-5 gap-1" aria-label="Steps">
        {STEPS.map((label, i) => (
          <li key={label} aria-current={i === step ? "step" : undefined}
            className={cn("rounded-md border px-1.5 py-1 text-center text-[11px] leading-tight",
              i === step ? "border-primary bg-primary/10 font-semibold text-fg" : i < step ? "border-border text-fg" : "border-border text-muted-fg")}>
            <span className="block font-semibold">{i + 1}</span><span className="hidden sm:block">{label}</span>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="na-name" hint="Callers may hear it in the greeting." error={err?.fieldError("definition.name")}>
            <Input id="na-name" value={s.name} onChange={(e) => set({ name: e.target.value })} placeholder="Noor" autoFocus maxLength={80} />
          </Field>
          <Field label="Agent id" htmlFor="na-id" hint="Used in IVR flows and reports. It cannot be changed later."
            error={(agentId && !AGENT_ID.test(agentId) ? "2-40 lower-case letters, digits, - and _, starting with a letter" : undefined) ?? err?.fieldError("agent_id")}>
            <Input id="na-id" value={agentId} onChange={(e) => set({ idTouched: true, agentId: e.target.value })} spellCheck={false} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="What is it for?" htmlFor="na-role" hint="Its job, what it may do, and when it hands over. Callers never hear this text.">
              <Textarea id="na-role" rows={4} value={s.role} onChange={(e) => set({ role: e.target.value })} maxLength={6000}
                placeholder="Answer questions about orders: where an order is, when it arrives, how to return it. Hand over billing disputes." />
            </Field>
          </div>
          <fieldset className="sm:col-span-2">
            <legend className="mb-1.5 text-[13px] font-medium">Languages it speaks</legend>
            <div className="flex flex-wrap gap-4">
              {LANGS.map((l) => (
                <span key={l.code} className="flex items-center gap-2 text-[13px]">
                  <Switch id={`na-lang-${l.code}`} checked={s.languages.includes(l.code)}
                    onCheckedChange={(on) => set({ languages: on ? [...s.languages, l.code] : s.languages.filter((x) => x !== l.code) })} />
                  <label htmlFor={`na-lang-${l.code}`}>{l.label}</label>
                </span>
              ))}
            </div>
          </fieldset>
          {s.languages.length > 1 && (
            <Field label="Starts in" htmlFor="na-default">
              <Select id="na-default" value={s.defaultLanguage} onValueChange={(v) => set({ defaultLanguage: v })}
                options={LANGS.filter((l) => s.languages.includes(l.code)).map((l) => ({ value: l.code, label: l.label }))} />
            </Field>
          )}
          {s.languages.map((l) => (
            <div key={l} className="sm:col-span-2">
              <Field label={`Greeting in ${LANGS.find((x) => x.code === l)?.label ?? l}`} htmlFor={`na-greet-${l}`} hint="Leave empty for the standard greeting.">
                <Input id={`na-greet-${l}`} dir="auto" value={s.greeting[l] ?? ""} maxLength={300}
                  placeholder={DEFAULT_GREETING[l]?.(s.name.trim() || "Noor")} onChange={(e) => set({ greeting: { ...s.greeting, [l]: e.target.value } })} />
              </Field>
            </div>
          ))}
        </div>
      )}

      {step === 1 && (
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <Switch id="na-kb" checked={s.useKnowledge} onCheckedChange={(on) => set({ useKnowledge: on })} />
            <label htmlFor="na-kb" className="text-[13px]">
              <span className="font-medium">Answer from the company knowledge base</span>
              <span className="block text-muted-fg">Before answering about policies, opening hours or how-tos, it searches the knowledge base and answers from what it finds.</span>
            </label>
          </div>
          <Field label="Facts it should know" htmlFor="na-facts" hint="Short facts that are not in the knowledge base, one per line: opening hours, delivery areas, return rules.">
            <Textarea id="na-facts" dir="auto" rows={5} value={s.facts} onChange={(e) => set({ facts: e.target.value })} maxLength={1800} />
          </Field>
        </div>
      )}

      {step === 2 && (
        <div className="space-y-3">
          <p className="text-[13px] text-muted-fg">Actions it may run in your systems. Each one still follows the company's AI permissions: some need the caller to confirm or a supervisor to approve.</p>
          {actions.isLoading && <p className="text-[13px] text-muted-fg">Loading actions</p>}
          {actions.isError && <p className="text-[13px] text-warning dark:text-amber-300">The integrations service did not answer, so no actions can be added now. You can add them later.</p>}
          <ul className="divide-y divide-border rounded-xl border border-border" aria-label="Actions">
            {(actions.data?.items ?? []).map((a) => (
              <li key={a.name} className="flex items-start gap-3 px-3 py-2.5">
                <Switch id={`na-tool-${a.name}`} checked={s.tools.includes(a.name)}
                  onCheckedChange={(on) => set({ tools: on ? [...s.tools, a.name] : s.tools.filter((x) => x !== a.name) })} />
                <label htmlFor={`na-tool-${a.name}`} className="min-w-0 text-[13px]">
                  <span className="font-medium">{a.name.replace(/_/g, " ")}</span>
                  {a.kind && <StatusPill tone={a.kind === "write" ? "warning" : "neutral"} className="ml-2">{a.kind === "write" ? "Changes data" : "Reads only"}</StatusPill>}
                  <span className="block text-muted-fg">{a.description}</span>
                </label>
              </li>
            ))}
            {actions.isSuccess && !actions.data.items.length && <li className="px-3 py-2.5 text-[13px] text-muted-fg">No actions are set up yet.</li>}
          </ul>
        </div>
      )}

      {step === 3 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Hands over to" htmlFor="na-queue"
            hint={s.queue ? "The queue of people who take the call when the AI agent cannot help." : "Needed before it can take calls. Without one it stays a draft."}
            error={err?.fieldError("handoff.queue")}>
            {queues.isError
              ? <Input id="na-queue" value={s.queue} onChange={(e) => set({ queue: e.target.value })} placeholder="Queue name, e.g. support" />
              : <Select id="na-queue" value={s.queue} onValueChange={(v) => set({ queue: v })} placeholder="Choose a queue"
                  options={(queues.data?.items ?? []).map((q) => ({ value: q.name, label: `${q.display_name || q.name}${q.number ? ` (${q.number})` : ""}` }))} />}
          </Field>
          <Field label="Most turns in one call" htmlFor="na-turns" hint="Then it hands over.">
            <Input id="na-turns" type="number" min={4} max={100} value={s.maxTurns}
              onChange={(e) => set({ maxTurns: Math.min(100, Math.max(1, Number(e.target.value) || 1)) })} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Topics that always go to a person" htmlFor="na-topics"
              hint="One per line, in any language, for example legal advice or استشارة قانونية. The company's own list applies as well.">
              <Textarea id="na-topics" dir="auto" rows={3} value={s.topics} onChange={(e) => set({ topics: e.target.value })} />
            </Field>
          </div>
          <div className="flex items-start gap-3 sm:col-span-2">
            <Switch id="na-onreq" checked={s.onRequest} onCheckedChange={(on) => set({ onRequest: on })} />
            <label htmlFor="na-onreq" className="text-[13px]"><span className="font-medium">Hand over when the caller asks for a person</span>
              <span className="block text-muted-fg">Recommended. Callers who say they want a person are never kept with the AI.</span></label>
          </div>
          <div className="flex items-start gap-3 sm:col-span-2">
            <Switch id="na-survey" checked={s.survey} onCheckedChange={(on) => set({ survey: on })} />
            <label htmlFor="na-survey" className="text-[13px]"><span className="font-medium">Ask for a satisfaction score</span>
              <span className="block text-muted-fg">After a call it resolved, it asks for a score from 1 to 5.</span></label>
          </div>
        </div>
      )}

      {step === 4 && <TestStep tid={tid} aid={agentId} def={def} created={created} creating={create.isPending}
        startersBusy={evals.starter.isPending} publishBusy={publish.isPending} published={publish.isSuccess}
        onPublish={() => publish.mutate({ aid: agentId })} onTest={() => onTest(agentId, def.name)} />}

      {err && !err.errors.some((e) => ["definition.name", "agent_id", "handoff.queue"].includes(e.field)) && (
        <p role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger dark:text-red-300">{err.title}{err.detail ? `: ${err.detail}` : ""}</p>
      )}
      {!err && (create.isError || publish.isError) && <p role="alert" className="mt-4 text-[13px] text-danger">{errorText(create.error ?? publish.error)}</p>}
    </Dialog>
  );
}

function TestStep({ tid, aid, def, created, creating, startersBusy, publishBusy, published, onPublish, onTest }: {
  tid: string; aid: string; def: AgentDefinition; created: string | null; creating: boolean; startersBusy: boolean;
  publishBusy: boolean; published: boolean; onPublish: () => void; onTest: () => void;
}) {
  const runs = useEvalRuns(tid, created ? aid : "");
  const gate = gateOf(runs.data, created ? 1 : null);
  const queue = def.handoff?.queue;
  const canPublish = !!created && !!queue && (gate.state === "ok" || gate.state === "none" || gate.state === "unavailable");
  const why = !created ? "Create the agent first" : !queue ? "Choose a hand-over queue in step 4 first"
    : gate.state === "running" || gate.state === "missing" ? "Wait for the evaluation" : gate.state === "regression" ? "The evaluation found a problem" : undefined;
  return (
    <div className="space-y-4">
      <dl className="grid gap-x-4 gap-y-2 text-[13px] sm:grid-cols-2">
        <div><dt className="text-muted-fg">Name and id</dt><dd className="font-medium">{def.name} ({aid})</dd></div>
        <div><dt className="text-muted-fg">Languages</dt><dd className="font-medium">{def.languages.map((l) => LANGS.find((x) => x.code === l)?.label ?? l).join(", ")}, starts in {LANGS.find((x) => x.code === def.default_language)?.label}</dd></div>
        <div><dt className="text-muted-fg">Knowledge and actions</dt><dd className="font-medium">{(def.tools ?? []).map((t) => t.name.replace(/_/g, " ")).join(", ") || "None"}</dd></div>
        <div><dt className="text-muted-fg">Hands over to</dt><dd className={cn("font-medium", !queue && "text-warning dark:text-amber-300")}>{queue ?? "No queue: it stays a draft"}</dd></div>
      </dl>
      {!created && (
        <p className="text-[13px] text-muted-fg">
          Create and evaluate saves it as a draft and adds scripted test calls in each language: a question, each action and each
          hand-over topic. They run at once, and again after every change; a change that solves fewer of them cannot be published.
        </p>
      )}
      {created && (
        <div className="space-y-3 rounded-xl border border-border px-3 py-3" aria-live="polite">
          <p className="text-[13px] font-medium"><Check className="mr-1 inline h-4 w-4 text-success" aria-hidden />Draft created{startersBusy ? ", adding evaluation cases" : ""}.</p>
          {gate.run ? <RunSummary run={gate.run} /> : runs.data?.available === false
            ? <p className="text-[13px] text-muted-fg">Evaluations need the voice agent, which is not installed here.</p>
            : <p className="text-[13px] text-muted-fg" role="status">Starting the evaluation</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={onTest}><PhoneCall className="h-4 w-4" />Test call</Button>
            <Button onClick={onPublish} loading={publishBusy} disabled={!canPublish || published} title={why}>
              <Rocket className="h-4 w-4" />{published ? "Published" : "Publish"}
            </Button>
          </div>
          {why && created && <p className="text-[13px] text-muted-fg">{why}.</p>}
          {published && <p className="text-[13px] text-success dark:text-emerald-300">It takes calls now.</p>}
        </div>
      )}
      {creating && <p className="text-[13px] text-muted-fg" role="status">Creating</p>}
    </div>
  );
}
