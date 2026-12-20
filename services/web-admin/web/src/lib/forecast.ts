import { useQuery } from "@tanstack/react-query";
import { svc } from "@/lib/svc";
import { viewerZone } from "@/lib/analytics";

/** Intraday forecast from reporting (build plan P1-05): conversations per hour for today from the same weekday in past weeks. */
export interface ForecastHour { hour: number; start: string; forecast: number; low: number; high: number; actual: number | null }
export interface Forecast {
  date: string; weekday: string; time_zone: string; available: boolean; reason?: string; weeks_used: number; history_weeks: number; method: string;
  hours: ForecastHour[]; total_forecast: number; forecast_so_far: number; actual_so_far: number;
  accuracy: { days_tested: number; from: string; to: string; wape_pct: number; daily_error_pct: number; bias_pct: number } | null;
}

export function useIntradayForecast(tid: string, queue?: string) {
  return useQuery({
    queryKey: ["forecast", tid, queue ?? ""],
    queryFn: () => {
      const p = new URLSearchParams({ time_zone: viewerZone() });
      if (queue) p.set("queue", queue);
      return svc<{ forecast: Forecast }>("reporting", `tenants/${tid}/reporting/forecast/intraday?${p}`).then((r) => r.forecast);
    },
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
    retry: false,
  });
}
