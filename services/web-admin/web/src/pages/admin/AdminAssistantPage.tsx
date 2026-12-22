import AssistantOperations, {type Destination} from "./AssistantOperations";
import { useEffect, useRef, useState } from "react";
import { ActionsMenu, TaskForm, NextSteps, WorkflowSteps, sampleTask } from "./AdminGuide";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Copy,
  FileCheck2,
  Loader2,
  Network,
  PhoneCall,
  Plus,
  Scale,
  ShieldCheck,
  Sparkles,
  Users,
  Workflow,
  AlertCircle,
  X,
} from "lucide-react";
import { useMe, useTenantId, tenantPath } from "@/lib/session";
import { post, ApiError, errorText } from "@/lib/api";
import { displayZone } from "@/lib/zone";
import { td, fromServer } from "@/i18n";
import { Button } from "@/components/ui/button";
import "./assistant.css";

type Data = Record<string, unknown>;
type Reply = {
  kind: string;
  resource?: string;
  target?: string;
  choices?: string[];
  workflow?: { resource: string; link: string }[];
  thread?: string;
  title?: string;
  rows?: Data[];
  summary?: string;
  link?: string;
  before?: Data;
  after?: Data;
  id?: string;
  challenge?: string;
  expires?: number;
  warning?: string;
  detail?: string;
  credential?: string;
  credentialKind?: string;
};
// @i18n-keep
const samples = [
  [
    Users,
    "People & phones",
    "List all extensions",
    "Create user Lina Test with email lina@example.com and extension 6123",
  ],
  [
    Network,
    "Departments & groups",
    "List departments",
    "Create ring group Service Desk number 6812 with members 1000 and 1001",
  ],
  [PhoneCall, "Queues", "Show my queues", "Create queue Customer Care number 8075 with 25 seconds ring time"],
  [
    Clock,
    "Business hours",
    "List business hours",
    "Create schedule Summer Hours Sunday to Thursday 08:00 to 16:00 Asia/Riyadh",
  ],
  [
    Workflow,
    "IVR & receptionist",
    "List IVR numbers",
    "Create a digital receptionist called Welcome with key 1 for extension 1001",
  ],
  [Scale, "Call rules & costs", "Show outbound call rules", "Show call costs for the last 30 days"],
] as const;
// @i18n-keep
const quick = ["Active agents", "Registered extensions", "Run a health check", "Show calls today"];
const field = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
function value(v: unknown): string {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (v == null || v === "") return "—";
  if (Array.isArray(v))
    return v.map(value).join(v.some((x) => typeof x === "object") ? "\n" : ", ") || "None";
  if (typeof v === "object")
    return Object.entries(v)
      .map(([k, x]) => field(k) + " " + value(x))
      .join(" · ");
  return String(v);
}
function Results({ rows }: { rows: Data[] }) {
  const [n, setN] = useState(12);
  if (!rows.length) return null;
  const keys = [...new Set(rows.flatMap((x) => Object.keys(x)))];
  return (
    <>
      <div className="aa-table">
        <table>
          <thead>
            <tr>
              {keys.map((k) => (
                <th key={k}>{field(k)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, n).map((x, i) => (
              <tr key={i}>
                {keys.map((k) => (
                  <td key={k} dir="auto">
                    {value(x[k])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {n < rows.length && (
        <button className="aa-link" onClick={() => setN(n + 25)}>
          Show more · {rows.length - n} remaining
        </button>
      )}
    </>
  );
}
function Settings({ data, title }: { data: Data; title: string }) {
  return (
    <div className="aa-state">
      <h4>{title}</h4>
      {Object.entries(data).map(([k, v]) => (
        <div key={k}>
          <span>{field(k)}</span>
          <strong dir="auto">{value(v)}</strong>
        </div>
      ))}
    </div>
  );
}
function Secret({ res }: { res: Reply }) {
  const [visible, setVisible] = useState(false),
    [copied, setCopied] = useState(false);
  return (
    <div className="aa-secret">
      <b>{res.credentialKind} password · available once</b>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          readOnly
          aria-label="Generated password"
          type={visible ? "text" : "password"}
          value={res.credential}
          className="min-w-0 flex-1 rounded-md border border-border bg-card p-2 font-mono"
        />
        <Button size="sm" variant="secondary" onClick={() => setVisible((x) => !x)}>
          {visible ? "Hide" : "Reveal"}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            navigator.clipboard
              .writeText(res.credential!)
              .then(() => setCopied(true))
              .catch(() => setVisible(true))
          }
        >
          <Copy size={14} />
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}
function Review({
  res,
  decide,
  busy,
}: {
  res: Reply;
  decide: (yes: boolean, challenge: string) => void;
  busy: boolean;
}) {
  const [s, setS] = useState(""),
    [now, setNow] = useState(Date.now());
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(i);
  }, []);
  const left = Math.max(0, Math.ceil(((res.expires ?? 0) - now) / 1000));
  return (
    <>
      <div className="aa-stategrid">
        {res.before && Object.keys(res.before).length > 0 && (
          <Settings title="Current settings" data={res.before} />
        )}
        <Settings title="Proposed values" data={res.after ?? {}} />
      </div>
      <p className="mt-3 text-sm text-muted-fg">{fromServer(res.warning)}</p>
      {left > 0 && res.challenge && (
        <label className="mt-3 block text-sm">
          Type <b dir="auto">{res.challenge}</b> to confirm the target
          <input
            className="mt-1 block w-full rounded-lg border border-border bg-card px-3 py-2"
            value={s}
            autoComplete="off"
            onChange={(e) => setS(e.target.value)}
          />
        </label>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          disabled={busy || !left || (!!res.challenge && s !== res.challenge)}
          variant={res.title?.startsWith("Delete") ? "danger" : "primary"}
          onClick={() => decide(true, s)}
        >
          <Check size={16} />
          Confirm change
        </Button>
        <Button disabled={busy} variant="secondary" onClick={() => decide(false, "")}>
          Cancel
        </Button>
        <span className="ml-auto text-xs tabular-nums text-muted-fg">
          {left
            ? "Expires in " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0")
            : "Expired · request a new review"}
        </span>
      </div>
    </>
  );
}
export function AdminAssistantPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  if (!me?.user.roles.includes("tenant_admin") || me.user.tenant_id !== tid)
    return <div className="p-8">Company administrator access required.</div>;
  return (
    <Workspace
      key={tid + me.user.id}
      tid={tid}
      company={me.tenants.find((t) => t.id === tid)?.name ?? "Company"}
    />
  );
}
export function Workspace({
  tid,
  company,
  page,
  docked,
  onClose,
  onOpen,
  nav=[],
}: {
  nav?:Destination[];
  tid: string;
  company: string;
  page?: string;
  docked?: boolean;
  onClose?: () => void;
  onOpen?: () => void;
}) {
  const [manage,setManage]=useState<string>();
  const [task, setTask] = useState<[string, string, string]>();
  const [log, setLog] = useState<Reply[]>([]),
    [text, setText] = useState(""),
    [thread, setThread] = useState<string>(),
    [busy, setBusy] = useState(false);
  const [examples, setExamples] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null),
    last = useRef<HTMLDivElement>(null),
    qc = useQueryClient();
  const base = "/tenants/" + tid + "/assistant/";
  const active = log.at(-1)?.kind === "review" ? log.at(-1) : undefined;
  useEffect(() => {
    if (log.length) {
      const node = last.current;
      if (node) requestAnimationFrame(() => node.scrollIntoView({ block: "start" }));
    }
  }, [log.length, busy, docked]);
  const start = (v: string) => {
    setExamples(false);
    setTask(undefined);
    setText(v);
    requestAnimationFrame(() => box.current?.focus());
  };
  const send = async (input?: string) => {
    const m = (input ?? text).trim();
    if (!m || busy || active) return;
    setBusy(true);
    setTask(undefined);
    setText("");
    setExamples(false);
    const secret =
      /pass(?:word|code|phrase)|\bpin\b|bearer\s|secret|api[_ -]?key|sk-[a-z0-9_-]{8}|private key|token\b|كلمة\s*(?:ال)?(?:سر|مرور)|رمز الدخول/i.test(
        m,
      );
    if (secret) {
      setLog((l) => [
        ...l,
        {
          kind: "clarify",
          title: "Keep passwords, keys and tokens out of chat. Use the security settings instead.",
        },
      ]);
      setBusy(false);
      return;
    }
    setLog((l) => [...l, { kind: "you", title: m }]);
    try {
      const r = await post<Reply>(base + "message", { message: m, thread, page, time_zone: displayZone() });
      if (r.thread) setThread(r.thread);
      setLog((l) => [...l, r]);
    } catch (e) {
      if (e instanceof ApiError && /conversation has expired/.test(String(e.problem?.detail))) setThread(undefined);
      setLog((l) => [
        ...l,
        {
          kind: "clarify",
          title: e instanceof ApiError ? errorText(e) : "The request failed. No changes were submitted.",
        },
      ]);
    } finally {
      setBusy(false);
    }
  };
  const decide = async (yes: boolean, challenge: string) => {
    if (busy || !active) return;
    setBusy(true);
    let result: Reply;
    try {
      result = await post<Reply>(base + "review", {
        id: active.id,
        decision: yes ? "confirm" : "cancel",
        challenge,
      });
    } catch (e) {
      result = {
        kind: e instanceof ApiError && e.status < 500 ? "clarify" : "unverified",
        title:
          e instanceof ApiError
            ? errorText(e)
            : "Connection lost. Check the current settings before retrying.",
      };
    }
    if (yes) void qc.invalidateQueries();
    setLog((l) => [...l.slice(0, -1), { ...active, kind: "archived" }, result]);
    setBusy(false);
  };
  const reset = () => {
    setTask(undefined);
    setLog([]);
    setExamples(false);
    setText("");
    setThread(undefined);
    box.current?.focus();
  };
  return (
    <section className="aa">
      <header className="aa-head">
        <div className="flex items-center gap-3">
          <div className="aa-icon">
            <Sparkles size={21} />
          </div>
          <div>
            <h1>Admin assistant</h1>
            <p>
              {company} <span>·</span> Company administrator
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {docked && (
            <Link
              className="rounded-lg p-1 hover:bg-muted"
              aria-label="Expand assistant"
              to={tenantPath(tid, "assistant")}
            >
              <ArrowUpRight size={17} />
            </Link>
          )}
          <Button variant="secondary" size="sm" disabled={busy || !!active} onClick={reset}>
            <Plus size={15} />
            New chat
          </Button>
          {docked && (
            <button
              onClick={onClose}
              aria-label="Minimize assistant"
              className="rounded-lg p-1 hover:bg-muted"
            >
              <X size={17} />
            </button>
          )}
        </div>
      </header>
      <main className="aa-main">
        {!log.length && (
          <div className="aa-greeting">
            <span className="aa-eyebrow">
              <ShieldCheck size={15} /> {company} workspace
            </span>
            <h2>What would you like to manage?</h2>
            <p>Ask in English or Arabic. Review every change before it takes effect.</p>
          </div>
        )}
        {!log.length && !docked && (
          <div className="aa-grid">
            {samples.map(([Icon, title, q, change]) => (
              <article key={title}>
                <h3>
                  <Icon size={17} />
                  {td(title)}
                </h3>
                {[q, change].map((s, i) => (
                  <button
                    key={s}
                    onClick={() => (i === 1 && sampleTask(title) ? setTask(sampleTask(title)) : void send(s))}
                  >
                    <span>
                      {i === 0
                        ? td(s)
                        : (
                            {
                              "People & phones": "Create a user",
                              "Departments & groups": "Create a ring group",
                              Queues: "Create a queue",
                              "Business hours": "Set weekly hours",
                              "IVR & receptionist": "Draft a menu",
                              "Call rules & costs": "Review costs",
                            } as Record<string, string>
                          )[title]}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                ))}
              </article>
            ))}
          </div>
        )}
        {!log.length && (
          <div className="aa-chips aa-quick">
            {quick.map((s) => (
              <button key={s} disabled={busy} onClick={() => void send(s)}>
                {td(s)}
              </button>
            ))}
          </div>
        )}
        <div aria-live="polite">
          {log.map((m, i) => {
            const isQuestion = m.kind === "you",
              ok = m.kind === "verified",
              review = m.kind === "review",
              warn = m.kind === "unverified" || m.kind === "clarify",
              old = m.kind === "archived";
            if (isQuestion)
              return (
                <div key={i} className="aa-you">
                  <div dir="auto">{td(m.title)}</div>
                </div>
              );
            if (old)
              return (
                <details className="aa-card mb-3" key={i}>
                  <summary className="cursor-pointer text-sm font-medium">
                    Reviewed proposal · {fromServer(m.title)}
                  </summary>
                  <div className="aa-stategrid">
                    {m.before && Object.keys(m.before).length > 0 && (
                      <Settings title="Previous values" data={m.before} />
                    )}
                    <Settings title="Proposed values" data={m.after ?? {}} />
                  </div>
                </details>
              );
            return (
              <div
                ref={i === log.length - 1 ? last : undefined}
                className={"aa-card " + (review ? "aa-review" : ok ? "aa-done" : "")}
                key={i}
              >
                <div className="aa-eyebrow">
                  {warn ? (
                    <AlertCircle size={15} />
                  ) : ok ? (
                    <ShieldCheck size={15} />
                  ) : review ? (
                    <FileCheck2 size={15} />
                  ) : (
                    <Sparkles size={15} />
                  )}
                  {review
                    ? "Awaiting approval"
                    : ok
                      ? "Applied and verified"
                      : m.kind === "unverified"
                        ? "Outcome unverified"
                        : m.kind === "cancelled"
                          ? "Cancelled · no changes"
                          : warn
                            ? "Needs attention"
                            : m.kind === "guide"
                              ? "Guidance · no changes"
                              : "Live ZCC data"}
                </div>
                {m.title && <h3 dir="auto">{fromServer(m.title)}</h3>}
                {m.summary && <p className="text-sm text-muted-fg">{fromServer(m.summary)}</p>}
                {m.detail && <p className="mt-2 text-sm">{m.detail}</p>}
                {m.rows && <Results rows={m.rows} />}
                {review && <Review res={m} busy={busy} decide={decide} />}
                {m.credential && <Secret res={m} />}
                {m.workflow && (
                  <WorkflowSteps
                    workflow={m.workflow}
                    tid={tid}
                    onOpen={onOpen}
                    actions={
                      !busy && !active
                        ? {
                            start,
                            send,
                            open: (t) => {
                              setTask(t);
                              setExamples(false);
                            },
                          }
                        : undefined
                    }
                  />
                )}
                {!review && !m.workflow && (
                  <NextSteps
                    tid={tid}
                    r={m.resource ?? ""}
                    target={m.target}
                    guide={m.kind === "guide" || warn}
                    choices={m.choices}
                    link={m.link}
                    onOpen={onOpen}
                    actions={
                      !busy && !active && i === log.length - 1
                        ? {
                            start,
                            send,
                            open: (t) => {
                              setTask(t);
                              setExamples(false);
                            },
                          }
                        : undefined
                    }
                  />
                )}
                {i===log.length-1&&!active&&!busy&&["ivr","trunk","receptionist"].includes(m.resource??"")&&<button className="aa-link" onClick={()=>setManage(m.resource==="trunk"?"trunk":"ivr")}>{m.resource==="trunk"?"Open secure trunk settings":"Choose a flow to inspect, test or edit"}</button>}
                {warn && i === log.length - 1 && log[i - 1]?.kind === "you" && (
                  <button className="aa-link" onClick={() => start(log[i - 1]?.title ?? "")}>
                    Edit request
                  </button>
                )}
              </div>
            );
          })}
          {busy && (
            <div role="status" className="my-4 flex items-center gap-2 text-sm text-muted-fg">
              <Loader2 className="animate-spin" size={16} />
              {active ? "Checking your review…" : "Checking your request against ZCC…"}
            </div>
          )}
        </div>
      </main>
      {manage!==undefined && <AssistantOperations initial={manage} send={send} tid={tid} nav={nav} onOpen={onOpen} close={()=>setManage(undefined)}/>}
      <footer>
        {examples && (
          <ActionsMenu
            close={() => setExamples(false)}
            open={(t) => {
              setTask(t);
              setExamples(false);
            }}
            send={send}
          />
        )}
        {task && <TaskForm key={task[1]} task={task} send={send} close={() => setTask(undefined)} />}
        <div className="aa-compose">
          <textarea
            aria-label="Message admin assistant"
            dir="auto"
            disabled={busy || !!active}
            value={text}
            ref={box}
            rows={2}
            maxLength={1200}
            placeholder={
              active
                ? "Confirm or cancel the pending review above."
                : "Ask about your company or describe a change…"
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="flex items-center gap-3">
            <button
              disabled={!!active || busy}
              className="aa-example"
              onClick={() => {
                setTask(undefined);
                setExamples(!examples);
              }}
            >
              {examples ? <X size={14} /> : <Plus size={14} />}
              Actions
            </button>
            <button className="aa-example" disabled={!!active||busy} onClick={()=>{setTask(undefined);setExamples(false);setManage("")}}>Manage</button>
            <span className="aa-model">DeepSeek V4.1 Flash · 1214</span>
            <button
              className="aa-send"
              disabled={!text.trim() || busy || !!active}
              aria-label="Send message"
              onClick={() => void send()}
            >
              <ArrowUp size={19} />
            </button>
          </div>
        </div>
        <p className="aa-note">
          AI requests use OpenRouter. Keep secrets out of chat. New chat clears this conversation.
        </p>
      </footer>
    </section>
  );
}
