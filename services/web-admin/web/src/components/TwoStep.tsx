// Two-step sign-in pieces (build plan P6-05, ADR 0035): the set-up key with its QR code, the recovery codes,
// the code box, the Account page card and the code step of the sign-in page.
import { useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertCircle, ArrowLeft, Check, Copy, Download, KeyRound, ShieldCheck, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input, PasswordInput } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ApiError, api, errorText, post } from "@/lib/api";
import { qrPath } from "@/lib/qr";

export interface MfaStatus { enrolled: boolean; required: boolean; setup_started: boolean; recovery_codes_left: number }
export interface MfaSetupKey { secret: string; otpauth_uri: string }

const groups = (s: string) => s.replace(/(.{4})/g, "$1 ").trim();

/** "On", with the green shield (the success badge's text is too faint on dark cards for small type). */
export function MfaOn() {
  return <span className="inline-flex items-center gap-1 text-[12.5px] font-medium"><ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden />On</span>;
}

/** The QR code an authenticator app scans, drawn here (nothing is sent anywhere to make it). */
export function QrCode({ text, label }: { text: string; label: string }) {
  const q = useMemo(() => qrPath(text), [text]);
  if (!q) return null;
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${q.size} ${q.size}`} shapeRendering="crispEdges" className="h-44 w-44 rounded-lg border border-border bg-white">
      <path d={q.d} fill="#000" />
    </svg>
  );
}

/** The set-up key, wrapping on narrow screens (a one-line copy field would push a phone's page sideways). */
function KeyBox({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <div>
      <div className="mb-1 text-[12px] font-medium text-muted-fg" id="mfa-key-label">Set-up key</div>
      <div className="flex items-start gap-2 rounded-lg border border-border bg-subtle px-3 py-2">
        <code aria-labelledby="mfa-key-label" className="min-w-0 flex-1 break-words font-mono text-[13.5px] tracking-wide">{value}</code>
        <button type="button" className="rounded-md p-1 text-muted-fg hover:bg-muted hover:text-fg" aria-label="Copy set-up key" onClick={async () => {
          await navigator.clipboard?.writeText(value.replace(/ /g, "")).catch(() => {});
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        }}>{done ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}</button>
      </div>
    </div>
  );
}

/** Scan the code, or type the key into the app. */
export function SetupKey({ setup }: { setup: MfaSetupKey }) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start" data-testid="mfa-setup-key">
      <QrCode text={setup.otpauth_uri} label="QR code for your authenticator app" />
      <div className="min-w-0 flex-1 space-y-3 text-[13px]">
        <p>Open an authenticator app on your phone (for example Microsoft Authenticator, Google Authenticator or 1Password), add an account and scan the code.</p>
        <p className="text-muted-fg">Cannot scan? Choose to enter a key instead, and type this one. It is time-based, with 6 digits.</p>
        <KeyBox value={groups(setup.secret)} />
        <a href={setup.otpauth_uri} className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-primary hover:underline">
          <Smartphone className="h-3.5 w-3.5" />Open in an authenticator app on this device
        </a>
      </div>
    </div>
  );
}

/** Ten one-time codes for when the phone is not at hand. Shown once. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join("\n");
  return (
    <div data-testid="mfa-recovery-codes">
      <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2.5 text-[13px]">
        Save these recovery codes somewhere safe, such as a password manager. Each one signs you in once if your phone is not at hand. They are shown only now.
      </div>
      <ul className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border border-border bg-subtle px-4 py-3 font-mono text-[14px]" aria-label="Recovery codes">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <div className="mt-3 flex gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={async () => {
          await navigator.clipboard?.writeText(text).catch(() => {});
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        }}>{copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}Copy all</Button>
        <Button type="button" variant="secondary" size="sm" onClick={() => {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([`ZenConnect recovery codes\n\n${text}\n`], { type: "text/plain" }));
          a.download = "zenconnect-recovery-codes.txt";
          a.click();
          URL.revokeObjectURL(a.href);
        }}><Download className="h-4 w-4" />Download</Button>
      </div>
    </div>
  );
}

export function CodeInput({ id, value, onChange, autoFocus, invalid }: { id: string; value: string; onChange: (v: string) => void; autoFocus?: boolean; invalid?: boolean }) {
  return (
    <div>
      <Input id={id} inputMode="numeric" autoComplete="one-time-code" autoFocus={autoFocus} maxLength={7} placeholder="123456"
        value={value} onChange={(e) => onChange(e.target.value.replace(/[^\d ]/g, ""))} aria-invalid={invalid}
        className="h-10 w-40 font-mono text-[16px] tracking-[0.2em]" />
    </div>
  );
}
const codeOk = (c: string) => /^\d{6}$/.test(c.replace(/\s/g, ""));

/** Account page: turn two-step sign-in on or off, and renew recovery codes. */
export function TwoStepCard() {
  const qc = useQueryClient();
  const st = useQuery({ queryKey: ["mfa"], queryFn: () => api<MfaStatus>("/auth/mfa") });
  const [stage, setStage] = useState<"idle" | "password" | "scan" | "codes" | "disable" | "renew">("idle");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<MfaSetupKey | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reset = () => { setStage("idle"); setPassword(""); setCode(""); setSetup(null); setErr(null); };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const s = st.data;

  const begin = (e: FormEvent) => { e.preventDefault(); void run(async () => { setSetup(await post<MfaSetupKey>("/auth/mfa/setup", { password })); setPassword(""); setStage("scan"); }); };
  const confirm = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    const r = await post<{ recovery_codes: string[] }>("/auth/mfa/confirm", { code });
    setCodes(r.recovery_codes); setCode(""); setStage("codes");
    toast.success("Two-step sign-in is on");
    void qc.invalidateQueries({ queryKey: ["mfa"] });
  }); };
  const renew = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    const r = await post<{ recovery_codes: string[] }>("/auth/mfa/recovery-codes", { code });
    setCodes(r.recovery_codes); setCode(""); setStage("codes");
    void qc.invalidateQueries({ queryKey: ["mfa"] });
  }); };
  const disable = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    await post("/auth/mfa/disable", { password, code });
    toast.success("Two-step sign-in is off");
    reset();
    void qc.invalidateQueries({ queryKey: ["mfa"] });
  }); };

  return (
    <Card className="mt-5" data-testid="mfa-card">
      <CardHeader
        title="Two-step sign-in"
        description="After your password, enter a 6-digit code from an authenticator app on your phone. Someone who learns your password still cannot sign in."
        action={s && (s.enrolled ? <MfaOn /> : <Badge tone={s.required ? "warning" : "neutral"}>{s.required ? "Required" : "Off"}</Badge>)}
      />
      <CardBody className="space-y-4">
        {err && <div role="alert" className="flex items-start gap-2 text-[13px] text-danger"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{err}</div>}
        {!s ? null : stage === "codes" ? (
          <>
            <RecoveryCodes codes={codes} />
            <Button onClick={reset}>Done</Button>
          </>
        ) : stage === "password" ? (
          <form onSubmit={begin} className="max-w-sm space-y-4">
            <Field label="Your password" htmlFor="mfa-pw" hint="To make sure it is you">
              <PasswordInput id="mfa-pw" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <div className="flex gap-2"><Button type="submit" loading={busy} disabled={!password}>Continue</Button><Button type="button" variant="ghost" onClick={reset}>Cancel</Button></div>
          </form>
        ) : stage === "scan" && setup ? (
          <form onSubmit={confirm} className="space-y-4">
            <SetupKey setup={setup} />
            <Field label="Code from the app" htmlFor="mfa-code"><CodeInput id="mfa-code" value={code} onChange={setCode} /></Field>
            <div className="flex gap-2"><Button type="submit" loading={busy} disabled={!codeOk(code)}>Turn on</Button><Button type="button" variant="ghost" onClick={reset}>Cancel</Button></div>
          </form>
        ) : stage === "renew" ? (
          <form onSubmit={renew} className="max-w-sm space-y-4">
            <Field label="Code from the app" htmlFor="mfa-renew" hint="Your old recovery codes stop working"><CodeInput id="mfa-renew" autoFocus value={code} onChange={setCode} /></Field>
            <div className="flex gap-2"><Button type="submit" loading={busy} disabled={!codeOk(code)}>Make new codes</Button><Button type="button" variant="ghost" onClick={reset}>Cancel</Button></div>
          </form>
        ) : stage === "disable" ? (
          <form onSubmit={disable} className="max-w-sm space-y-4">
            <Field label="Your password" htmlFor="mfa-off-pw"><PasswordInput id="mfa-off-pw" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
            <Field label="Code from the app" htmlFor="mfa-off-code"><CodeInput id="mfa-off-code" value={code} onChange={setCode} /></Field>
            <div className="flex gap-2"><Button type="submit" variant="danger" loading={busy} disabled={!password || !codeOk(code)}>Turn off</Button><Button type="button" variant="ghost" onClick={reset}>Cancel</Button></div>
          </form>
        ) : s.enrolled ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[13px] text-muted-fg">{s.recovery_codes_left} of 10 recovery codes left.</span>
            <Button variant="secondary" size="sm" onClick={() => setStage("renew")}><KeyRound className="h-4 w-4" />New recovery codes</Button>
            {s.required
              ? <span className="text-[12.5px] text-muted-fg">Required for your account by your company.</span>
              : <Button variant="outlineDanger" size="sm" onClick={() => setStage("disable")}>Turn off</Button>}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => setStage("password")}><ShieldCheck className="h-4 w-4" />Turn on two-step sign-in</Button>
            {s.required && <span className="text-[12.5px] text-muted-fg">Your company requires it for your account.</span>}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/**
 * The sign-in page's second step: a code (or a recovery code), or setting it up when the company requires it.
 * onDone runs once the session exists; onRestart goes back to the password.
 */
export function MfaSignIn({ kind, token: first, onDone, onRestart }: { kind: "verify" | "setup"; token: string; onDone: () => Promise<void>; onRestart: (why?: string) => void }) {
  const [token, setToken] = useState(first);
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [setup, setSetup] = useState<MfaSetupKey | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const failed = (e: unknown) => {
    if (e instanceof ApiError && (e.code === "mfa_expired" || e.code === "mfa_locked")) return onRestart(e.detail ?? e.title);
    if (e instanceof ApiError && e.code === "invalid_code") {
      const p = e.problem as { mfa_token?: string; attempts_left?: number } | null;
      if (p?.mfa_token) setToken(p.mfa_token);
      setErr(`That code was not accepted.${p?.attempts_left ? ` ${p.attempts_left} ${p.attempts_left === 1 ? "try" : "tries"} left.` : ""}`);
      setCode("");
      return;
    }
    setErr(e instanceof ApiError ? errorText(e) : "Could not reach the server. Check your connection.");
  };

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ recovery_codes_left?: number }>("/auth/login/mfa", useRecovery ? { mfa_token: token, recovery_code: code } : { mfa_token: token, code });
      if (r.recovery_codes_left !== undefined) toast.warning(`Recovery code used. ${r.recovery_codes_left} left; make new ones under Account.`);
      await onDone();
    } catch (x) { failed(x); } finally { setBusy(false); }
  }
  async function startSetup() {
    setBusy(true);
    setErr(null);
    try { setSetup(await post<MfaSetupKey>("/auth/login/mfa/setup", { mfa_token: token })); } catch (x) { failed(x); } finally { setBusy(false); }
  }
  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try { setCodes((await post<{ recovery_codes: string[] }>("/auth/login/mfa/setup/confirm", { mfa_token: token, code })).recovery_codes); } catch (x) { failed(x); } finally { setBusy(false); }
  }

  const alert = err && (
    <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2.5 text-[13px] text-danger">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{err}
    </div>
  );
  const back = (
    <button type="button" onClick={() => onRestart()} className="mt-6 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-muted-fg hover:text-fg">
      <ArrowLeft className="h-3.5 w-3.5" />Sign in as someone else
    </button>
  );

  if (kind === "verify") {
    return (
      <div data-testid="mfa-verify">
        <h2 className="text-[30px] font-semibold tracking-tight">Two-step sign-in</h2>
        <p className="mt-1.5 text-[13.5px] text-muted-fg">{useRecovery ? "Enter one of your recovery codes." : "Enter the 6-digit code from your authenticator app."}</p>
        <form onSubmit={verify} className="mt-6 space-y-4" noValidate>
          {alert}
          {useRecovery ? (
            <Field label="Recovery code" htmlFor="mfa-recovery">
              <Input id="mfa-recovery" autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder="abcde-fghjk" className="h-10 font-mono" />
            </Field>
          ) : (
            <Field label="Code" htmlFor="mfa-code"><CodeInput id="mfa-code" autoFocus value={code} onChange={setCode} /></Field>
          )}
          <Button type="submit" size="lg" className="w-full" loading={busy} disabled={useRecovery ? code.trim().length < 10 : !codeOk(code)}>Verify</Button>
        </form>
        <button type="button" onClick={() => { setUseRecovery(!useRecovery); setCode(""); setErr(null); }} className="mt-4 text-[12.5px] font-medium text-primary hover:underline">
          {useRecovery ? "Use a code from the app instead" : "Phone not at hand? Use a recovery code"}
        </button>
        <div>{back}</div>
      </div>
    );
  }

  return (
    <div data-testid="mfa-setup">
      <h2 className="text-[30px] font-semibold tracking-tight">Set up two-step sign-in</h2>
      <p className="mt-1.5 text-[13.5px] text-muted-fg">Your company requires a second step for administrators. It takes a minute, once.</p>
      <div className="mt-6 space-y-4">
        {alert}
        {codes ? (
          <>
            <RecoveryCodes codes={codes} />
            <Button size="lg" className="w-full" loading={busy} onClick={async () => { setBusy(true); try { await onDone(); } finally { setBusy(false); } }}>Continue</Button>
          </>
        ) : setup ? (
          <form onSubmit={confirm} className="space-y-4" noValidate>
            <SetupKey setup={setup} />
            <Field label="Code from the app" htmlFor="mfa-code"><CodeInput id="mfa-code" value={code} onChange={setCode} /></Field>
            <Button type="submit" size="lg" className="w-full" loading={busy} disabled={!codeOk(code)}>Turn on and sign in</Button>
          </form>
        ) : (
          <Button size="lg" className="w-full" loading={busy} onClick={startSetup}><ShieldCheck className="h-4 w-4" />Start</Button>
        )}
      </div>
      {back}
    </div>
  );
}
