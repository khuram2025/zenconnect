import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { AlertCircle, Building2, Eye, EyeOff, LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Logo } from "@/components/Logo";
import { api, ApiError, post } from "@/lib/api";
import { homePath, useSignOut } from "@/lib/session";
import { NEW_COMPANY_MIN_PASSWORD, type Me } from "@/lib/types";

/** Suggests a short name from the company name: "Acme Trading LLC" gives "acme-trading-llc". */
const slugFrom = (name: string) =>
  name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 31);

/**
 * First start of an appliance. The system admin from the installer names the company and creates
 * its first admin account, then continues as that admin (who can have an extension like anyone).
 */
export function SetupPage() {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [domain, setDomain] = useState("");
  const [domainTouched, setDomainTouched] = useState(false);
  const [adminName, setAdminName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const nav = useNavigate();
  const signOut = useSignOut();

  const shortName = slugTouched ? slug : slugFrom(name);
  const sipDomain = domainTouched ? domain : shortName ? `${shortName}.local` : "";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      await post("/site/setup", { name, slug: shortName, sip_domain: sipDomain, admin: { display_name: adminName, email, password } });
      const me = await api<Me>("/auth/me");
      qc.setQueryData(["me"], me);
      qc.invalidateQueries({ queryKey: ["site"] });
      nav(homePath(me), { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.errors.length) {
        setErrors(Object.fromEntries(err.errors.map((x) => [x.field, x.message])));
        setError(err.detail ?? "Some fields need attention");
      } else setError(err instanceof ApiError ? (err.detail ?? err.title) : "Could not reach the server. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-start justify-center bg-muted/40 px-6 py-12">
      <div className="w-full max-w-[560px]">
        <div className="mb-8 flex items-center justify-between">
          <Logo />
          <Button variant="ghost" size="sm" onClick={signOut}><LogOut className="h-4 w-4" />Sign out</Button>
        </div>
        <h1 className="text-[24px] font-semibold tracking-tight">Set up your phone system</h1>
        <p className="mt-1.5 text-[13.5px] text-muted-fg">
          This appliance serves one company. Name it and create the first admin account. You will continue as that admin, and can give yourself an extension
          like everyone else. The installer's system account stays for recovery only.
        </p>

        <form onSubmit={submit} noValidate className="mt-6 space-y-5">
          {error && (
            <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2.5 text-[13px] text-danger">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              {error}
            </div>
          )}
          <Card className="space-y-4 p-5">
            <div className="flex items-center gap-2 text-[14px] font-semibold"><Building2 className="h-4 w-4 text-primary" />Company</div>
            <Field label="Company name" htmlFor="name" error={errors.name}>
              <Input id="name" autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Trading LLC" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Short name" htmlFor="slug" error={errors.slug} hint="Lower-case, used inside the system">
                <Input id="slug" autoCapitalize="none" spellCheck={false} value={shortName} onChange={(e) => { setSlug(e.target.value.toLowerCase()); setSlugTouched(true); }} placeholder="acme" className="font-mono" />
              </Field>
              <Field label="Phone domain" htmlFor="domain" error={errors.sip_domain} hint="Desk phones and apps register to it">
                <Input id="domain" autoCapitalize="none" spellCheck={false} value={sipDomain} onChange={(e) => { setDomain(e.target.value.toLowerCase()); setDomainTouched(true); }} placeholder="acme.local" className="font-mono" />
              </Field>
            </div>
          </Card>

          <Card className="space-y-4 p-5">
            <div className="text-[14px] font-semibold">Your admin account</div>
            <Field label="Your name" htmlFor="admin-name" error={errors["admin.display_name"]}>
              <Input id="admin-name" autoComplete="name" required value={adminName} onChange={(e) => setAdminName(e.target.value)} placeholder="Sara Khan" />
            </Field>
            <Field label="Work e-mail" htmlFor="admin-email" error={errors["admin.email"]}>
              <Input id="admin-email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="it@acme.com" />
            </Field>
            <Field label="Password" htmlFor="admin-password" error={errors["admin.password"]} hint={`At least ${NEW_COMPANY_MIN_PASSWORD} characters, with three of: lower-case letters, capitals, digits and symbols`}>
              <div className="relative">
                <Input id="admin-password" type={show ? "text" : "password"} autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="pr-10" />
                <button type="button" onClick={() => setShow(!show)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-fg hover:text-fg" aria-label={show ? "Hide password" : "Show password"}>
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </Field>
          </Card>

          <Button type="submit" size="lg" className="w-full" loading={busy} disabled={!name.trim() || !shortName || !sipDomain || !adminName.trim() || !email || password.length < NEW_COMPANY_MIN_PASSWORD}>
            Create company and continue
          </Button>
        </form>
      </div>
    </div>
  );
}
