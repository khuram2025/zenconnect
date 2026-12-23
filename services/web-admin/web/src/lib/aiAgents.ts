import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

/** GET /tenants/:tid/ai-agents/live (server/src/routes/ai-agents.ts). */
export interface AiAgentsLive {
  live: number | null;
  source: "voice-agent" | "demo" | "unavailable";
  agents: Array<{ id: string; name: string; languages: string[]; builtin_enabled?:boolean; profile?:string; outcomes?:string[]; live: number }>;
}

/** Shared with the menu's "N live" count: one request every 15 s, whichever asks first. */
export function useAiAgentsLive(tid: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["ai-agents-live", tid],
    queryFn: () => api<AiAgentsLive>(`/tenants/${tid}/ai-agents/live`),
    enabled: !!tid && enabled,
    refetchInterval: 15_000,
    retry: false,
    staleTime: 10_000,
  });
}
