import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { svc } from "@/lib/svc";

/** First run checklist (P6-10): GET /tenants/:tid/getting-started, plus the appliance's own items. */
export interface SetupItem {
  key: string;
  title: string;
  done: boolean;
  optional: boolean;
  detail: string;
  /** console page, relative to the company */
  to: string;
}
export interface SetupStep {
  key: "install" | "connect" | "teach" | "live";
  title: string;
  done: boolean;
  items: SetupItem[];
}
interface Company {
  steps: SetupStep[];
  required: number;
  required_done: number;
  complete: boolean;
}
/** The part of the ops service's system/status the checklist reads (site administrators only). */
interface SiteStatus {
  site: boolean;
  certificates?: Array<{ name: string; not_after: string; error?: string }>;
  licence?: { state: string; message?: string };
  backups?: { configured: boolean; last_backup?: { ok: boolean }; last_success?: string };
}

const DAY = 86_400_000;

/** Appliance items for site administrators: a certificate that is good for two more weeks, scheduled backups, a licence. */
export function siteItems(st: SiteStatus | undefined, now = Date.now()): SetupItem[] {
  if (!st?.site) return [];
  const certs = st.certificates ?? [];
  const bad = certs.filter((c) => c.error || new Date(c.not_after).getTime() < now + 14 * DAY);
  const licence = st.licence?.state ?? "unlicensed";
  return [
    {
      key: "certificate", title: "Web and SIP certificate", to: "system", optional: false,
      done: certs.length > 0 && bad.length === 0,
      detail: certs.length === 0 ? "Install the certificate for the appliance's name (see the operations runbook)"
        : bad.length ? `${bad.map((c) => c.name).join(", ")}: expired, expiring within 14 days or unreadable` : `${certs.length} valid for 14 days or more`,
    },
    {
      key: "backups", title: "Scheduled backups", to: "system", optional: false,
      done: !!st.backups?.configured && st.backups.last_backup?.ok !== false,
      detail: !st.backups?.configured ? "Set up scheduled backups to your own storage" : st.backups.last_backup?.ok === false ? "The last backup failed" : st.backups.last_success ? "Backups are running" : "Set up; waiting for the first backup",
    },
    {
      key: "licence", title: "Licence", to: "system", optional: false,
      done: licence === "valid" || licence === "warning",
      detail: licence === "unlicensed" ? "Runs as an evaluation until your supplier's licence file is installed" : st.licence?.message ?? `Licence ${licence}`,
    },
  ];
}

export function useGettingStarted(tid: string, enabled = true) {
  const company = useQuery({ queryKey: ["getting-started", tid], queryFn: () => api<Company>(`/tenants/${tid}/getting-started`), enabled, staleTime: 30_000 });
  // Optional: the ops service may be missing (then only the company's items show).
  const site = useQuery({
    queryKey: ["ops", tid, "status"], enabled, retry: false, staleTime: 15_000,
    queryFn: () => svc<SiteStatus>("ops", `tenants/${tid}/system/status`),
  });
  const extra = siteItems(site.data);
  const steps = (company.data?.steps ?? []).map((s) => {
    const items = s.key === "install" ? [...s.items, ...extra] : s.items;
    return { ...s, items, done: items.every((i) => i.optional || i.done) };
  });
  const required = steps.flatMap((s) => s.items).filter((i) => !i.optional);
  const done = required.filter((i) => i.done).length;
  return { isLoading: company.isLoading, error: company.error, steps, required: required.length, done, complete: !!company.data && done === required.length };
}
