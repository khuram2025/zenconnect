// Password and session rules (build plan P6-05 third part, ADR 0035 s7). Server: routes/sign-in-policy.ts.
import { displayZone } from "@/lib/zone";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { LockOpen } from "lucide-react";
import { api, ApiError, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/misc";

export interface SignInPolicy {
  min_length: number; require_mix: boolean; block_common: boolean; history_count: number;
  lockout_attempts: number; lockout_minutes: number; idle_minutes: number | null; max_session_hours: number | null;
  updated_at: string | null; default_idle_minutes: number; app_token_days: number; summary: string[];
  locked: { id: string; email: string; display_name: string; locked_until: string }[];
}

/** The form keeps numbers as text so a field can be empty while typing; "" means "not set" for the optional ones. */
type Draft = Record<"min_length" | "history_count" | "lockout_attempts" | "lockout_minutes" | "idle_minutes" | "max_session_hours", string> & {
  require_mix: boolean; block_common: boolean;
};
const toDraft = (p: SignInPolicy): Draft => ({
  min_length: String(p.min_length), history_count: String(p.history_count), lockout_attempts: String(p.lockout_attempts),
  lockout_minutes: String(p.lockout_minutes), idle_minutes: p.idle_minutes == null ? "" : String(p.idle_minutes),
  max_session_hours: p.max_session_hours == null ? "" : String(p.max_session_hours), require_mix: p.require_mix, block_common: p.block_common,
});
const num = (s: string) => (s.trim() === "" ? null : Number(s));
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit", minute: "2-digit" });
const duration = (mins: number) => (mins % 1440 === 0 ? `${mins / 1440} day${mins === 1440 ? "" : "s"}` : mins % 60 === 0 ? `${mins / 60} hour${mins === 60 ? "" : "s"}` : `${mins} minutes`);

/** readOnly: an auditor (migration 116) sees the rules; the server refuses changes anyway. */
export function SignInRulesCard({ tid, readOnly = false }: { tid: string; readOnly?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["sign-in-policy", tid], queryFn: () => api<SignInPolicy>(`/tenants/${tid}/sign-in-policy`) });
  const [d, setD] = useState<Draft | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q.data) setD(toDraft(q.data)); }, [q.data]);
  const p = q.data;
  const dirty = !!p && !!d && JSON.stringify(toDraft(p)) !== JSON.stringify(d);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => (x ? { ...x, [k]: v } : x));

  async function save() {
    if (!d) return;
    setBusy(true);
    setErr(null);
    try {
      const body = {
        min_length: Number(d.min_length), require_mix: d.require_mix, block_common: d.block_common, history_count: Number(d.history_count),
        lockout_attempts: Number(d.lockout_attempts), lockout_minutes: Number(d.lockout_minutes),
        idle_minutes: num(d.idle_minutes), max_session_hours: num(d.max_session_hours),
      };
      const r = await api<SignInPolicy>(`/tenants/${tid}/sign-in-policy`, { method: "PUT", body });
      qc.setQueryData(["sign-in-policy", tid], r);
      toast.success("Sign-in rules saved. They apply to new passwords and new sign-ins.");
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
      else toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function unlock(u: SignInPolicy["locked"][number]) {
    try {
      await post(`/tenants/${tid}/users/${u.id}/unlock`);
      toast.success(`${u.display_name} can sign in again`);
      await qc.invalidateQueries({ queryKey: ["sign-in-policy", tid] });
      await qc.invalidateQueries({ queryKey: ["users", tid] });
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  const fe = (k: string) => err?.fieldError(k);
  return (
    <Card className="mt-5" data-testid="sign-in-rules">
      <CardHeader title="Passwords and sessions" description="Rules for passwords people type, what happens after wrong ones, and how long a sign-in lasts. Stricter rules apply to new passwords; current ones keep working until changed." />
      <CardBody>
        {!p || !d ? <Skeleton className="h-40" /> : (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <fieldset disabled={readOnly} className="min-w-0 space-y-6">
            <fieldset className="space-y-4">
              <legend className="mb-2 text-[13.5px] font-semibold">Passwords</legend>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Shortest password" htmlFor="pol-min" hint="Characters, 5 to 64" error={fe("min_length")}>
                  <Input id="pol-min" type="number" inputMode="numeric" min={5} max={64} value={d.min_length} onChange={(e) => set("min_length", e.target.value)} aria-invalid={!!fe("min_length")} />
                </Field>
                <Field label="Earlier passwords refused" htmlFor="pol-hist" hint="0 lets people reuse any; up to 24" error={fe("history_count")}>
                  <Input id="pol-hist" type="number" inputMode="numeric" min={0} max={24} value={d.history_count} onChange={(e) => set("history_count", e.target.value)} aria-invalid={!!fe("history_count")} />
                </Field>
              </div>
              <div className="flex items-start gap-3">
                <Switch id="pol-mix" checked={d.require_mix} onCheckedChange={(v) => set("require_mix", v)} />
                <label htmlFor="pol-mix" className="text-[13.5px]">
                  <span className="font-medium">Mix of characters</span>
                  <span className="block text-[12.5px] text-muted-fg">At least three of: lower-case letters, capitals, digits and symbols.</span>
                </label>
              </div>
              <div className="flex items-start gap-3">
                <Switch id="pol-common" checked={d.block_common} onCheckedChange={(v) => set("block_common", v)} />
                <label htmlFor="pol-common" className="text-[13.5px]">
                  <span className="font-medium">Refuse easy guesses</span>
                  <span className="block text-[12.5px] text-muted-fg">Well-known passwords, runs like abcd or 1234, and the person's own name, e-mail or the company's name.</span>
                </label>
              </div>
            </fieldset>

            <fieldset className="space-y-4">
              <legend className="mb-2 text-[13.5px] font-semibold">Wrong passwords</legend>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Lock the account after" htmlFor="pol-lock" hint="Wrong passwords in a row; 0 never locks, else 3 to 50" error={fe("lockout_attempts")}>
                  <Input id="pol-lock" type="number" inputMode="numeric" min={0} max={50} value={d.lockout_attempts} onChange={(e) => set("lockout_attempts", e.target.value)} aria-invalid={!!fe("lockout_attempts")} />
                </Field>
                <Field label="Lock for" htmlFor="pol-lockmin" hint="Minutes, up to 1440. An administrator can unlock sooner." error={fe("lockout_minutes")}>
                  <Input id="pol-lockmin" type="number" inputMode="numeric" min={1} max={1440} value={d.lockout_minutes} disabled={d.lockout_attempts === "0"} onChange={(e) => set("lockout_minutes", e.target.value)} aria-invalid={!!fe("lockout_minutes")} />
                </Field>
              </div>
            </fieldset>

            <fieldset className="space-y-4">
              <legend className="mb-2 text-[13.5px] font-semibold">Console sessions</legend>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Sign out after idle" htmlFor="pol-idle" hint={`Minutes, 5 to 10080. Empty: the appliance default, ${duration(p.default_idle_minutes)}.`} error={fe("idle_minutes")}>
                  <Input id="pol-idle" type="number" inputMode="numeric" min={5} max={10080} placeholder={String(p.default_idle_minutes)} value={d.idle_minutes} onChange={(e) => set("idle_minutes", e.target.value)} aria-invalid={!!fe("idle_minutes")} />
                </Field>
                <Field label="Longest session" htmlFor="pol-max" hint="Hours after signing in, even when busy; 1 to 720. Empty: no limit." error={fe("max_session_hours")}>
                  <Input id="pol-max" type="number" inputMode="numeric" min={1} max={720} value={d.max_session_hours} onChange={(e) => set("max_session_hours", e.target.value)} aria-invalid={!!fe("max_session_hours")} />
                </Field>
              </div>
              <p className="text-[12.5px] text-muted-fg">
                Phone and desktop apps stay signed in for {p.app_token_days} days without use so calls keep ringing; a password change or Sign out everywhere ends them too.
              </p>
            </fieldset>

            {err && !err.errors.length && <p className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" loading={busy} disabled={!dirty}>Save rules</Button>
              {dirty && <Button type="button" variant="ghost" onClick={() => { setD(toDraft(p)); setErr(null); }}>Undo changes</Button>}
            </div>

            <div className="border-t border-border pt-4">
              <div className="text-[13.5px] font-semibold">Locked right now</div>
              {p.locked.length === 0 ? (
                <p className="mt-1 text-[13px] text-muted-fg">Nobody.</p>
              ) : (
                <ul className="mt-2 divide-y divide-border">
                  {p.locked.map((u) => (
                    <li key={u.id} className="flex flex-wrap items-center gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium">{u.display_name}</div>
                        <div className="text-[12.5px] text-muted-fg">{u.email} · until {time(u.locked_until)}</div>
                      </div>
                      <Button type="button" variant="ghost" size="sm" onClick={() => unlock(u)}><LockOpen className="h-4 w-4" />Unlock</Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            </fieldset>
          </form>
        )}
      </CardBody>
    </Card>
  );
}
