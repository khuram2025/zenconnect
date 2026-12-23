import { useState } from "react";
import { helpFor, taskById } from "@/help/content";
import { ChevronRight, Search, X } from "lucide-react";
import { Link } from "react-router-dom";
import { tenantPath } from "@/lib/session";
import { td } from "@/i18n";

type Template = [string, string, string];
// The assistant reads these requests in English, so they are only translated where they are shown.
// @i18n-keep
const tasks: Template[] = [
  ["user", "Create a user", "Create user {Full name} with email {Email} and extension {New extension}"],
  ["extension", "Create an extension", "Create extension {New extension} named {Display name}"],
  ["extension", "Change extension ring time", "Set extension {Extension} ring time to {Seconds} seconds"],
  [
    "extension",
    "Configure call forwarding",
    "Set extension {Extension} {no answer|busy|offline} to {queue|extension|voicemail} {Destination number}",
  ],
  [
    "extension",
    "Call waiting or voicemail",
    "{Enable|Disable} {call waiting|voicemail} on extension {Extension}",
  ],
  ["user", "Rename a user", "Rename user {Extension} to {New name}"],
  ["user", "Change account access", "{Disable|Enable} user {Extension}"],
  [
    "device",
    "Provision a desk phone",
    "Create desk phone model {Model ID} MAC {MAC address} for extension {Extension}",
  ],
  ["agent", "Create a queue agent", "Create agent for extension {Extension} named {Display name}"],
  ["agent", "Change agent capacity", "Set agent {Extension} {chat|email|whatsapp} capacity to {Capacity}"],
  ["skill", "Create a skill", "Create skill {Skill name}"],
  ["department", "Create a department", "Create department {Department name}"],
  ["department", "Assign business hours", "Set department {Department} schedule to {Schedule}"],
  [
    "group",
    "Create a ring group",
    "Create ring group {Group name} number {Number} with members {Member extensions}",
  ],
  [
    "queue",
    "Create a queue",
    "Create queue {Queue name} number {80xx number} with {Seconds} seconds ring time",
  ],
  ["queue", "Add a member", "Add extension {Extension} to {queue|ring group|department} {Number or name}"],
  [
    "queue",
    "Remove a member",
    "Remove extension {Extension} from {queue|ring group|department} {Number or name}",
  ],
  [
    "queue",
    "Set a queue timer",
    "Set queue {Queue number} {ring time|wait time|wrap up|sla|short abandon} to {Seconds} seconds",
  ],
  [
    "queue",
    "Set routing strategy",
    "Set queue {Queue number} strategy to {ring all|round robin|hunt|longest idle|most skilled|fewest answered}",
  ],
  [
    "queue",
    "Route overflow",
    "Set queue {Queue number} overflow to {extension|voicemail} {Destination number}",
  ],
  ["schedule", "Change business hours", "Set schedule {Schedule} {close|open} to {Time}"],
  [
    "schedule",
    "Create weekly hours",
    "Create schedule {Schedule name} {Days} from {Opening time} to {Closing time} timezone {Timezone}",
  ],
  ["schedule", "Add a holiday", "Add holiday {Holiday name} on {Date} to schedule {Schedule}"],
  [
    "receptionist",
    "Draft a digital receptionist",
    "Create digital receptionist named {Name} with key {Key} for {extension|queue} {Destination number}",
  ],
  ["ivr","Inspect IVR steps and paths","Show IVR {IVR} steps"],
  ["ivr","Run all IVR tests","Test IVR {IVR}"],
  ["ivr","Simulate IVR keypad and hours","Simulate IVR {IVR} keys {Digits separated by spaces} {open|closed|holiday}"],
  ["ivr","Change IVR timeout","Set IVR {IVR} step {Step ID} timeout to {Seconds} seconds"],
  ["ivr","Set keypad attempts","Set IVR {IVR} step {Step ID} attempts to {Attempts}"],
  ["ivr","Connect IVR keypad to step","Set IVR {IVR} step {Step ID} key {Key} to step {Target step ID}"],
  ["ivr","Route hours and fallback branches","Set IVR {IVR} step {Step ID} {open|closed|holiday|otherwise|silence|invalid input|failure|next} to step {Target step ID}"],
  ["ivr","Change IVR destination","Set IVR {IVR} step {Step ID} destination to {queue|extension|voicemail} {Destination number}"],
  ["ivr","Edit bilingual text prompt","Set IVR {IVR} step {Step ID} {English|Arabic} prompt to {Prompt text}"],
  ["user","Assign a team role","Add {supervisor|quality|auditor|agent} role to user {Extension}"],
  ["user","Remove a team role","Remove {supervisor|quality|auditor|agent} role from user {Extension}"],
  ["trunk","Create a disabled IP trunk","Create IP trunk {Name} at {Host} port {Port} transport {TLS|TCP|UDP}"],
  ["trunk","Control trunk capacity","Set trunk {Trunk} {max channels|max inbound|max outbound|calls per second|max call seconds|registration seconds} to {Limit}"],
  ["trunk","Set SIP carrier options","Set trunk {Trunk} {transport|port|codecs|dtmf|srtp|identity header|inbound networks|outbound prefix|caller id} to {New value}"],
  ["trunk","Control call directions","Set trunk {Trunk} {allow inbound|allow outbound} to {on|off}"],
  ["trunk","Activate or suspend trunk","{Enable|Disable} trunk {Trunk}"],
  ["ivr", "Edit a menu key", "Change IVR {IVR} key {Key} to {extension|queue} {Destination number}"],
  ["ivr_number", "Link an IVR number", "Create IVR number {Number} for flow {Flow name}"],
  ["ivr", "Publish a reviewed version", "Publish IVR {IVR} version {Version}"],
  [
    "did",
    "Stage a DID",
    "Create DID {International number} on trunk {Trunk} to {extension|queue|voicemail} {Destination number}",
  ],
  [
    "inbound",
    "Stage an inbound rule",
    "Create inbound rule {Name} for DID {International number} to {extension|queue|voicemail} {Destination number}",
  ],
  [
    "outbound",
    "Stage an outbound rule",
    "Create outbound rule {Name} for prefix {Prefix} using trunk {Trunk}",
  ],
  ["tariff", "Create a rate table", "Create rate table {Table name} in {Currency}"],
  ["rate", "Add a price", "Create rate for table {Table name} prefix {Prefix} at {Price} per minute"],
  ["cost", "Simulate a call", "Simulate cost from extension {Extension} to number {International number}"],
  ["mailbox", "Mailbox storage limit", "Set company voicemail mailbox limit to {Limit} MB"],
  ["channel", "Change a messaging channel", "{Disable|Enable} channel {Channel name}"],
];
// @i18n-keep
const reads: Record<string, string[]> = {
  "Live operations": [
    "Active agents",
    "Available agents",
    "Registered extensions",
    "Active calls",
    "Queue performance",
    "Run a health check",
  ],
  "People & access": [
    "Show users",
    "Disabled users",
    "List extensions",
    "Unassigned extensions",
    "Show agents",
    "Show skills",
    "Show desk phones",
    "List phone models",
  ],
  "Teams & routing": [
    "Show queues",
    "Show departments",
    "Show ring groups",
    "List business hours",
    "List IVR numbers",
    "List IVRs",
    "Show digital receptionists",
    "Show trunks",
    "Show DIDs",
    "Show inbound rules",
    "Show outbound rules",
  ],
  "Reports & services": [
    "Show call costs today",
    "Show calls yesterday",
    "List rate tables",
    "Show campaigns",
    "Show AI agents",
    "Recording settings",
    "Dial codes",
    "Voicemail policy",
    "Messaging channels",
    "Audit log",
  ],
};
const labels: Record<string, string> = {
  "Digits separated by spaces":"2 1 or - 1 for silence then 1",
  Time: "16:00 or 4 pm",
  Days: "Sunday to Thursday",
  Timezone: "Asia/Riyadh",
  "Member extensions": "1001, 1002",
  Currency: "SAR",
  "Opening time": "08:00",
  "Closing time": "17:00",
  Date: "YYYY-MM-DD",
  "Skill name": "lang_ar",
  Prefix: "+966",
};
export type Actions = { start: (v: string) => void; send: (v: string) => void; open: (v: Template) => void };
export function ActionsMenu({
  send,
  open,
  close,
}: {
  send: Actions["send"];
  open: Actions["open"];
  close: () => void;
}) {
  const [search, set] = useState("");
  const match = (v: string) => `${v} ${td(v)}`.toLowerCase().includes(search.toLowerCase());
  const listed = tasks.filter((t) => match(t.join(" ")) || match(t[1]));
  return (
    <div className="aa-tools">
      <div className="flex items-center gap-2">
        <Search size={16} />
        <input
          autoFocus
          className="min-w-0 flex-1 bg-transparent p-1 text-sm"
          value={search}
          placeholder="Find an action or report"
          aria-label="Find an action or report"
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
          }}
        />
        <button aria-label="Close actions" onClick={close}>
          <X size={16} />
        </button>
      </div>
      {Object.entries(reads).map(
        ([k, v]) =>
          v.some(match) && (
            <div key={k}>
              <h4>{td(k)}</h4>
              <div className="aa-chips">
                {v.filter(match).map((x) => (
                  <button key={x} onClick={() => send(x)}>
                    {td(x)}
                  </button>
                ))}
              </div>
            </div>
          ),
      )}
      {!!listed.length && <h4>Guided tasks</h4>}
      <div className="aa-tasks">
        {listed.map((t) => (
          <button key={t[1]} onClick={() => open(t)}>
            {td(t[1])}
            <ChevronRight size={14} />
          </button>
        ))}
      </div>
      {!listed.length && !Object.values(reads).flat().some(match) && (
        <p className="mt-3 text-sm">Try a shorter search or describe your request in chat.</p>
      )}
    </div>
  );
}
export function TaskForm({
  task,
  send,
  close,
}: {
  task: Template;
  send: Actions["send"];
  close: () => void;
}) {
  const [, title, template] = task;
  const [fields, set] = useState<Record<string, string>>({});
  const replace = (name: string, s: string) => set((v) => ({ ...v, [name]: s }));
  const draft = template.replace(/\{([^}]+)\}/g, (_, name) => fields[name]?.trim() || "…");
  return (
    <form
      className="aa-tools"
      onSubmit={(e) => {
        e.preventDefault();
        if (!draft.includes("…")) send(draft);
      }}
    >
      <div className="flex items-center justify-between">
        <b>{td(title)}</b>
        <button type="button" aria-label="Close form" onClick={close}>
          <X size={16} />
        </button>
      </div>
      <div className="aa-tasks">
        {[...template.matchAll(/\{([^}]+)\}/g)].map(([, name = ""]) => {
          const opts = name.split("|");
          const caption = opts.length > 1 ? (opts[0] === "queue" ? "Target type" : "Choose option") : name;
          return (
            <label key={name}>
              {td(caption)}
              {opts.length > 1 ? (
                <select required value={fields[name] ?? ""} onChange={(e) => replace(name, e.target.value)}>
                  <option value="">Select…</option>
                  {opts.map((o) => (
                    <option key={o} value={o}>{td(o)}</option>
                  ))}
                </select>
              ) : (
                <input
                  required
                  maxLength={120}
                  dir="auto"
                  type={name === "Email" ? "email" : name === "Date" ? "date" : "text"}
                  placeholder={td(labels[name] ?? name)}
                  value={fields[name] ?? ""}
                  onChange={(e) => replace(name, e.target.value)}
                />
              )}
            </label>
          );
        })}
      </div>
      <p dir="ltr" className="my-3 text-sm text-muted-fg">{draft}</p>
      <button
        className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-fg disabled:opacity-50"
        disabled={draft.includes("…")}
      >
        Check request
      </button>
      <p className="mt-2 text-xs text-muted-fg">
        Review the proposed values before confirming. Nothing is saved at this step.
      </p>
    </form>
  );
}
export function NextSteps({
  r,
  target,
  guide,
  link,
  choices,
  actions,
  tid,
  onOpen,
}: {
  r: string;
  target?: string;
  guide: boolean;
  link?: string;
  choices?: string[];
  actions?: Actions;
  tid: string;
  onOpen?: () => void;
}) {
  const page = helpFor(link?.split("?")[0] ?? "");
  // @i18n-keep
  const prompts: Record<string, string[]> = {
    help: ["Show company overview", "Run a health check"],
    agent: ["Active agents", "Registered extensions"],
    staffing: ["Available agents", "Offline agents", "Registered extensions"],
    queue: target
      ? ["Active agents in queue " + target, "Queue performance"]
      : ["Queue performance", "Active agents"],
    schedule: ["List business hours"],
    extension:
      target && /^\d{3,6}$/.test(target)
        ? ["Troubleshoot extension " + target, "Registered extensions"]
        : ["Registered extensions", "Unassigned extensions"],
    phone_check: ["Active agents", "Registered extensions"],
    diagnostics: ["Active agents", "Show trunks", "List IVR numbers"],
    calls: ["Active calls", "Show call costs today"],
    ivr: ["List IVR numbers"],
    user: ["Disabled users"],
    device: ["List phone models"],
    cost: ["Show call costs today", "Show call costs for the last 30 days"],
  };
  const related = tasks
    .filter((t) => t[0] === r || (["department", "group"].includes(r) && /member/.test(t[1])))
    .slice(0, 5);
  return (
    <>
      {guide && page && (
        <div className="aa-instructions">
          <p>{page.summary}</p>
          {page.tasks.map(taskById).map(
            (t) =>
              t && (
                <details key={t.id}>
                  <summary>{t.title}</summary>
                  <ol>
                    {t.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  {t.check && <p>{t.check}</p>}
                </details>
              ),
          )}
        </div>
      )}
      {actions && (
        <div className="aa-chips">
          {(choices ?? prompts[r] ?? []).map((x) => (
            <button key={x} onClick={() => actions.send(x)}>
              {td(x)}
            </button>
          ))}
          {!choices &&
            related.map((t) => (
              <button key={t[1]} onClick={() => actions.open(t)}>
                {td(t[1])}
              </button>
            ))}
        </div>
      )}
      {link && (
        <Link className="aa-link" to={tenantPath(tid, link)} onClick={onOpen}>
          Open {page?.title ?? "settings"} <ChevronRight size={14} />
        </Link>
      )}
    </>
  );
}

// @i18n-keep
const steps: Record<string, [string, string, string]> = {
  setup: [
    "Plan the call center",
    "Check your existing configuration, create users and agents, define hours and queues, then test an IVR before connecting a live number.",
    "Show my company overview",
  ],
  user: [
    "Set up people",
    "Create an account linked to a free extension. Set administrator or supervisor permissions through Users.",
    "List users",
  ],
  extension: [
    "Check extensions",
    "Verify the number, ring time, voicemail and forwarding before changing the route.",
    "List extensions",
  ],
  department: [
    "Organize departments",
    "Add users to their department and select the shared schedule.",
    "Show departments",
  ],
  group: [
    "Set up ring groups",
    "Choose the members and ring strategy. Check that the group number is free.",
    "Show ring groups",
  ],
  schedule: [
    "Define working hours",
    "Check the timezone, workdays and holidays. Shared schedules apply to every route using them.",
    "List business hours",
  ],
  queue: [
    "Prepare the queue",
    "Check assigned agents, live availability, maximum wait and overflow destination.",
    "Show queues",
  ],
  agent: [
    "Verify staffing",
    "Create queue agents for the staff who handle calls. Verify they have signed in and are available.",
    "Active agents",
  ],
  ivr: [
    "Build and test the IVR",
    "Connect each key to a valid queue or extension. Use a Business hours step for open and closed branches. Test both before publishing.",
    "List IVR numbers",
  ],
  receptionist: [
    "Draft the receptionist",
    "Set the menu keys and destinations. Test the draft before publishing an exact version.",
    "Show digital receptionists",
  ],
  trunk: [
    "Connect the carrier",
    "Review the trunk, supported codecs and permitted inbound and outbound traffic. Use Voice & chat for credentials.",
    "List trunks",
  ],
  did: [
    "Route the number",
    "Verify the DID, trunk and destination. Stage the mapping disabled and test the route before activation.",
    "Show DIDs",
  ],
  inbound: [
    "Review inbound routing",
    "Check the destination and business hours for each DID. Verify rule priority before activation.",
    "Show inbound rules",
  ],
  outbound: [
    "Review outbound routing",
    "Check prefixes, restrictions, trunk selection and call rates. Simulate a number before activation.",
    "Show outbound rules",
  ],
  recording: [
    "Verify recording and AI",
    "Check the recording policy, included directions and analysis mode. Review the rules for individual extensions.",
    "Recording settings",
  ],
  campaign: [
    "Prepare the campaign",
    "Check the queue, caller ID, contact list and dialing conditions. Starting calls requires a separate action in Campaigns.",
    "Show campaigns",
  ],
  channel: [
    "Check messaging connections",
    "Check account status and destination queues before enabling a channel.",
    "Messaging channels",
  ],
};
export function WorkflowSteps({
  workflow,
  actions,
  tid,
  onOpen,
}: {
  workflow: { resource: string; link: string }[];
  actions?: Actions;
  tid: string;
  onOpen?: () => void;
}) {
  const sequence =
    workflow.length === 1 && workflow[0]?.resource === "setup"
      ? [
          ["setup", "overview/getting-started"],
          ["user", "users"],
          ["schedule", "hours"],
          ["queue", "queues"],
          ["ivr", "ivr"],
          ["did", "lines"],
        ].map(([resource, link]) => ({ resource: resource!, link: link! }))
      : workflow;
  return (
    <div className="aa-flow">
      {sequence.map(({ resource, link }, i) => {
        const page = helpFor(link.split("?")[0] ?? "");
        const [title, summary, q] = steps[resource] ?? [page?.title ?? "Review settings", page?.summary, ""];
        const related = tasks.filter((t) => t[0] === resource);
        return (
          <article key={resource}>
            <h4>
              <span>{i + 1}</span>
              {td(title)}
            </h4>
            <p>{td(summary)}</p>
            {actions && (
              <div className="aa-chips">
                {q && <button onClick={() => actions.send(q)}>{td(q)}</button>}
                {related.slice(0, 2).map((t) => (
                  <button key={t[1]} onClick={() => actions.open(t)}>
                    {td(t[1])}
                  </button>
                ))}
              </div>
            )}
            <Link className="aa-link" to={tenantPath(tid, link)} onClick={onOpen}>
              Open {page?.title ?? "settings"}
              <ChevronRight size={13} />
            </Link>
          </article>
        );
      })}
    </div>
  );
}
export const sampleTask = (title: string) =>
  tasks.find(
    (t) =>
      t[1] ===
      (
        {
          "People & phones": "Create a user",
          "Departments & groups": "Create a ring group",
          Queues: "Create a queue",
          "Business hours": "Create weekly hours",
          "IVR & receptionist": "Draft a digital receptionist",
        } as Record<string, string>
      )[title],
  );
