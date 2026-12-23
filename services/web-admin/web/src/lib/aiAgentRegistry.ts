import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorText, post } from "@/lib/api";

/**
 * AI agent registry (migration 071, ADR 0026; server/src/routes/ai-agent-registry.ts).
 * Agents are versioned: one draft and one published version at a time. Publishing an older version
 * is a rollback. The voice agent picks up a published version within a second (NATS KV).
 */
export type AgentStatus = "draft" | "published" | "archived";

export interface RegistryAgent {
  agent_id: string;
  name: string;
  status: AgentStatus;
  draft_version: number | null;
  published_version: number | null;
  paused_version?: number | null;
  updated_at: string;
  languages: string[] | null;
  profile: string | null;
  handoff_queue: string | null;
  tools: number | null;
}

/** The agent definition the voice agent runs. Only the fields this screen edits are typed. */
export interface AgentDefinition {
  name: string;
  profile: string;
  instructions?: string;
  languages: string[];
  default_language: string;
  handoff?: { queue?: string; topics?: string[]; [k: string]: unknown };
  // End-of-call satisfaction question (P1-03).
  survey?: { enabled: boolean; question?: Record<string, string>; thanks?: Record<string, string> };
  tools?: Array<{ name: string; description: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

export interface AgentVersionDoc { version: number; definition: AgentDefinition; note: string | null; published_at: string | null }

export interface RegistryAgentDetail extends RegistryAgent {
  draft: AgentVersionDoc | null;
  published: AgentVersionDoc | null;
  paused?: AgentVersionDoc | null;
}

export interface AgentVersion {
  version: number;
  note: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  is_draft: boolean;
  is_published: boolean;
}

const base = (tid: string) => `/tenants/${tid}/ai-agents`;
export const registryKey = (tid: string | undefined) => ["ai-agent-registry", tid] as const;

export function useRegistryAgents(tid: string | undefined) {
  return useQuery({
    queryKey: registryKey(tid),
    queryFn: () => api<{ items: RegistryAgent[] }>(base(tid!)),
    enabled: !!tid,
    retry: false,
  });
}

export function useRegistryAgent(tid: string | undefined, aid: string | null) {
  return useQuery({
    queryKey: [...registryKey(tid), aid, "detail"],
    queryFn: () => api<RegistryAgentDetail>(`${base(tid!)}/${encodeURIComponent(aid!)}`),
    enabled: !!tid && !!aid,
  });
}

export function useAgentVersions(tid: string | undefined, aid: string | null) {
  return useQuery({
    queryKey: [...registryKey(tid), aid, "versions"],
    queryFn: () => api<{ items: AgentVersion[] }>(`${base(tid!)}/${encodeURIComponent(aid!)}/versions`),
    enabled: !!tid && !!aid,
  });
}

/** Create, save draft, publish (or roll back) and archive. Every success refreshes the list and the open agent. */
export function useRegistryActions(tid: string) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: registryKey(tid) });
    void qc.invalidateQueries({ queryKey: ["ai-agents-live", tid] });
  };
  const opts = <A,>(fn: (a: A) => Promise<unknown>, ok: (a: A) => string) => ({
    mutationFn: fn,
    onSuccess: (_: unknown, a: A) => { toast.success(ok(a)); refresh(); },
  });
  const create = useMutation(opts(
    (a: { agent_id: string; definition: AgentDefinition; note?: string }) => post(base(tid), a),
    (a) => `${a.definition.name} created as a draft`,
  ));
  const saveDraft = useMutation(opts(
    (a: { aid: string; definition: AgentDefinition; note?: string }) =>
      api(`${base(tid)}/${encodeURIComponent(a.aid)}/draft`, { method: "PUT", body: { definition: a.definition, ...(a.note ? { note: a.note } : {}) } }),
    () => "Draft saved",
  ));
  const publish = useMutation(opts(
    (a: { aid: string; version?: number; rollback?: boolean }) =>
      post(`${base(tid)}/${encodeURIComponent(a.aid)}/publish`, a.version ? { version: a.version } : {}),
    (a) => (a.rollback ? `Rolled back to version ${a.version}` : "Published. Calls use it from now on"),
  ));
  const archive = useMutation({
    ...opts((a: { aid: string }) => post(`${base(tid)}/${encodeURIComponent(a.aid)}/archive`), () => "Archived. It takes no new calls"),
    onError: (e: unknown) => toast.error(errorText(e)),
  });
  const availability = useMutation({
    ...opts((a: {aid:string; version:number; enabled:boolean}) =>
      post(base(tid)+"/"+encodeURIComponent(a.aid)+"/availability",{version:a.version,enabled:a.enabled}),
      a => a.enabled ? "Enabled for new calls" : "Disabled for new calls"),
    onError: (e:unknown) => {toast.error(errorText(e)); refresh();},
  });
  const builtin = useMutation({
    ...opts((a:{aid:string; enabled:boolean})=>post(base(tid)+"/"+encodeURIComponent(a.aid)+"/builtin-availability",{enabled:a.enabled}),
      a=>a.enabled?"Enabled for this company":"Disabled for this company"),
    onError:(e:unknown)=>{toast.error(errorText(e));refresh();},
  });
  return { create, saveDraft, publish, archive, availability, builtin };
}

/** A new agent's first draft: the fields the voice agent needs, nothing it would have to guess. */
export function starterDefinition(name: string, language: string, queue: string | undefined, profile = "appliance"): AgentDefinition {
  return {
    name: name.trim(),
    profile,
    instructions: "",
    languages: [language],
    default_language: language,
    ...(queue ? { handoff: { queue } } : {}),
  };
}

/** Status for people: what callers get now, and whether there are unpublished changes. */
export function statusOf(a: Pick<RegistryAgent, "status" | "draft_version" | "published_version" | "paused_version">): { label: string; tone: "info" | "warning" | "neutral"; changes: boolean } {
  if (a.paused_version) return {label:"Disabled · v"+a.paused_version, tone:"neutral", changes:a.draft_version!==null};
  if (a.status === "archived") return { label: "Archived", tone: "neutral", changes: false };
  if (a.status === "published") {
    return { label: `Live, version ${a.published_version}`, tone: "info", changes: a.draft_version !== null };
  }
  return { label: "Draft, not taking calls", tone: "warning", changes: false };
}

export const AGENT_ID = /^[a-z][a-z0-9_-]{1,39}$/;

/** A readable agent id from a name: "Order help (EN)" -> "order-help-en". */
export function idFromName(name: string): string {
  const s = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  const id = /^[a-z]/.test(s) ? s : `agent-${s}`.slice(0, 40).replace(/-+$/, "");
  return id === "live" || id === "new" ? `${id}-agent` : id;
}

/** One topic per line, trimmed, without blanks or repeats (the editor's text box to the definition). */
export function topicsFromText(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}
