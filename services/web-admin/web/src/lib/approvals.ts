import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { svc, useServiceAvailable } from "@/lib/svc";

/**
 * Actions waiting for a person's approval (build plan P3-04, ADR 0023 section 4), from two places:
 * - the voice agent: an AI call holds a tool call until a supervisor approves or refuses it; with no answer in
 *   `timeout_s` the action does not run and the caller goes to a person (GET voice/sessions, pending_approvals);
 * - the copilot (P2-11): a human agent ran an action the company reserves for a supervisor; conv-intel runs it for
 *   the agent on approval, and with no answer in time it does not run (GET conv-intel copilot/approvals).
 * Read every 2 seconds while a screen shows them. A source that is missing or refuses this person is left out.
 */
export interface Approval {
  key: string;
  source: "voice" | "copilot";
  session_id: string;
  call_id: string;
  agent_name: string;
  caller_number: string | null;
  language: string | null;
  approval_id: string;
  tool: string;
  arguments: Record<string, unknown>;
  reasons: string[];
  approver_roles: string[];
  requested_at: string | null;
  timeout_s: number | null;
}

interface Session {
  session_id: string; call_id: string; agent_name: string; caller_number?: string | null; language?: string | null;
  pending_approvals?: Array<{ approval_id: string; tool: string; arguments?: Record<string, unknown>; reasons?: string[]; approver_roles?: string[]; requested_at?: string; timeout_s?: number }>;
}

interface CopilotRequest {
  id: string; call_id: string; agent_extension: string | null; tool: string; arguments: Record<string, unknown> | null; reasons: string[];
  approver_roles: string[]; created_at: string; expires_at: string;
}

export function useApprovals(tid: string | undefined) {
  const voice = useServiceAvailable("voice-agent");
  const copilot = useServiceAvailable("conv-intel");
  return useQuery({
    queryKey: ["approvals", tid, voice, copilot],
    enabled: !!tid && (voice || copilot),
    refetchInterval: 2000,
    retry: false,
    queryFn: async (): Promise<Approval[]> => {
      const [v, c] = await Promise.allSettled([
        voice ? svc<{ items: Session[] }>("voice-agent", `tenants/${tid}/voice/sessions`) : Promise.resolve({ items: [] as Session[] }),
        copilot ? svc<{ items: CopilotRequest[] }>("conv-intel", `tenants/${tid}/copilot/approvals`) : Promise.resolve({ items: [] as CopilotRequest[] }),
      ]);
      if (v.status === "rejected" && c.status === "rejected") throw v.reason;
      const fromVoice: Approval[] = v.status === "fulfilled" ? v.value.items.flatMap((s) => (s.pending_approvals ?? []).map((a) => ({
        key: `${s.session_id}/${a.approval_id}`, source: "voice" as const,
        session_id: s.session_id, call_id: s.call_id, agent_name: s.agent_name, caller_number: s.caller_number ?? null, language: s.language ?? null,
        approval_id: a.approval_id, tool: a.tool, arguments: a.arguments ?? {}, reasons: a.reasons ?? [], approver_roles: a.approver_roles ?? ["supervisor"],
        requested_at: a.requested_at ?? null, timeout_s: a.timeout_s ?? null,
      }))) : [];
      const fromCopilot: Approval[] = c.status === "fulfilled" ? c.value.items.map((a) => ({
        key: `copilot/${a.id}`, source: "copilot" as const,
        session_id: "", call_id: a.call_id, agent_name: a.agent_extension ? `Agent ${a.agent_extension}` : "An agent", caller_number: null, language: null,
        approval_id: a.id, tool: a.tool, arguments: a.arguments ?? {}, reasons: a.reasons ?? [], approver_roles: a.approver_roles,
        requested_at: a.created_at, timeout_s: Math.round((Date.parse(a.expires_at) - Date.parse(a.created_at)) / 1000),
      })) : [];
      return [...fromVoice, ...fromCopilot].sort((x, y) => (x.requested_at ?? "").localeCompare(y.requested_at ?? ""));
    },
  });
}

export function useDecide(tid: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ a, approved }: { a: Approval; approved: boolean }) => a.source === "copilot"
      ? svc("conv-intel", `tenants/${tid}/copilot/approvals/${encodeURIComponent(a.approval_id)}/decision`, { method: "POST", body: { approved } })
      : svc("voice-agent", `tenants/${tid}/voice/sessions/${a.session_id}/approvals/${encodeURIComponent(a.approval_id)}`, { method: "POST", body: { approved } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["approvals", tid] }),
  });
}
