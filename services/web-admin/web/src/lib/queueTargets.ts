import { useQuery } from "@tanstack/react-query";
import { svc } from "@/lib/svc";

/** A queue's own targets (acd_queues, migration 073, build plan P1-10); null = none set. */
export interface QueueTarget { goal: number | null; limit: number | null }
export type QueueTargetMap = Map<string, QueueTarget>;

/**
 * Every queue's service level goal and abandon limit, by ACD queue id (the id reports use). Screens
 * fall back to their reference thresholds while this loads or when the queue service is not reachable.
 */
export function useQueueTargets(tid: string | undefined) {
  return useQuery({
    queryKey: ["acd", tid, "queue-targets"],
    queryFn: async (): Promise<QueueTargetMap> => {
      const r = await svc<{ items: Array<{ id: string; service_level_goal_pct?: number | null; abandon_limit_pct?: number | null }> }>("acd", `tenants/${tid}/queues?limit=200`);
      return new Map(r.items.map((q) => [q.id, { goal: q.service_level_goal_pct ?? null, limit: q.abandon_limit_pct ?? null }]));
    },
    enabled: !!tid,
    retry: false,
    staleTime: 60_000,
  });
}
