import { fromServer } from "@/i18n";
import { MobileAppTab } from "@/components/MobileSetup";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { toast } from "sonner";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, PasswordInput } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Avatar, PageHeader } from "@/components/ui/misc";
import { Badge } from "@/components/ui/badge";
import { TwoStepCard } from "@/components/TwoStep";
import { LanguageChoice } from "@/components/LanguageChoice";
import { api, ApiError, errorText, post } from "@/lib/api";
import { useMe } from "@/lib/session";
import { MIN_PASSWORD, ROLE_LABEL } from "@/lib/types";

export function AccountPage() {
  const { data: me } = useMe();
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // The company's password rules in words (migration 113); the plain minimum until they load.
  const rules = useQuery({ queryKey: ["password-rules"], queryFn: () => api<{ min_length: number; rules: string[] }>("/auth/password-rules") });
  const min = rules.data?.min_length ?? MIN_PASSWORD;
  if (!me) return null;
  const mismatch = again.length > 0 && next !== again;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== again) return;
    setBusy(true);
    setErr(null);
    try {
      await post("/auth/password", { current_password: cur, new_password: next });
      toast.success("Password changed. Your other browsers and apps are signed out.");
      setCur("");
      setNext("");
      setAgain("");
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  async function signOutElsewhere() {
    setLeaving(true);
    try {
      await post("/auth/sessions/revoke");
      toast.success("Signed out on every other browser and app");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setLeaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-6 py-8">
      <PageHeader title="Account" description="Your profile and sign-in settings." />
      <Card>
        <CardBody className="flex items-center gap-4">
          <Avatar name={me.user.display_name} size={52} />
          <div className="min-w-0">
            <div className="text-[16px] font-semibold">{me.user.display_name}</div>
            <div className="text-[13px] text-muted-fg">{me.user.email}</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {me.user.roles.map((r) => <Badge key={r} tone="primary">{ROLE_LABEL[r]}</Badge>)}
              {me.user.extension && <Badge>Extension {me.user.extension}</Badge>}
            </div>
          </div>
        </CardBody>
      </Card>
      <Card className="mt-5">
        <CardHeader title="Language" description="The language of the console in this browser. Screens that are not translated yet show in English." action={<LanguageChoice />} className="pb-4" />
      </Card>
      {me.user.tenant_id&&me.user.extension&&<details className="my-5 min-w-0" open={new URLSearchParams(location.search).has("mobile")}>
        <summary className="cursor-pointer rounded-xl border border-border bg-surface p-4 text-sm font-semibold text-primary">Mobile app · Set up a phone or manage devices</summary>
        <div className="mt-3"><MobileAppTab tid={me.user.tenant_id} userId={me.user.id} name={me.user.display_name} extension={me.user.extension} appsAllowed={null} canEdit company={me.tenants.find(t=>t.id===me.user.tenant_id)?.name??""}/></div>
      </details>}
      <Card className="mt-5">
        <CardHeader title="Reset password" description="Type your current password, then a new one. Changing it signs you out on your other browsers and apps." />
        <CardBody>
          <form onSubmit={submit} className="max-w-sm space-y-4">
            <Field label="Current password" htmlFor="cur" error={err?.fieldError("current_password")}>
              <PasswordInput id="cur" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} aria-invalid={!!err?.fieldError("current_password")} />
            </Field>
            <Field label="New password" htmlFor="new" error={err?.fieldError("new_password")} hint={(rules.data?.rules.map(fromServer) ?? [`At least ${min} characters`]).join(". ")}>
              <PasswordInput id="new" autoComplete="new-password" minLength={min} value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={!!err?.fieldError("new_password")} />
            </Field>
            <Field label="Confirm new password" htmlFor="again" error={mismatch ? "The two new passwords do not match" : undefined}>
              <PasswordInput id="again" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} aria-invalid={mismatch} />
            </Field>
            {err && !err.errors.length && <p className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
            <Button type="submit" loading={busy} disabled={!cur || next.length < min || next !== again}>Update password</Button>
          </form>
        </CardBody>
      </Card>
      <Card className="mt-5" data-testid="sign-out-everywhere">
        <CardHeader title="Signed in elsewhere" description="Lost a phone or used a shared computer? End every other session: browsers, the desktop and phone apps, and the Chrome extension. This browser stays signed in." />
        <CardBody>
          <Button variant="secondary" loading={leaving} onClick={signOutElsewhere}><LogOut className="h-4 w-4" />Sign out everywhere else</Button>
        </CardBody>
      </Card>
      <TwoStepCard />
    </div>
  );
}
