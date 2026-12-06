import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ArrowRight, Building2, Phone, Plus, Users } from "lucide-react";
import { api, ApiError, post } from "@/lib/api";
import type { Page, PlatformTenant } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { relative } from "@/lib/format";
import { tenantPath } from "@/lib/session";

export function TenantsPage() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ["platform-tenants"], queryFn: () => api<Page<PlatformTenant>>("/platform/tenants") });

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        eyebrow="Platform"
        title="Tenants"
        description="Each tenant is a separate organisation with its own SIP domain, extensions, users and data, isolated at the database level."
        actions={<Button onClick={() => setOpen(true)}><Plus className="h-4 w-4" />New tenant</Button>}
      />
      {isLoading ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-40 rounded-xl" />)}</div>
      ) : !data?.items.length ? (
        <Card><EmptyState icon={<Building2 />} title="No tenants yet" description="Create the first organisation, then add its extensions and users." action={<Button onClick={() => setOpen(true)}><Plus className="h-4 w-4" />New tenant</Button>} /></Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data.items.map((t) => (
            <Link key={t.id} to={tenantPath(t, `overview`)} className="group">
              <Card className="h-full p-5 transition-all group-hover:-translate-y-0.5 group-hover:border-primary/40 group-hover:shadow-pop">
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 text-[15px] font-semibold text-white">{t.name.slice(0, 1)}</span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-semibold">{t.name}</div>
                    <div className="truncate font-mono text-[12.5px] text-muted-fg">{t.sip_domain ?? t.slug}</div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-fg transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                </div>
                <div className="mt-5 flex items-center gap-5 text-[13px] text-muted-fg">
                  <span className="inline-flex items-center gap-1.5"><Phone className="h-4 w-4" /><b className="font-semibold text-fg">{t.extension_count}</b> extensions</span>
                  <span className="inline-flex items-center gap-1.5"><Users className="h-4 w-4" /><b className="font-semibold text-fg">{t.user_count}</b> users</span>
                </div>
                <div className="mt-3 text-[12px] text-muted-fg">Created {relative(t.created_at)}</div>
              </Card>
            </Link>
          ))}
        </div>
      )}
      <NewTenantDialog
        open={open}
        onClose={() => setOpen(false)}
        onCreated={(t) => {
          toast.success(`${t.name} created`);
          qc.invalidateQueries({ queryKey: ["platform-tenants"] });
          qc.invalidateQueries({ queryKey: ["me"] });
        }}
      />
    </div>
  );
}

function NewTenantDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: PlatformTenant) => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [domain, setDomain] = useState("");
  const [touched, setTouched] = useState({ slug: false, domain: false });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) { setName(""); setSlug(""); setDomain(""); setTouched({ slug: false, domain: false }); setErr(null); }
  }, [open]);

  function onName(v: string) {
    setName(v);
    const s = v.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[^a-z]+/, "").slice(0, 31);
    if (!touched.slug) setSlug(s);
    if (!touched.domain) setDomain(s ? `${s}.local` : "");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const t = await post<PlatformTenant>("/platform/tenants", { name, slug, sip_domain: domain });
      onCreated(t);
      onClose();
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title="New tenant"
      description="The SIP domain is what phones use as their domain or realm."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="tenant-form" loading={busy} disabled={!name || !slug || !domain}>Create tenant</Button></>}
    >
      <form id="tenant-form" onSubmit={submit} className="space-y-4">
        {err && !err.errors.length && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{err.status === 409 ? "A tenant with this short name or SIP domain already exists." : (err.detail ?? err.title)}</p>}
        <Field label="Organisation name" htmlFor="t-name" error={err?.fieldError("name")}>
          <Input id="t-name" value={name} onChange={(e) => onName(e.target.value)} placeholder="e.g. Gulf Logistics" autoFocus />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Short name" htmlFor="t-slug" error={err?.fieldError("slug")} hint={`Lower case. Console address: /${slug || "acme"}/overview`}>
            <Input id="t-slug" value={slug} onChange={(e) => { setSlug(e.target.value); setTouched((t) => ({ ...t, slug: true })); }} className="font-mono" aria-invalid={!!err?.fieldError("slug")} />
          </Field>
          <Field label="SIP domain" htmlFor="t-domain" error={err?.fieldError("sip_domain")} hint="e.g. pbx.company.com">
            <Input id="t-domain" value={domain} onChange={(e) => { setDomain(e.target.value); setTouched((t) => ({ ...t, domain: true })); }} className="font-mono" aria-invalid={!!err?.fieldError("sip_domain")} />
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
