// AI off switches (services/ai-gateway, ADR 0024): one switch per AI feature, set by the company admin,
// the site admin or the appliance's own settings. Screens use them to hide or explain AI parts that are off;
// when the AI gateway cannot be reached every feature counts as unavailable, never as an error.
import { useQuery } from "@tanstack/react-query";
import { svc, useServiceAvailable } from "@/lib/svc";

export type AiFeatureId =
  | "voice_agent" | "chat_bot" | "copilot" | "call_summary" | "call_insights" | "qa_score" | "analytics" | "ivr_author";

export interface AiFeature {
  id: AiFeatureId;
  label: string;
  when_off: string;
  enabled: boolean;
  // "budget": the company's daily AI budget is used up (P2-19); it ends at midnight UTC, not a switch.
  off_by?: "appliance" | "site" | "company" | "budget";
}

export interface AiFeatures {
  features: AiFeature[];
  can_edit: boolean;
  appliance_off: string[];
  switches_unavailable?: boolean;
  budget_stopped?: { daily_usd: number; spent_usd: number };
  resets_at?: string;
}

export const featuresPath = (tid?: string) => (tid ? `tenants/${tid}/ai/features` : "ai/platform/features");
export const featuresKey = (tid?: string) => ["ai", "features", tid ?? "platform"];

export function useAiFeatures(tid: string | undefined, enabled = true) {
  const gateway = useServiceAvailable("ai-gateway");
  const q = useQuery({
    queryKey: featuresKey(tid),
    queryFn: () => svc<AiFeatures>("ai-gateway", featuresPath(tid)),
    enabled: enabled && gateway,
    staleTime: 30_000,
    retry: false,
  });
  return { ...q, gateway };
}

export type AiFeatureState = "on" | "off" | "unavailable" | "loading";

/** "on", "off" (a switch), "unavailable" (no AI gateway here, or it does not answer) or "loading". */
export function useAiFeature(tid: string | undefined, id: AiFeatureId): { state: AiFeatureState; feature?: AiFeature } {
  const q = useAiFeatures(tid);
  if (!q.gateway) return { state: "unavailable" };
  if (q.isLoading) return { state: "loading" };
  if (q.error) {
    // An older gateway without switches answers 404: everything is on.
    const status = (q.error as { status?: number }).status;
    return { state: status === 404 ? "on" : "unavailable" };
  }
  const feature = q.data?.features.find((f) => f.id === id);
  return { state: !feature || feature.enabled ? "on" : "off", feature };
}

export const OFF_BY: Record<NonNullable<AiFeature["off_by"]>, string> = {
  appliance: "Turned off in this appliance's settings",
  site: "Turned off by the site admin",
  company: "Turned off by your admin",
  budget: "Daily AI budget used up",
};
