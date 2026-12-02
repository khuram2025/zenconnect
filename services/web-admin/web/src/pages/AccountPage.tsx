import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Avatar, PageHeader } from "@/components/ui/misc";
import { Badge } from "@/components/ui/badge";
import { ApiError, post } from "@/lib/api";
import { useMe } from "@/lib/session";
import { ROLE_LABEL } from "@/lib/types";

export function AccountPage() {
  const { data: me } = useMe();
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me) return null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await post("/auth/password", { current_password: cur, new_password: next });
      toast.success("Password changed");
      setCur("");
      setNext("");
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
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
        <CardHeader title="Change password" description="At least 12 characters, mixing letters with numbers or symbols." />
        <CardBody>
          <form onSubmit={submit} className="max-w-sm space-y-4">
            <Field label="Current password" htmlFor="cur" error={err?.fieldError("current_password")}>
              <Input id="cur" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} aria-invalid={!!err?.fieldError("current_password")} />
            </Field>
            <Field label="New password" htmlFor="new" error={err?.fieldError("new_password")}>
              <Input id="new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={!!err?.fieldError("new_password")} />
            </Field>
            {err && !err.errors.length && <p className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
            <Button type="submit" loading={busy} disabled={!cur || !next}>Update password</Button>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}
