import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { CalendarRange, Headset, Sparkles, LayoutDashboard, ListOrdered, MessagesSquare, PhoneCall } from "lucide-react";
import { cn } from "@/lib/cn";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { PERIODS, QUICK, rangeText, type PeriodSel, type TimePeriod } from "@/lib/analytics";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { AskContactCenter } from "@/components/AskContactCenter";
import { OverviewSection } from "@/components/analytics/OverviewSection";
import { QueuesSection } from "@/components/analytics/QueuesSection";
import { AgentsSection } from "@/components/analytics/AgentsSection";
import { AllCallsSection } from "@/components/analytics/AllCallsSection";
import { ConversationsSection } from "@/components/analytics/ConversationsSection";

export type Section = "overview" | "conversations" | "queues" | "agents" | "calls";

const SECTIONS: Array<{ id: Section; label: string; icon: ReactNode; hint: string }> = [
  { id: "overview", label: "Overview", icon: <LayoutDashboard />, hint: "Every call across the company: volume, results, busiest times, people and lines" },
  { id: "conversations", label: "Conversations", icon: <MessagesSquare />, hint: "Customer conversations: AI and agent resolution, satisfaction and first-contact resolution" },
  { id: "queues", label: "Queues", icon: <ListOrdered />, hint: "Service level, waiting and abandoned calls, per queue" },
  { id: "agents", label: "Agents", icon: <Headset />, hint: "Handled contacts, handle time, occupancy and every extension's calls" },
  { id: "calls", label: "All calls", icon: <PhoneCall />, hint: "Every call with filters, search, recordings and export" },
];

/**
 * Analytics (supervisors and tenant admins): ?section=overview|conversations|queues|agents|calls and
 * ?time_period=today|yesterday|7d|30d|90d|6m|12m|wtd|mtd|lm|ytd|custom (&from=&to= as YYYY-MM-DD),
 * plus drill-downs (&queue=, &agent=, &extension=) so any view can be bookmarked or shared.
 */
export function AnalyticsPage() {
  const tid = useTenantId();
  const [params, setParams] = useSearchParams();
  const section = (SECTIONS.some((s) => s.id === params.get("section")) ? params.get("section") : "overview") as Section;
  const tpRaw = params.get("time_period") as TimePeriod | null;
  const sel: PeriodSel = useMemo(() => ({
    tp: PERIODS.some((p) => p.id === tpRaw) ? tpRaw! : "30d",
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
  }), [tpRaw, params]);

  /** Changes URL parameters (null removes one); keeps the rest. */
  const nav = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v === null ? next.delete(k) : next.set(k, v));
    setParams(next, { replace: false });
  };
  const go = (s: Section, extra: Record<string, string | null> = {}) => nav({ section: s, queue: null, agent: null, extension: null, ...extra });

  const current = SECTIONS.find((s) => s.id === section)!;
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canAsk = roles.has("supervisor") || roles.has("tenant_admin");
  const [asking, setAsking] = useState(false);
  return (
    <div className="mx-auto max-w-[1400px] px-6 py-8">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight">Analytics</h1>
          <p className="mt-1 text-[13.5px] text-muted-fg">{current.hint}.</p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          {canAsk && <Button variant="secondary" onClick={() => setAsking(true)}><Sparkles className="h-4 w-4 text-ai" />Ask AI</Button>}
          <PeriodPicker sel={sel} onChange={(tp, from, to) => nav({ time_period: tp, from: from ?? null, to: to ?? null })} />
        </div>
      </div>
      {canAsk && (
        <Dialog open={asking} onOpenChange={setAsking} wide title="Ask your contact center"
          description="Numbers come from the reports, reasons from the conversations. Every answer shows its sources.">
          <AskContactCenter compact autoFocus className="border-0 bg-transparent p-0" />
        </Dialog>
      )}

      <nav className="mb-5 flex gap-1 overflow-x-auto border-b border-border scroll-thin" role="tablist" aria-label="Analytics sections">
        {SECTIONS.map((s) => (
          <button key={s.id} role="tab" aria-selected={section === s.id} type="button" onClick={() => go(s.id)}
            className={cn("-mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3.5 py-2.5 text-[13.5px] font-medium transition-colors [&>svg]:h-4 [&>svg]:w-4",
              section === s.id ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg")}>
            {s.icon}{s.label}
          </button>
        ))}
      </nav>

      {section === "calls" ? (
        <AllCallsSection tid={tid} sel={sel} params={params} nav={nav} />
      ) : (
        <ServiceGate service="reporting">
          {section === "overview" && <OverviewSection tid={tid} sel={sel} go={go} />}
          {section === "conversations" && <ConversationsSection tid={tid} sel={sel} />}
          {section === "queues" && <QueuesSection tid={tid} sel={sel} queue={params.get("queue")} setQueue={(q) => nav({ queue: q })} go={go} />}
          {section === "agents" && <AgentsSection tid={tid} sel={sel} agent={params.get("agent")} setAgent={(a) => nav({ agent: a })} go={go} />}
        </ServiceGate>
      )}
    </div>
  );
}

function PeriodPicker({ sel, onChange }: { sel: PeriodSel; onChange: (tp: TimePeriod, from?: string, to?: string) => void }) {
  const today = new Date();
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const more = PERIODS.filter((p) => !QUICK.includes(p.id));
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className="inline-flex rounded-lg bg-muted p-1" role="radiogroup" aria-label="Time period">
          {QUICK.map((id) => {
            const p = PERIODS.find((x) => x.id === id)!;
            return (
              <button key={id} type="button" role="radio" aria-checked={sel.tp === id} title={p.label} onClick={() => onChange(id)}
                className={cn("rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors", sel.tp === id ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
                {p.short}
              </button>
            );
          })}
        </div>
        <div className="w-40">
          <label htmlFor="analytics-more-periods" className="sr-only">More periods</label>
          <Select
            id="analytics-more-periods"
            value={QUICK.includes(sel.tp) ? "" : sel.tp}
            placeholder="More periods"
            onValueChange={(v) => {
              if (v === "custom") {
                const f = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 13);
                onChange("custom", sel.from ?? iso(f), sel.to ?? iso(today));
              } else onChange(v as TimePeriod);
            }}
            options={more.map((p) => ({ value: p.id, label: p.label }))}
          />
        </div>
      </div>
      {sel.tp === "custom" ? (
        <div className="flex items-center gap-1.5 text-[12.5px] text-muted-fg">
          <CalendarRange className="h-3.5 w-3.5" />
          <Input type="date" className="h-8 w-[9.5rem] text-[12.5px]" value={sel.from ?? ""} max={sel.to ?? iso(today)} aria-label="From date"
            onChange={(e) => e.target.value && onChange("custom", e.target.value, sel.to)} />
          <span>to</span>
          <Input type="date" className="h-8 w-[9.5rem] text-[12.5px]" value={sel.to ?? ""} min={sel.from} max={iso(today)} aria-label="To date"
            onChange={(e) => e.target.value && onChange("custom", sel.from, e.target.value)} />
        </div>
      ) : (
        <span className="text-[12px] text-muted-fg">{PERIODS.find((p) => p.id === sel.tp)?.label} · {rangeText(sel)}</span>
      )}
    </div>
  );
}
