import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { PlugZap } from "lucide-react";
import { api } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { EmptyState, Skeleton } from "@/components/ui/misc";

/** Calls another ZenConnect service through the console's server-side proxy (/api/v1/svc/<service>/...). */
export const svc = <T,>(service: string, path: string, init: { method?: string; body?: unknown } = {}) =>
  api<T>(`/svc/${service}/${path.replace(/^\//, "")}`, init);

export const SERVICE_LABEL: Record<string, string> = {
  acd: "Queues and routing",
  "ivr-studio": "IVR studio",
  "device-provisioning": "Desk phones",
  integrations: "Integrations",
  channels: "Messaging channels",
  "conv-intel": "Copilot and quality",
  reporting: "Reporting",
  dialer: "Outbound dialer",
  "ai-gateway": "AI gateway",
  collab: "Team chat and presence",
  recordings: "Call recording",
  ops: "System monitoring",
};

export function useServices() {
  return useQuery({
    queryKey: ["services"],
    queryFn: () => api<{ items: Array<{ name: string; available: boolean }> }>("/services"),
    staleTime: 30_000,
  });
}

/** True once the service is known to be reachable (for page actions outside a ServiceGate). */
export function useServiceAvailable(service: string) {
  const { data } = useServices();
  return !!data?.items.find((s) => s.name === service)?.available;
}

/** Renders children only when the service is reachable; otherwise explains that it is not installed. */
export function ServiceGate({ service, children }: { service: string; children: ReactNode }) {
  const { data, isLoading } = useServices();
  if (isLoading) return <Skeleton className="h-64" />;
  const ok = data?.items.find((s) => s.name === service)?.available;
  if (ok) return <>{children}</>;
  return (
    <Card>
      <EmptyState
        icon={<PlugZap />}
        title={`${SERVICE_LABEL[service] ?? service} is not installed here`}
        description="This part of ZenConnect runs as its own service, and this installation can't reach it yet. Once it is added to the system, this page works without any other change."
      />
    </Card>
  );
}
