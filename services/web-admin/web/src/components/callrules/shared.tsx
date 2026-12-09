import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, FlaskConical, XCircle } from "lucide-react";
import { api, errorText, post } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

// Shapes of server/src/routes/call-rules.ts (migrations 030-032).

export const put = <T,>(path: string, body: unknown) => api<T>(path, { method: "PUT", body });

export const CLASSES = ["local", "national", "mobile", "tollfree", "international", "premium", "high_risk"] as const;
export type CallClass = (typeof CLASSES)[number];
export const CLASS_LABEL: Record<string, string> = {
  local: "Local", national: "National", mobile: "Mobile", tollfree: "Toll-free", international: "International",
  premium: "Premium rate", high_risk: "High-risk", internal: "Internal", emergency: "Emergency",
};
export const CLASS_TONE: Record<string, "neutral" | "primary" | "success" | "warning" | "danger" | "info"> = {
  local: "success", national: "success", mobile: "info", tollfree: "success", international: "warning",
  premium: "danger", high_risk: "danger", internal: "neutral", emergency: "danger",
};

export interface Options {
  trunks: Array<{ id: string; name: string; enabled: boolean; is_default_outbound: boolean; outbound_prefix: string | null }>;
  dids: Array<{ id: string; e164: string; description: string | null; target_type: string; target_value: string }>;
  extensions: Array<{ extension: string; display_name: string | null }>;
  queues: Array<{ number: string; display_name: string }>;
  ivrs: Array<{ id: string; name: string }>;
  schedules: Array<{ id: string; name: string; timezone: string }>;
  departments: Array<{ id: string; name: string }>;
  dialing: { country_code: string; national_prefix: string; international_prefix: string } | null;
}

export function useOptions(tid: string) {
  return useQuery({ queryKey: ["callrules-options", tid], queryFn: () => api<Options>(`/tenants/${tid}/call-rules/options`), staleTime: 30_000 });
}

/** Mutation that invalidates the call-rules queries and toasts on failure. */
export function useSave<TArgs, TRes = unknown>(tid: string, fn: (a: TArgs) => Promise<TRes>, ok?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("callrules") && q.queryKey[1] === tid });
      if (ok) toast.success(ok);
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

export const ClassBadge = ({ c }: { c: string }) => <Badge tone={CLASS_TONE[c] ?? "neutral"}>{CLASS_LABEL[c] ?? c}</Badge>;

export function money(v: number | string | null | undefined, currency = "AED") {
  if (v === null || v === undefined || v === "") return "–";
  const n = Number(v);
  return `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 })} ${currency}`;
}
export const minutes = (s: number | string | null | undefined) => `${Math.round(Number(s ?? 0) / 60).toLocaleString()} min`;

