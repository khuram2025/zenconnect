import { displayZone } from "@/lib/zone";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, CheckCircle2, Globe, MonitorSmartphone, PlugZap, ShieldCheck, Workflow } from "lucide-react";
import { svc } from "@/lib/svc";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { KpiTile, Sparkline, StackedBars, StatusPill, seriesColor, type PillTone } from "@/components/ds";

/**
 * Integrations overview (build plan P3-11, deck slide "integrations"): tiles, a card per connected
 * system with its health and 12-hour activity, what AI agents did in those systems, and actions per
 * hour. Data: GET .../integrations/overview (counts, health checked every minute) and
 * GET .../integrations/tools/runs (write runs, newest first). Polls every 15 s.
 */

export interface OverviewConnection {
  id: string; name: string; connector: string; enabled: boolean; status: string; status_detail?: string;
  last_checked_at: string | null; hourly: number[];
  today: { reads: number; writes: number; screen_pops: number; failed: number; approved: number };
}
export interface Overview {
  generated_at: string; time_zone: string; health_interval_seconds: number; connections: OverviewConnection[];
  today: { ai_actions: number; ai_reads: number; ai_writes: number; person_actions: number; screen_pops: number; approved: number; failed: number };
  hours: Array<{ hour: string; ai: number; people: number; system: number }>;
}
interface Run {
  id: string; tool: string; status: string; connection_id?: string; connector?: string; source?: string; approved?: boolean;
  undone_at?: string; error?: string; created_at: string;
}

const HEALTH: Record<string, { label: string; tone: PillTone }> = {
  ok: { label: "Connected", tone: "success" },
  unchecked: { label: "Checking", tone: "neutral" },
  unreachable: { label: "Can't reach it", tone: "danger" },
  auth_failed: { label: "Sign-in rejected", tone: "danger" },
  error: { label: "Error", tone: "danger" },
  disabled: { label: "Paused", tone: "neutral" },
};
const BRAND: Record<string, string> = { salesforce: "#00A1E0", hubspot: "#FF7A59", teams: "#5B5FC7", webhook: "#475569", sandbox: "#0F766E" };
const PURPOSE: Record<string, string> = {
  salesforce: "Contacts, cases, call logs",
  hubspot: "Contacts, deals, call logs",
  teams: "Presence and missed-call cards",
  webhook: "Any in-house system",
  sandbox: "Orders, bookings and cases (test data)",
};
// What a write run did, in words (tools declared in services/integrations, ADR 0023).
const DID: Record<string, string> = {
  create_ticket: "Opened a ticket",
  create_booking: "Booked an appointment",
  update_case: "Updated a case",
  undo_action: "Undid an earlier action",
  custom_action_write: "Ran a custom action",
  custom_action_read: "Looked something up",
  get_record: "Looked up a record",
  search_records: "Searched records",
  crm_lookup_contact: "Looked up the caller",
};
const ACTOR: Record<string, string> = { "service:voice-agent": "Voice agent", "service:copilot": "Copilot", "service:channels": "Chat assistant" };

export function actorName(source?: string) {
  if (!source) return "AI agent";
  return ACTOR[source] ?? (source.startsWith("service:") ? "AI agent" : "A person");
}

