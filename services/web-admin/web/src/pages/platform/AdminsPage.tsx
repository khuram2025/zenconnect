import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Shield } from "lucide-react";
import { api, ApiError, post } from "@/lib/api";
import type { Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Avatar, CopyField, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { relative } from "@/lib/format";
import { isAppliance, useMe } from "@/lib/session";

interface Admin { id: string; email: string; display_name: string; disabled: boolean; last_login_at: string | null; created_at: string }

export function AdminsPage() {
  const appliance = isAppliance(useMe().data);
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ["platform-admins"], queryFn: () => api<Page<Admin>>("/platform/admins") });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<{ email: string; password: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ email: string; initial_password: string }>("/platform/admins", { email, display_name: name });
      setOpen(false);
      setSecret({ email: r.email, password: r.initial_password });
      setName("");
      setEmail("");
      qc.invalidateQueries({ queryKey: ["platform-admins"] });
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <PageHeader
        eyebrow={appliance ? "System" : "Platform"}
        title={appliance ? "System admins" : "Platform admins"}
        description={appliance
          ? "Recovery accounts for this appliance, like the one from the installer. They can manage everything but have no extension; day-to-day admins are company users with the Admin role. Keep this list short."
          : "People who can create tenants and manage any of them. Keep this list short."} actions={<Button onClick={() => setOpen(true)}><Plus className="h-4 w-4" />Add admin</Button>} />
      <Card>
        {isLoading ? (
          <div className="space-y-2 p-5"><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
        ) : !data?.items.length ? (
          <EmptyState icon={<Shield />} title="No platform admins" />
        ) : (
          <Table>
            <thead><tr><Th>Name</Th><Th>Status</Th><Th>Last sign-in</Th><Th>Added</Th></tr></thead>
            <tbody>
              {data.items.map((a) => (
                <tr key={a.id}>
                  <Td><div className="flex items-center gap-3"><Avatar name={a.display_name} /><div><div className="font-medium">{a.display_name}</div><div className="text-[12.5px] text-muted-fg">{a.email}</div></div></div></Td>
                  <Td>{a.disabled ? <Badge>Disabled</Badge> : <Badge tone="success">Active</Badge>}</Td>
                  <Td className="text-muted-fg">{relative(a.last_login_at)}</Td>
                  <Td className="text-muted-fg">{relative(a.created_at)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <Dialog open={open} onOpenChange={setOpen} title="Add platform admin" description="They can manage every tenant. A temporary password is shown once." footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" form="admin-form" loading={busy} disabled={!name || !email}>Add admin</Button></>}>
        <form id="admin-form" onSubmit={submit} className="space-y-4">
          {err && !err.errors.length && <p className="text-[13px] text-danger">{err.status === 409 ? "Someone already uses this e-mail address." : (err.detail ?? err.title)}</p>}
          <Field label="Full name" htmlFor="a-name" error={err?.fieldError("display_name")}><Input id="a-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
          <Field label="E-mail" htmlFor="a-email" error={err?.fieldError("email")}><Input id="a-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        </form>
      </Dialog>
      <Dialog open={!!secret} onOpenChange={(v) => !v && setSecret(null)} title="Admin added" description="Share these details securely. The password is shown only once." footer={<Button onClick={() => setSecret(null)}>Done</Button>}>
        {secret && <div className="space-y-3"><CopyField label="Sign-in e-mail" value={secret.email} mono={false} /><CopyField label="Temporary password" value={secret.password} secret /></div>}
      </Dialog>
    </div>
  );
}
