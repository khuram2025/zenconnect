import { displayZone } from "@/lib/zone";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BellRing } from "lucide-react";
import { errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { relative } from "@/lib/format";
import { fe } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";

// ---- channels service shapes (services/channels/openapi.yaml, migration 105) ----
export interface ReminderSettings {
  enabled: boolean; time_zone: string; quiet_start: string; quiet_end: string;
  sms_account_id?: string; whatsapp_account_id?: string; email_account_id?: string;
  whatsapp_template?: string; whatsapp_language?: string;
}
export interface Reminder {
  id: string; channel: "sms" | "whatsapp" | "email"; to: string; customer_name?: string; subject?: string; text: string;
  send_at: string; due_at: string; not_after?: string; ref_object?: string; ref_id?: string;
  status: "scheduled" | "sent" | "cancelled" | "skipped" | "failed"; reason?: string;
  source: "ai" | "person" | "api"; created_at: string; sent_at?: string;
}
interface MsgAccount { id: string; kind: string; name: string; enabled: boolean }

export const REMINDER_KINDS = ["sms", "whatsapp", "email"] as const;
const KIND_LABEL: Record<string, string> = { sms: "SMS", whatsapp: "WhatsApp", email: "E-mail" };
const STATUS: Record<Reminder["status"], { label: string; tone?: "success" | "warning" | "danger" | "info" }> = {
  scheduled: { label: "Scheduled", tone: "info" },
  sent: { label: "Sent", tone: "success" },
  cancelled: { label: "Cancelled" },
  skipped: { label: "Not sent", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
};
const SOURCE: Record<Reminder["source"], string> = { ai: "AI agent", person: "Staff", api: "Another system" };
const AUTO = "auto";

/** Plain words for the reasons the channels service records on a reminder it did not send. */
function reasonText(r: Reminder): string | undefined {
  if (!r.reason) return undefined;
  const i = r.reason.indexOf(": ");
  const text = i > 0 && /^[a-z_]+$/.test(r.reason.slice(0, i)) ? r.reason.slice(i + 2) : r.reason;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const zones = (): string[] => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const all = (Intl as any).supportedValuesOf?.("timeZone") as string[] | undefined;
    if (all?.length) return ["UTC", ...all.filter((z) => z !== "UTC")];
  } catch { /* older browsers */ }
  return ["UTC", "Asia/Riyadh", "Asia/Dubai", "Asia/Karachi", "Europe/London", "America/New_York"];
};

/**
 * Reminders: messages scheduled by an AI agent, staff or another system (a booking reminder, for
 * example) and sent over SMS, a WhatsApp template or e-mail. Quiet hours hold them until morning,
 * and customers who replied STOP, or numbers on a do-not-call list, are left out.
 */
export function RemindersSection({ tid, isAdmin, accounts }: { tid: string; isAdmin: boolean; accounts: MsgAccount[] }) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["channels", tid, "reminder_settings"], queryFn: () => svc<ReminderSettings>("channels", `tenants/${tid}/reminder_settings`) });
  const list = useQuery({ queryKey: ["channels", tid, "reminders"], queryFn: () => svc<{ items: Reminder[] }>("channels", `tenants/${tid}/reminders?limit=50`) });
  const cancel = useMutation({
    mutationFn: (r: Reminder) => svc<Reminder>("channels", `tenants/${tid}/reminders/${r.id}/cancel`, { method: "POST" }),
    onSuccess: () => { toast.success("Reminder cancelled"); qc.invalidateQueries({ queryKey: ["channels", tid, "reminders"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = list.data?.items ?? [];

  return (
    <section id="reminders" className="mt-10" aria-labelledby="reminders-h">
      <div className="mb-3">
        <h2 id="reminders-h" className="text-[16px] font-semibold">Reminders</h2>
        <p className="text-[13px] text-muted-fg">Messages scheduled for later, such as an appointment reminder an AI agent sets up during a call. They go out over SMS, a WhatsApp template or e-mail. Customers who replied STOP and numbers on a do-not-call list are skipped.</p>
      </div>
      <Card className="p-5">
        {settings.isLoading ? <div className="text-[13px] text-muted-fg">Loading…</div>
          : settings.error ? <p className="text-[13px] text-danger">{errorText(settings.error)}</p>
          : settings.data && <SettingsForm tid={tid} isAdmin={isAdmin} initial={settings.data} accounts={accounts} />}
      </Card>
      <h3 className="mb-2 mt-6 text-[14px] font-semibold">Recent reminders</h3>
      <Card>
        {list.isLoading ? <div className="p-6 text-[13px] text-muted-fg">Loading…</div>
          : list.error ? <EmptyState title="Reminders could not be loaded" description={errorText(list.error)} />
          : items.length === 0 ? <EmptyState icon={<BellRing />} title="No reminders yet" description="AI agents with the Schedule reminder action, and other systems through the API, add them here." />
          : (
            <div data-testid="reminders-table">
              <Table>
                <thead><tr><Th>Send at</Th><Th>Channel</Th><Th>To</Th><Th>Status</Th><Th>Set by</Th><Th>For</Th><Th className="w-24" /></tr></thead>
                <tbody>
                  {items.map((r) => {
                    const st = STATUS[r.status];
                    const why = r.status === "skipped" || r.status === "failed" ? reasonText(r) : undefined;
                    return (
                      <tr key={r.id} className="hover:bg-subtle/60">
                        <Td>
                          <div>{new Date(r.send_at).toLocaleString(undefined, { timeZone: displayZone() })}</div>
                          {r.status === "scheduled" && r.due_at !== r.send_at && <div className="text-[11.5px] text-muted-fg">After quiet hours: {new Date(r.due_at).toLocaleString(undefined, { timeZone: displayZone() })}</div>}
                          {r.sent_at && <div className="text-[11.5px] text-muted-fg">Sent {relative(r.sent_at)}</div>}
                        </Td>
                        <Td>{KIND_LABEL[r.channel] ?? r.channel}</Td>
                        <Td><div className="font-mono text-[12.5px]">{r.to}</div>{r.customer_name && <div className="text-[12px] text-muted-fg">{r.customer_name}</div>}</Td>
                        <Td><Badge tone={st.tone}>{st.label}</Badge>{why && <div className="mt-0.5 max-w-[16rem] text-[11.5px] text-muted-fg">{why}</div>}</Td>
                        <Td className="text-muted-fg">{SOURCE[r.source] ?? r.source}</Td>
                        <Td className="text-muted-fg">{r.ref_object ? <span>{r.ref_object.replace(/_/g, " ")} <span className="font-mono text-[12px]">{r.ref_id}</span></span> : "—"}</Td>
                        <Td>{r.status === "scheduled" && <Button size="sm" variant="ghost" loading={cancel.isPending && cancel.variables?.id === r.id} onClick={() => cancel.mutate(r)} aria-label={`Cancel reminder to ${r.to}`}>Cancel</Button>}</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          )}
      </Card>
    </section>
  );
}

function SettingsForm({ tid, isAdmin, initial, accounts }: { tid: string; isAdmin: boolean; initial: ReminderSettings; accounts: MsgAccount[] }) {
  const qc = useQueryClient();
  const [f, setF] = useState<ReminderSettings>(initial);
  useEffect(() => setF(initial), [initial]);
  const set = <K extends keyof ReminderSettings>(k: K, v: ReminderSettings[K]) => setF((p) => ({ ...p, [k]: v }));
  const save = useMutation({
    mutationFn: () => svc<ReminderSettings>("channels", `tenants/${tid}/reminder_settings`, { method: "PUT", body: f }),
    onSuccess: (s) => { toast.success(s.enabled ? "Reminder settings saved" : "Reminders are off"); qc.setQueryData(["channels", tid, "reminder_settings"], s); },
  });
  const err = save.error;
  const quiet = f.quiet_start !== f.quiet_end;
  const hasWhatsApp = accounts.some((a) => a.kind === "whatsapp");
  const pick = (kind: (typeof REMINDER_KINDS)[number]) => {
    const key = `${kind}_account_id` as const;
    const own = accounts.filter((a) => a.kind === kind);
    if (own.length === 0) return null;
    return (
      <Field key={kind} label={`${KIND_LABEL[kind]} sent from`} htmlFor={`rem-${kind}`} error={fe(err, key)}>
        <Select id={`rem-${kind}`} disabled={!isAdmin} value={f[key] || AUTO} onValueChange={(v) => set(key, v === AUTO ? "" : v)}
          options={[{ value: AUTO, label: own.length === 1 ? `${own[0].name} (the only one)` : "The only switched-on account" }, ...own.map((a) => ({ value: a.id, label: a.name + (a.enabled ? "" : " (off)") }))]} />
      </Field>
    );
  };

  return (
    <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }} aria-label="Reminder settings">
      <div className="flex items-start gap-3">
        <Switch id="rem-enabled" checked={f.enabled} disabled={!isAdmin} onCheckedChange={(v) => set("enabled", v)} />
        <label htmlFor="rem-enabled" className="text-[13.5px]">
          <span className="font-medium">Send reminders</span>
          <span className="block text-[12.5px] text-muted-fg">When off, scheduled reminders are not sent and are marked as not sent.</span>
        </label>
      </div>
      {err && !fe(err, "time_zone") && !fe(err, "quiet_start") && !fe(err, "whatsapp_template") && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Time zone" htmlFor="rem-tz" error={fe(err, "time_zone")}>
          <Select id="rem-tz" disabled={!isAdmin} value={f.time_zone} onValueChange={(v) => set("time_zone", v)} options={zones().map((z) => ({ value: z, label: z }))} />
        </Field>
        <Field label="Quiet from" htmlFor="rem-qs" hint="Nothing is sent between these times." error={fe(err, "quiet_start")}>
          <Input id="rem-qs" type="time" disabled={!isAdmin} value={f.quiet_start} onChange={(e) => set("quiet_start", e.target.value)} required />
        </Field>
        <Field label="Quiet until" htmlFor="rem-qe" hint={quiet ? "Held reminders go out at this time." : "Same times: no quiet hours."}>
          <Input id="rem-qe" type="time" disabled={!isAdmin} value={f.quiet_end} onChange={(e) => set("quiet_end", e.target.value)} required />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">{REMINDER_KINDS.map(pick)}</div>
      {hasWhatsApp && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="WhatsApp template" htmlFor="rem-wat" hint="An approved template with two body fields: the customer's name and the reminder text." error={fe(err, "whatsapp_template")}>
            <Input id="rem-wat" disabled={!isAdmin} value={f.whatsapp_template ?? ""} maxLength={512} placeholder="appointment_reminder" onChange={(e) => set("whatsapp_template", e.target.value.trim().toLowerCase())} />
          </Field>
          <Field label="Template language" htmlFor="rem-wal">
            <Input id="rem-wal" disabled={!isAdmin} value={f.whatsapp_language ?? ""} maxLength={16} placeholder="en" onChange={(e) => set("whatsapp_language", e.target.value.trim())} />
          </Field>
        </div>
      )}
      {isAdmin && <div className="flex justify-end"><Button type="submit" loading={save.isPending}>Save reminder settings</Button></div>}
    </form>
  );
}
