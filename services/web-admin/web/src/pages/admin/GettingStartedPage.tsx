import { fromServer } from "@/i18n";
import { Link } from "react-router-dom";
import { ArrowRight, CheckCircle2, Circle } from "lucide-react";
import { useTenantId } from "@/lib/session";
import { tenantPath } from "@/lib/session";
import { errorText } from "@/lib/api";
import { useGettingStarted, type SetupStep } from "@/lib/getting-started";
import { cn } from "@/lib/cn";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader, Skeleton } from "@/components/ui/misc";

/**
 * First run (P6-10): the deck's four steps, install, connect lines and systems, teach AI agents, go live, as a
 * checklist the appliance works out from what is set up. Nothing to tick by hand; each line opens its page.
 */
export function GettingStartedPage() {
  const tid = useTenantId();
  const g = useGettingStarted(tid);
  const pct = g.required ? Math.round((g.done / g.required) * 100) : 0;
  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <PageHeader
        title="Getting started"
        description="Four steps from a new appliance to live calls. Each line ticks itself once the setting is in place."
        actions={<Link to={tenantPath(tid, "overview/move-over")} className="text-[13px] font-medium text-primary hover:underline">Coming from 3CX or Genesys?</Link>}
      />
      {g.error ? (
        <p role="alert" className="text-danger">{errorText(g.error)}</p>
      ) : g.isLoading ? (
        <div className="space-y-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-40 rounded-xl" />)}</div>
      ) : (
        <>
          <div className="mb-6" data-testid="setup-progress">
            <div className="mb-1.5 flex items-baseline justify-between text-[13px]">
              <span className="font-medium">{g.complete ? "Ready to go live" : `${g.done} of ${g.required} done`}</span>
              <span className="text-muted-fg">Optional items do not count</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={g.required} aria-valuenow={g.done}>
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
          </div>
          <ol className="space-y-4">
            {g.steps.map((s, n) => <StepCard key={s.key} step={s} n={n + 1} tid={tid} />)}
          </ol>
        </>
      )}
    </div>
  );
}

function StepCard({ step, n, tid }: { step: SetupStep; n: number; tid: string }) {
  return (
    <li>
      <Card data-testid={`setup-step-${step.key}`}>
        <CardHeader
          title={<span className="flex items-center gap-2"><span aria-hidden className={cn("grid h-6 w-6 place-items-center rounded-full text-[12px] font-semibold", step.done ? "bg-primary text-primary-fg" : "bg-muted text-fg")}>{n}</span>{fromServer(step.title)}</span>}
          action={<span className="text-[12.5px] text-muted-fg">{step.done ? "Done" : `${step.items.filter((i) => !i.optional && !i.done).length} to do`}</span>}
        />
        <ul className="mt-2 divide-y divide-border border-t border-border">
          {step.items.map((i) => (
            <li key={i.key} className="flex items-center gap-3 px-5 py-3" data-testid={`setup-item-${i.key}`} data-done={i.done}>
              {i.done ? <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-label="Done" /> : <Circle className="h-5 w-5 shrink-0 text-muted-fg" aria-label={i.optional ? "Optional" : "To do"} />}
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-medium">{fromServer(i.title)}{i.optional && " "}{i.optional && <span className="ml-1 text-[12px] font-normal text-muted-fg">Optional</span>}</div>
                <div className="text-[12.5px] text-muted-fg">{fromServer(i.detail)}</div>
              </div>
              <Link to={tenantPath(tid, i.to)} className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">
                {i.done ? "Review" : "Set up"}<span className="sr-only"> {fromServer(i.title)}</span><ArrowRight className="h-3.5 w-3.5" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </Card>
    </li>
  );
}
