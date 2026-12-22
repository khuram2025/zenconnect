import { LanguageChoice } from "@/components/LanguageChoice";
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, Eye, EyeOff, Mail, Phone, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Check, Building2, Headphones } from "lucide-react";

import { MfaSignIn } from "@/components/TwoStep";
import { SSO_ERROR_TEXT, SsoButtons } from "@/components/SsoSettings";
import { api, ApiError } from "@/lib/api";
import { homePath } from "@/lib/session";
import type { Me } from "@/lib/types";


type Method = "email" | "extension";
const REMEMBER = "zc.login";
function remembered(): { method: Method; tenant: string } {
  try {
    const v = JSON.parse(localStorage.getItem(REMEMBER) ?? "{}") as { method?: string; tenant?: string };
    return { method: v.method === "extension" ? "extension" : "email", tenant: typeof v.tenant === "string" ? v.tenant : "" };
  } catch {
    return { method: "email", tenant: "" };
  }
}

/** GET /site: on an appliance, the one company (so no company code is needed to sign in). */
export interface SiteInfo { deployment: "appliance" | "multi"; company: { name: string; slug: string } | null; setup_needed: boolean }

export function LoginPage() {
  const site = useQuery({ queryKey: ["site"], queryFn: () => api<SiteInfo>("/site"), staleTime: 60_000, retry: 1 });
  const company = site.data?.deployment === "appliance" ? site.data.company : null;
  const [params] = useSearchParams();
  const slug = params.get("tenant")?.trim().toLowerCase() ?? "";
  const requested = /^[a-z0-9][a-z0-9.-]{0,252}$/.test(slug) ? slug : "";
  const [method, setMethod] = useState<Method>(() => requested ? "extension" : remembered().method);
  const [tenant, setTenant] = useState(() => requested || remembered().tenant);
  // On an appliance the extension is looked up in its company; a lab or migrated box can hold other companies too,
  // so the company code can still be typed ("Extension in another company?").
  const [companyOverride, setOtherCompany] = useState<boolean | null>(null);
  const otherCompany = companyOverride ?? (!!tenant && tenant.toLowerCase() !== company?.slug.toLowerCase());
  const askCompany = !company || otherCompany;
  const [extension, setExtension] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);

  // Single sign-on came back without signing in (routes/sso.ts sends ?sso_error=<reason>).
  const [error, setError] = useState<string | null>(() => { const e = params.get("sso_error"); return e ? (SSO_ERROR_TEXT[e] ?? SSO_ERROR_TEXT.failed!) : null; });
  const [busy, setBusy] = useState(false);
  // Second sign-in step (ADR 0035): the password was right and a code is needed (or must be set up).
  const [mfa, setMfa] = useState<{ kind: "verify" | "setup"; token: string } | null>(null);
  const qc = useQueryClient();
  const nav = useNavigate();

  async function enter() {
    const me = await api<Me>("/auth/me");
    qc.setQueryData(["me"], me);
    const next = params.get("next");
    nav(next && next.startsWith("/") && !next.startsWith("//") ? next : homePath(me), { replace: true });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = method === "extension" ? { ...(askCompany ? { tenant: tenant.trim() } : {}), extension: extension.trim(), password } : { email, password };
      const r = await api<{ ok: boolean; mfa?: "verify" | "setup"; mfa_token?: string }>("/auth/login", { method: "POST", body });
      try {
        localStorage.setItem(REMEMBER, JSON.stringify({ method, tenant: method === "extension" ? (askCompany ? tenant.trim() : "") : remembered().tenant }));
      } catch {
        /* private mode */
      }
      if (r?.mfa && r.mfa_token) {
        setPassword("");
        setMfa({ kind: r.mfa, token: r.mfa_token });
        return;
      }
      await enter();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.errors.length && err.status === 422
            ? err.errors.map((x) => x.message).join(". ")
            : (err.detail ?? err.title)
          : "Could not reach the server. Check your connection.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="zc-login studio-login">
      <aside className="studio-intro">
        <div className="studio-word"><i aria-hidden="true">Z</i>ZenConnect</div>
        <section>
          <h1>Your phone, chat and contact center in one app</h1>
          <p>Sign in with your work account to reach your team and take calls.</p>
          <ol>
            <li className={!site.data ? "current" : ""}><span>{site.data ? <Check size={16}/> : 1}</span><div>Connect to your company<small>{site.data ? location.host : "Checking the server"}</small></div></li>
            <li className={site.data && !mfa ? "current" : ""}><span>{mfa ? <Check size={16}/> : 2}</span><div>Sign in<small>Work email or extension</small></div></li>
            <li className={mfa ? "current" : ""}><span>3</span><div>Two-step check<small>When required by your company</small></div></li>
            <li><span><Headphones size={16}/></span><div>Headset and alerts<small>Available in phone settings after sign-in</small></div></li>
          </ol>
        </section>
        <footer>ZenConnect for web</footer>
      </aside>
      <main>
        <div className="w-full min-w-0 max-w-[460px]">
          <div className="studio-word lg:hidden"><i aria-hidden="true">Z</i>ZenConnect</div>
          <div className="studio-company">
            <span><Building2 size={19}/></span>
            <div><b>{method==="extension" && askCompany ? tenant.trim() || "Select company" : company?.name || "ZenConnect"}</b><small>{location.host}</small></div>
            {!mfa && company && <button type="button" aria-label={otherCompany ? "Use "+company.name+" · Extension at "+company.name : "Change · Extension in another company?"} onClick={()=>{setError(null);setOtherCompany(!otherCompany);setTenant("");setMethod("extension")}}>{otherCompany ? "Use "+company.name : "Change"}</button>}
          </div>
          {mfa ? (
            <MfaSignIn kind={mfa.kind} token={mfa.token} onDone={enter} onRestart={(why) => { setMfa(null); setError(why ?? null); }} />
          ) : (<>
          <h2>Welcome back</h2>
          <p className="mt-1.5 text-sm text-muted-fg">Sign in to your workspace</p>
          <SsoButtons company={askCompany ? tenant.trim() || null : null} next={params.get("next")} />
          <div role="radiogroup" aria-label="Sign in with" className="mt-6 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
            {(["email", "extension"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={method === m}
                tabIndex={method === m ? 0 : -1}
                data-testid={`login-${m}`}
                onClick={() => { setMethod(m); setError(null); }}
                onKeyDown={(e) => {
                  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
                    e.preventDefault();
                    const next = m === "email" ? "extension" : "email";
                    setMethod(next);
                    setError(null);
                    (e.currentTarget.parentElement?.querySelector(`[data-testid=login-${next}]`) as HTMLElement | null)?.focus();
                  }
                }}
                className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${method === m ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg"}`}
              >
                {m === "email" ? <><Mail size={16}/>Email</> : <><Phone size={16}/>Extension</>}
              </button>
            ))}
          </div>

          <form onSubmit={submit} className="mt-6 space-y-4" noValidate>
            {error && (
              <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2.5 text-[13px] text-danger">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                {error}
              </div>
            )}
            {method === "email" ? (
              <Field label="Work email" htmlFor="email">
                <Input id="email" type="email" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" className="h-10" />
              </Field>
            ) : (
              !askCompany ? (
                <div>
                  <Field label="Extension" htmlFor="extension" hint={`Your phone extension at ${company!.name}, e.g. 1001`}>
                    <Input id="extension" inputMode="numeric" autoComplete="username" autoFocus required pattern="[0-9]{3,6}" maxLength={6} value={extension} onChange={(e) => setExtension(e.target.value.replace(/\D/g, ""))} placeholder="1001" className="h-10 font-mono" />
                  </Field>
                </div>
              ) : (
                <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-3">
                  <Field label="Company" htmlFor="tenant" hint="Code or phone domain, e.g. acme">
                    <Input id="tenant" autoComplete="organization" autoCapitalize="none" spellCheck={false} autoFocus={!tenant} required value={tenant} onChange={(e) => setTenant(e.target.value)} placeholder="acme" className="h-10" />
                  </Field>
                  <Field label="Extension" htmlFor="extension">
                    <Input id="extension" inputMode="numeric" autoComplete="username" autoFocus={!!tenant} required pattern="[0-9]{3,6}" maxLength={6} value={extension} onChange={(e) => setExtension(e.target.value.replace(/\D/g, ""))} placeholder="1001" className="h-10 font-mono" />
                  </Field>
                </div>
              )
            )}
            <Field label="Password" htmlFor="password">
              <div className="relative">
                <Input id="password" type={show ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="h-10 pr-10" />
                <button type="button" onClick={() => setShow(!show)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-fg hover:text-fg" aria-label={show ? "Hide password" : "Show password"}>
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </Field>
            <div className="flex justify-end"><a href="/forgot-password" className="text-sm font-medium text-primary">Forgot password?</a></div>
            <Button type="submit" size="lg" className="w-full" loading={busy} disabled={!password || (method === "email" ? !email : (askCompany && !tenant.trim()) || extension.length < 3)}>
              Sign in
            </Button>
          </form>



          <div className="mt-8 flex items-center gap-2 text-[12.5px] text-muted-fg">
            <ShieldCheck className="h-4 w-4 text-success" />
            Need access? Contact your system administrator.
          </div>
          </>)}
          <LanguageChoice className="mt-6" />
        </div>
      </main>
    </div>
  );
}
