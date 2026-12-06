import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle, Bot, Eye, EyeOff, Headphones, ShieldCheck, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Logo } from "@/components/Logo";
import { api, ApiError } from "@/lib/api";
import { homePath } from "@/lib/session";
import type { Me } from "@/lib/types";

const FEATURES = [
  { icon: Bot, title: "AI agents first, people when it matters", text: "Every call can start with a governed AI agent and hand over with full context." },
  { icon: Headphones, title: "One desktop for every channel", text: "Live transcript, suggestions and customer context next to the call controls." },
  { icon: Workflow, title: "Describe an IVR, get a flow", text: "Build and test call flows in plain language, then publish with a staged rollout." },
];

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
  const [method, setMethod] = useState<Method>(() => remembered().method);
  const [tenant, setTenant] = useState(() => remembered().tenant);
  const [extension, setExtension] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const nav = useNavigate();
  const [params] = useSearchParams();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = method === "extension" ? { ...(company ? {} : { tenant: tenant.trim() }), extension: extension.trim(), password } : { email, password };
      await api("/auth/login", { method: "POST", body });
      try {
        localStorage.setItem(REMEMBER, JSON.stringify({ method, tenant: method === "extension" ? tenant.trim() : remembered().tenant }));
      } catch {
        /* private mode */
      }
      const me = await api<Me>("/auth/me");
      qc.setQueryData(["me"], me);
      const next = params.get("next");
      nav(next && next.startsWith("/") && !next.startsWith("//") ? next : homePath(me), { replace: true });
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
    <div className="grid min-h-screen lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <aside className="relative hidden overflow-hidden bg-[hsl(226_45%_9%)] p-12 text-white lg:flex lg:flex-col">
        <div className="pointer-events-none absolute -left-32 -top-40 h-[520px] w-[520px] rounded-full bg-indigo-600/30 blur-[120px]" />
        <div className="pointer-events-none absolute -bottom-48 right-[-120px] h-[480px] w-[480px] rounded-full bg-sky-500/20 blur-[120px]" />
        <div className="pointer-events-none absolute inset-0 opacity-[0.06] [background-image:linear-gradient(white_1px,transparent_1px),linear-gradient(90deg,white_1px,transparent_1px)] [background-size:44px_44px]" />
        <Logo light className="relative" />
        <div className="relative mt-auto max-w-lg">
          <p className="text-[13px] font-medium uppercase tracking-[0.14em] text-indigo-300">AI-first contact center and IP-PBX</p>
          <h1 className="mt-3 text-[34px] font-semibold leading-[1.15] tracking-tight">Every conversation, handled with intelligence.</h1>
          <ul className="mt-10 space-y-6">
            {FEATURES.map((f) => (
              <li key={f.title} className="flex gap-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/10 ring-1 ring-white/15">
                  <f.icon className="h-5 w-5 text-indigo-200" />
                </span>
                <div>
                  <p className="text-[14.5px] font-medium">{f.title}</p>
                  <p className="mt-0.5 text-[13.5px] text-slate-300">{f.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative mt-auto pt-12 text-[12px] text-slate-400">Runs on your own appliance. Your calls and data stay on site.</p>
      </aside>

      <main className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-[380px]">
          <Logo className="mb-10 lg:hidden" />
          <h2 className="text-[24px] font-semibold tracking-tight">{company ? `Sign in to ${company.name}` : "Sign in"}</h2>
          <p className="mt-1.5 text-[13.5px] text-muted-fg">
            {company
              ? "Use your work e-mail or your phone extension, with the password your administrator gave you."
              : "Use your work e-mail, or your company and phone extension, with the password your administrator gave you."}
          </p>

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
                {m === "email" ? "E-mail" : "Extension"}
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
              <Field label="Work e-mail" htmlFor="email">
                <Input id="email" type="email" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" className="h-10" />
              </Field>
            ) : (
              company ? (
                <Field label="Extension" htmlFor="extension" hint="Your phone extension, e.g. 1001">
                  <Input id="extension" inputMode="numeric" autoComplete="username" autoFocus required pattern="[0-9]{3,6}" maxLength={6} value={extension} onChange={(e) => setExtension(e.target.value.replace(/\D/g, ""))} placeholder="1001" className="h-10 font-mono" />
                </Field>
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
            <Button type="submit" size="lg" className="w-full" loading={busy} disabled={!password || (method === "email" ? !email : (!company && !tenant.trim()) || extension.length < 3)}>
              Sign in
            </Button>
          </form>

          <div className="mt-8 flex items-center gap-2 text-[12.5px] text-muted-fg">
            <ShieldCheck className="h-4 w-4 text-success" />
            Single sign-on (SAML, OIDC) arrives in a later release.
          </div>
        </div>
      </main>
    </div>
  );
}
