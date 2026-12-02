import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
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

export function LoginPage() {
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
      await api("/auth/login", { method: "POST", body: { email, password } });
      const me = await api<Me>("/auth/me");
      qc.setQueryData(["me"], me);
      const next = params.get("next");
      nav(next && next.startsWith("/") && !next.startsWith("//") ? next : homePath(me), { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? (err.detail ?? err.title) : "Could not reach the server. Check your connection.");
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
          <h2 className="text-[24px] font-semibold tracking-tight">Sign in</h2>
          <p className="mt-1.5 text-[13.5px] text-muted-fg">Use the e-mail and password your administrator gave you.</p>

          <form onSubmit={submit} className="mt-8 space-y-4" noValidate>
            {error && (
              <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2.5 text-[13px] text-danger">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                {error}
              </div>
            )}
            <Field label="Work e-mail" htmlFor="email">
              <Input id="email" type="email" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" className="h-10" />
            </Field>
            <Field label="Password" htmlFor="password">
              <div className="relative">
                <Input id="password" type={show ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="h-10 pr-10" />
                <button type="button" onClick={() => setShow(!show)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-fg hover:text-fg" aria-label={show ? "Hide password" : "Show password"}>
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </Field>
            <Button type="submit" size="lg" className="w-full" loading={busy} disabled={!email || !password}>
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