/** Comma-separated chips of classes, toggled on click. */
export function ClassPicker({ value, onChange, only }: { value: string[]; onChange: (v: string[]) => void; only?: readonly string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {(only ?? CLASSES).map((c) => {
        const on = value.includes(c);
        return (
          <button key={c} type="button" onClick={() => onChange(on ? value.filter((x) => x !== c) : [...value, c])}
            className={cn("rounded-full border px-2.5 py-1 text-[12.5px] font-medium transition-colors",
              on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")} aria-pressed={on}>
            {CLASS_LABEL[c]}
          </button>
        );
      })}
    </div>
  );
}

/** Multi-select of ids as toggle chips (DIDs, departments). */
export function ChipPicker({ items, value, onChange, empty }: { items: Array<{ id: string; label: ReactNode }>; value: string[]; onChange: (v: string[]) => void; empty: string }) {
  if (!items.length) return <p className="text-[12.5px] text-muted-fg">{empty}</p>;
  return (
    <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto scroll-thin">
      {items.map((it) => {
        const on = value.includes(it.id);
        return (
          <button key={it.id} type="button" onClick={() => onChange(on ? value.filter((x) => x !== it.id) : [...value, it.id])}
            className={cn("rounded-full border px-2.5 py-1 text-[12.5px] transition-colors",
              on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")} aria-pressed={on}>
            {it.label}
          </button>
        );
      })}
    </div>
  );
}

export interface TestResult {
  allow: boolean; reason: string; class?: string; e164?: string | null; emergency?: boolean;
  rule_name?: string | null; profile_name?: string | null; max_seconds?: number | null; number_allow_listed?: boolean;
  routes?: Array<{ position: number; trunk_name: string; number: string | null; caller_id?: string | null; trunk_enabled: boolean }>;
  rate?: { prefix: string; per_minute: number; connection_fee: number; first_increment: number; next_increment: number; currency: string } | null;
  block?: { message: string; until: string | null } | null; message?: string | null;
}

export const REASON: Record<string, string> = {
  ok: "Allowed",
  emergency: "Emergency number: always allowed, sent before any rule",
  internal: "Internal number",
  empty_number: "Type a number",
  rule_block: "Blocked by an outbound rule",
  no_rule: "No outbound rule matches this number for this caller",
  no_route: "No trunk to send it on",
  address_incomplete: "Not a complete number (add the area code or country code)",
  number_blocked: "This number is on the blocked list",
  external_calls_off: "Outside calls are turned off for this extension",
  class_not_allowed: "The caller's permission profile does not allow this kind of number",
  blocked_quota: "Blocked: a spending or minutes quota was reached",
  blocked_fraud: "Blocked by the fraud guard",
  blocked_manual: "Blocked by an administrator",
};

/** "Test a number": what the phone system will do when an extension dials a number. */
export function TestPanel({ tid, opts }: { tid: string; opts: Options | undefined }) {
  const [ext, setExt] = useState("");
  const [num, setNum] = useState("");
  const [res, setRes] = useState<TestResult | null>(null);
  const run = useMutation({
    mutationFn: () => post<TestResult>(`/tenants/${tid}/call-rules/test`, { extension: ext || null, number: num }),
    onSuccess: setRes,
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Card className="mb-6 p-4">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); if (num.trim()) run.mutate(); }}>
        <div className="flex items-center gap-2 text-[13px] font-semibold"><FlaskConical className="h-4 w-4 text-primary" />Test a number</div>
        <div className="w-60">
          <Select value={ext || "none"} onValueChange={(v) => setExt(v === "none" ? "" : v)} placeholder="Caller"
            options={[{ value: "none", label: "Forwarded outside call" }, ...(opts?.extensions ?? []).map((x) => ({ value: x.extension, label: `${x.extension}${x.display_name ? ` ${x.display_name}` : ""}` }))]} />
        </div>
        <Input className="w-64 font-mono" value={num} onChange={(e) => setNum(e.target.value)} placeholder="Number as dialled, e.g. 00966501234567" aria-label="Number" />
        <Button type="submit" variant="secondary" loading={run.isPending} disabled={!num.trim()}>Check</Button>
      </form>
      {res && (
        <div className="mt-3 rounded-lg border border-border bg-subtle px-4 py-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            {res.allow ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" />}
            <span className="font-semibold">{res.allow ? "Allowed" : "Refused"}</span>
            <span className="text-muted-fg">{REASON[res.reason] ?? res.reason}{res.block?.message ? `: ${res.block.message}` : ""}{res.message ? `: ${res.message}` : ""}</span>
            {res.class && <ClassBadge c={res.class} />}
          </div>
          <dl className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
            {res.e164 && <Row k="Number" v={<span className="font-mono">{res.e164}</span>} />}
            {res.rule_name && <Row k="Outbound rule" v={res.rule_name} />}
            {res.profile_name && <Row k="Permission profile" v={res.profile_name} />}
            {res.max_seconds ? <Row k="Longest call" v={`${Math.round(res.max_seconds / 60)} min`} /> : null}
            {res.number_allow_listed && <Row k="Allowed list" v="This number is always allowed" />}
            {res.rate && <Row k="Price" v={`${money(res.rate.per_minute, res.rate.currency)}/min (${res.rate.prefix}, ${res.rate.first_increment}/${res.rate.next_increment} s${Number(res.rate.connection_fee) ? `, + ${money(res.rate.connection_fee, res.rate.currency)} per call` : ""})`} />}
            {res.routes?.length ? <Row k="Routes" v={res.routes.map((r) => `${r.position}. ${r.trunk_name}${r.number ? ` → ${r.number}` : ""}${r.caller_id ? ` (caller ID ${r.caller_id})` : ""}`).join("; ")} /> : null}
          </dl>
        </div>
      )}
    </Card>
  );
}

const Row = ({ k, v }: { k: string; v: ReactNode }) => (
  <div className="flex gap-2"><dt className="w-36 shrink-0 text-muted-fg">{k}</dt><dd className="min-w-0">{v}</dd></div>
);

/** Up/down reorder buttons for ordered rule lists. */
export function move<T>(list: T[], i: number, d: -1 | 1): T[] {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}
