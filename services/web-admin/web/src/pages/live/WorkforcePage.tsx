import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { AdherenceTab } from "@/components/workforce/AdherenceTab";
import { ForecastTab } from "@/components/workforce/ForecastTab";
import { RequestsTab } from "@/components/workforce/RequestsTab";
import { RulesTab } from "@/components/workforce/RulesTab";
import { ScheduleTab } from "@/components/workforce/ScheduleTab";
import { cn } from "@/lib/cn";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { ServiceGate, useServiceAvailable } from "@/lib/svc";
import { weekOf, workforce } from "@/lib/workforce";
import { ymd } from "@/lib/zone";

const TABS = [
  { id: "schedule", label: "Schedule", hint: "Plan shifts for a week against the calls you expect, then publish it to your agents" },
  { id: "forecast", label: "Forecast", hint: "Calls expected per half hour from past weeks, and the agents they need" },
  { id: "adherence", label: "Adherence", hint: "Who keeps to the published schedule, now and over a week" },
  { id: "requests", label: "Requests", hint: "Time off and shift trades that need an answer" },
  { id: "rules", label: "Rules", hint: "How the agents needed and adherence are worked out" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** Workforce management for supervisors (ADR 0036). */
export function WorkforcePage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const admin = rolesIn(me).has("tenant_admin");
  const [params, setParams] = useSearchParams();
  const tab: Tab = TABS.find((t) => t.id === params.get("tab"))?.id ?? "schedule";
  const [start, setStart] = useState(1);
  const asked = params.get("week");
  const week = weekOf(asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) && !Number.isNaN(Date.parse(asked)) ? asked : ymd(), start);
  const nav = (p: Record<string, string>) => setParams((q) => { const n = new URLSearchParams(q); for (const [k, v] of Object.entries(p)) n.set(k, v); return n; }, { replace: true });
  const setWeek = (w: string) => nav({ week: w });

  const schedule = useQuery({ queryKey: ["workforce", tid, "schedule", week], queryFn: () => workforce.schedule(tid, week, 7), refetchInterval: 60_000, enabled: tab === "schedule" || tab === "requests" });
  const reporting = useServiceAvailable("reporting");
  const forecast = useQuery({ queryKey: ["workforce", tid, "forecast", week], queryFn: () => workforce.forecast(tid, week, 7), staleTime: 5 * 60_000, retry: false, enabled: reporting && (tab === "schedule" || tab === "forecast") });
  const requests = useQuery({ queryKey: ["workforce", tid, "requests"], queryFn: () => workforce.requests(tid), refetchInterval: 30_000, placeholderData: keepPreviousData });
  // The company's own first day of the week arrives with the schedule.
  const own = schedule.data?.week_start;
  useEffect(() => { if (own !== undefined) setStart(own); }, [own]);

  return (
    <div className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6 sm:py-8">
      <div className="mb-5"><h1 className="text-[22px] font-semibold tracking-tight">Workforce</h1><p className="mt-1 text-[13.5px] text-muted-fg">{TABS.find((t) => t.id === tab)!.hint}.</p></div>
      <div className="mb-5 flex gap-1 overflow-x-auto border-b border-border scroll-thin" role="tablist" aria-label="Workforce sections">
        {TABS.map((t) => (
          <button key={t.id} id={`tab-${t.id}`} role="tab" aria-selected={tab === t.id} type="button" onClick={() => nav({ tab: t.id })}
            className={cn("-mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3.5 py-2.5 text-[13.5px] font-medium transition-colors", tab === t.id ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg")}>
            {t.label}
            {t.id === "requests" && !!requests.data?.waiting && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-[18px] text-primary-fg" aria-label={`${requests.data.waiting} waiting`}>{requests.data.waiting}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "schedule" && <ScheduleTab tid={tid} week={week} start={start} onWeek={setWeek} data={schedule.data} forecast={forecast.data} loading={schedule.isLoading} error={schedule.data ? null : schedule.error} />}
        {tab === "forecast" && <ServiceGate service="reporting"><ForecastTab tid={tid} week={week} start={start} onWeek={setWeek} data={forecast.data} loading={forecast.isLoading} error={forecast.error} /></ServiceGate>}
        {tab === "adherence" && <AdherenceTab tid={tid} week={week} start={start} onWeek={setWeek} />}
        {tab === "requests" && <RequestsTab tid={tid} agents={schedule.data?.agents ?? []} />}
        {tab === "rules" && <RulesTab tid={tid} admin={admin} />}
      </div>
    </div>
  );
}
