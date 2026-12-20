import { useQuery } from "@tanstack/react-query";
import type { RecordingPolicy } from "./quality";
import { svc } from "./svc";

export function useRecordingPolicy(tid: string) {
  return useQuery({
    queryKey: ["rec-policy", tid],
    queryFn: async () => {
      const response = await svc<{ policy?: RecordingPolicy }>("recordings", `tenants/${tid}/recording-policy`);
      if (!response.policy?.directions || !response.policy.agent_controls) throw new Error("Full policy unavailable");
      return response.policy;
    },
    retry: false,
  });
}

/** Which directions this extension selects by itself. The queue and other parties can also match. */
export function recordingLabel(policy: RecordingPolicy | undefined, ext: string) {
  if (!policy) return "Policy unavailable";
  if (policy.mode === "off") return "Off";
  if (policy.mode === "on_demand") return "On demand";
  const selected = policy.mode === "selected";
  const matches = selected ? policy.extensions?.includes(ext) : !policy.exclude_extensions?.includes(ext);
  const { inbound, outbound, internal } = policy.directions;
  if (!inbound && !outbound && !internal) return "No directions";
  if (!matches) return "Not selected";
  const mayRecordInternal = internal && (!selected || policy.internal_extensions == null || policy.internal_extensions.includes(ext));
  const external = inbound && outbound ? "External" : inbound ? "Incoming" : outbound ? "Outgoing" : "";
  if (external && mayRecordInternal) return external + " + internal";
  return external || (mayRecordInternal ? "Internal" : "Not selected");
}