function Mark({ connector, name }: { connector: string; name: string }) {
  return (
    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[15px] font-semibold text-white" style={{ background: BRAND[connector] ?? "hsl(var(--primary))" }} aria-hidden>
      {connector === "webhook" ? <Globe className="h-4 w-4" /> : name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function countsLine(c: OverviewConnection) {
  const parts: string[] = [];
  if (c.today.reads) parts.push(`${c.today.reads.toLocaleString()} reads`);
  if (c.today.writes) parts.push(`${c.today.writes.toLocaleString()} updates`);
  if (c.today.screen_pops) parts.push(`${c.today.screen_pops.toLocaleString()} screen pops`);
  if (c.today.failed) parts.push(`${c.today.failed.toLocaleString()} failed`);
  return parts.length ? `${parts.join(" · ")} today` : "Nothing yet today";
}

function hourLabel(iso: string) {
  return new Date(iso).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit", hour12: false });
}

export function IntegrationsOverview({ tid, canConnect, onConnect }: { tid: string; canConnect: boolean; onConnect: () => void }) {
  const tz = displayZone();
  const ov = useQuery({
    queryKey: ["integrations", tid, "overview", tz],
    queryFn: () => svc<Overview>("integrations", `tenants/${tid}/integrations/overview?tz=${encodeURIComponent(tz)}`),
    refetchInterval: 15_000,
  });
  const runs = useQuery({
    queryKey: ["integrations", tid, "runs", "feed"],
    queryFn: () => svc<{ items: Run[] }>("integrations", `tenants/${tid}/integrations/tools/runs?limit=8`),
    refetchInterval: 15_000,
  });

  if (ov.isLoading) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-28" />)}</div>
        <Skeleton className="h-72" />
      </div>
    );
  }
  const d = ov.data;
  if (!d) return null;
  const conns = d.connections ?? [];
  const hours = d.hours ?? [];
  const today = d.today ?? { ai_actions: 0, ai_reads: 0, ai_writes: 0, person_actions: 0, screen_pops: 0, approved: 0, failed: 0 };
  const active = conns.filter((c) => c.enabled);
  const broken = active.filter((c) => !["ok", "unchecked"].includes(c.status));
  const every = d.health_interval_seconds;
  const checked = every === 0 ? "health check off" : every <= 60 ? "checked every minute" : `checked every ${Math.round(every / 60)} minutes`;
  const names = new Map(conns.map((c) => [c.id, c.name]));

  if (conns.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<PlugZap />}
          title="No systems connected yet"
          description="Connect a CRM, Microsoft Teams or your own system through a webhook. Agents then see who is calling, and AI agents can look things up and act there within the rules you set."
          action={canConnect ? <Button onClick={onConnect}>Connect a system</Button> : undefined}
        />
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiTile
          label="Connected systems"
          icon={<PlugZap />}
          value={active.length}
          hint={<span className={cn(broken.length > 0 && "font-medium text-danger")}>
            {broken.length === 0 ? `all healthy · ${checked}` : `${broken.length} need attention · ${checked}`}
          </span>}
        />
        <KpiTile label="Actions by AI agents today" icon={<Bot />} value={today.ai_actions} hint={`${today.ai_reads.toLocaleString()} look-ups, ${today.ai_writes.toLocaleString()} updates`} />
        <KpiTile label="Screen pops for agents" icon={<MonitorSmartphone />} value={today.screen_pops} hint="customer record open before hello" />
        <KpiTile label="Actions approved by a person" icon={<ShieldCheck />} value={today.approved} hint="refunds and other risky changes wait for approval" />
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <Card className="p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">Connected systems</h2>
            <StatusPill>Credentials stay encrypted on this appliance</StatusPill>
          </div>
          <ul className="grid gap-3 md:grid-cols-2" aria-label="Connected systems">
            {conns.map((c) => {
              const h = HEALTH[c.status] ?? HEALTH.error!;
              const bad = h.tone === "danger";
              return (
                <li
                  key={c.id}
                  data-status={c.status}
                  className={cn("flex flex-col rounded-xl border p-4", bad ? "border-danger/50 bg-danger/5" : "border-border", !c.enabled && "border-dashed bg-muted/30")}
                >
                  <div className="flex items-start gap-3">
                    <Mark connector={c.connector} name={c.name} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                        <h3 className="min-w-0 break-words text-[14px] font-semibold leading-5">{c.name}</h3>
                        <StatusPill tone={h.tone} dot>{h.label}</StatusPill>
                      </div>
                      <p className="text-[12.5px] text-muted-fg">{PURPOSE[c.connector] ?? c.connector}</p>
                      <p className="mt-1 text-[12.5px]">{countsLine(c)}</p>
                      {bad && c.status_detail && <p className="mt-1 line-clamp-2 text-[12px] text-danger dark:text-red-300">{c.status_detail}</p>}
                    </div>
                  </div>
                  <div className="mt-3 flex items-end gap-3">
                    <span className="shrink-0 text-[11.5px] text-muted-fg">
                      Activity, last 12 hours
                      <span className="block">{c.last_checked_at ? `Checked ${relative(c.last_checked_at)}` : "Not checked yet"}</span>
                    </span>
                    <Sparkline values={c.hourly} className="min-w-0 flex-1" />
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>

        <div className="space-y-4">
          <Card className="p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-[15px] font-semibold"><Workflow className="h-4 w-4 text-muted-fg" aria-hidden />What AI agents did in your systems</h2>
              <StatusPill tone="live" pulse>Live</StatusPill>
            </div>
            <p className="mt-1 text-[12.5px] text-muted-fg">Every change is checked against your rules, logged and, where the system allows, reversible.</p>
            {runs.isLoading ? <Skeleton className="mt-4 h-40" /> : (runs.data?.items.length ?? 0) === 0 ? (
              <p className="mt-6 text-center text-[13px] text-muted-fg">No AI changes yet. Look-ups are counted above; changes appear here as they happen.</p>
            ) : (
              <ul className="mt-3 divide-y divide-border" aria-label="Recent AI actions">
                {runs.data!.items.map((r) => {
                  const where = (r.connection_id && names.get(r.connection_id)) || r.connector || "a connected system";
                  const badge: { label: string; tone: PillTone } = r.status === "failed" ? { label: "Failed", tone: "danger" }
                    : r.undone_at || r.status === "undone" ? { label: "Undone", tone: "neutral" }
                    : r.approved ? { label: "Approved", tone: "warning" }
                    : r.status === "running" ? { label: "Running", tone: "info" }
                    : { label: "Write", tone: "ai" };
                  return (
                    <li key={r.id} className="flex items-center gap-3 py-2.5">
                      <time className="w-11 shrink-0 text-[12px] tabular-nums text-muted-fg" dateTime={r.created_at}>
                        {new Date(r.created_at).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit", minute: "2-digit", hour12: false })}
                      </time>
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-ai/10 text-ai" aria-hidden><Bot className="h-3.5 w-3.5" /></span>
                      <span className="w-24 shrink-0 truncate text-[13px] font-medium">{actorName(r.source)}</span>
                      <span className="min-w-0 flex-1 text-[13px]">
                        {DID[r.tool] ?? r.tool.replace(/_/g, " ")} in <strong className="font-semibold">{where}</strong>
                      </span>
                      <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card className="p-5">
            <h2 className="mb-3 text-[15px] font-semibold">Actions per hour</h2>
            <StackedBars
              height={180}
              labels={hours.map((h) => hourLabel(h.hour))}
              longLabels={hours.map((h) => new Date(h.hour).toLocaleString([], { timeZone: displayZone(), weekday: "short", hour: "2-digit", minute: "2-digit" }))}
              series={[
                { key: "ai", label: "By AI agents", color: seriesColor(0), values: hours.map((h) => h.ai) },
                { key: "people", label: "By people, one click", color: seriesColor(1), values: hours.map((h) => h.people) },
                { key: "system", label: "Screen pops and call logs", color: seriesColor(2), values: hours.map((h) => h.system) },
              ]}
            />
          </Card>
        </div>
      </div>
      {broken.length === 0 && active.length > 0 && (
        <p className="flex items-center gap-1.5 text-[12px] text-muted-fg"><CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden />Every connected system answered its last health check.</p>
      )}
    </div>
  );
}
