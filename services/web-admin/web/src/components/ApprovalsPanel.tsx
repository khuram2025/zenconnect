import { Check, Clock, ShieldQuestion, X } from "lucide-react";
import { toast } from "sonner";
import { errorText } from "@/lib/api";
import { useApprovals, useDecide, type Approval } from "@/lib/approvals";
import { useNow } from "@/lib/live";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

const label = (s: string) => s.replace(/_/g, " ");

function args(a: Record<string, unknown>) {
  return Object.entries(a).slice(0, 6).map(([k, v]) => `${label(k)}: ${typeof v === "object" && v ? JSON.stringify(v) : String(v)}`).join(" · ");
}

function left(a: Approval, now: number) {
  if (!a.requested_at || !a.timeout_s) return null;
  return Math.max(0, Math.round(a.timeout_s - (now - Date.parse(a.requested_at)) / 1000));
}

/**
 * Actions waiting on a supervisor (P3-04): an AI agent's, while the caller holds (when the time runs out the action
 * does not run and the caller goes to a person), and a human agent's copilot action (P2-11; it runs for the agent on
 * approval and lapses when the time runs out). Shown on the live wallboard and the Integrations
 * page; renders nothing when nothing waits (or the voice agent is not installed).
 */
export function ApprovalsPanel({ tid, className }: { tid: string; className?: string }) {
  const q = useApprovals(tid);
  const decide = useDecide(tid);
  const now = useNow();
  const items = q.data ?? [];
  if (items.length === 0) return null;
  const act = (a: Approval, approved: boolean) =>
    decide.mutate({ a, approved }, {
      onSuccess: () => toast.success(approved ? `Approved: ${label(a.tool)}` : `Refused: ${label(a.tool)}`),
      onError: (e) => toast.error(errorText(e)),
    });
  return (
    <section aria-labelledby="approvals-title" data-testid="approvals" className={cn("mb-4 rounded-xl border border-warning/40 bg-warning/5 px-4 py-3", className)}>
      <h2 id="approvals-title" className="flex items-center gap-2 text-[13.5px] font-semibold">
        <ShieldQuestion className="h-4 w-4 text-warning" aria-hidden />
        {items.length > 1 ? `${items.length} actions are waiting for approval`
          : items[0].source === "copilot" ? "An agent is waiting for your approval" : "An AI agent is waiting for your approval"}
      </h2>
      <ul className="mt-2 divide-y divide-border/70">
        {items.map((a) => {
          const secs = left(a, now);
          const busy = decide.isPending && decide.variables?.a.key === a.key;
          return (
            <li key={a.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2 text-[13px]">
              <div className="min-w-0 flex-1">
                <p><b className="font-medium">{a.agent_name}</b> wants to <b className="font-medium">{label(a.tool)}</b>{a.caller_number && <> for caller <span className="font-mono">{a.caller_number}</span></>}
                  {a.source === "copilot" && <span className="text-muted-fg"> (copilot action on a live call)</span>}</p>
                <p className="truncate text-[12.5px] text-muted-fg" title={args(a.arguments)}>{args(a.arguments) || "No details"}</p>
                {a.reasons.length > 0 && <p className="text-[12.5px] text-muted-fg">Why it needs approval: {a.reasons.join("; ")}</p>}
              </div>
              {secs !== null && (
                <span className={cn("inline-flex items-center gap-1 whitespace-nowrap text-[12.5px] tabular", secs <= 15 ? "font-semibold text-danger" : "text-muted-fg")}>
                  <Clock className="h-3.5 w-3.5" aria-hidden />{secs} s left, {a.source === "copilot" ? "then it does not run" : "then a person takes the call"}
                </span>
              )}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => act(a, true)} loading={busy && decide.variables?.approved === true} disabled={busy}
                  aria-label={`Approve ${label(a.tool)} for ${a.agent_name}`}><Check className="h-3.5 w-3.5" />Approve</Button>
                <Button size="sm" variant="secondary" onClick={() => act(a, false)} loading={busy && decide.variables?.approved === false} disabled={busy}
                  aria-label={`Refuse ${label(a.tool)} for ${a.agent_name}`}><X className="h-3.5 w-3.5" />Refuse</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Number of actions waiting, for a tab or page header. */
export function useApprovalCount(tid: string) {
  return useApprovals(tid).data?.length ?? 0;
}
