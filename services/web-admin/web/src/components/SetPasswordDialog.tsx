import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { post, ApiError, errorText } from "@/lib/api";
import { MIN_PASSWORD, type WebUser } from "@/lib/types";
import { cn } from "@/lib/cn";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Field, PasswordInput } from "@/components/ui/input";
import { CopyField } from "@/components/ui/misc";

/**
 * An admin sets a person's sign-in password (POST /tenants/:tid/users/:id/reset_password): type one (the company's
 * password rules apply, at least MIN_PASSWORD characters) or generate one, which is shown once here. The person
 * signs in with their e-mail or their extension and this password; their other sessions are signed out.
 */
export function SetPasswordDialog({ user, tid, onClose }: { user: Pick<WebUser, "id" | "email" | "display_name" | "extension"> | null; tid: string; onClose: () => void }) {
  const [mode, setMode] = useState<"custom" | "generate">("custom");
  const [pw, setPw] = useState("");
  const [generated, setGenerated] = useState<string | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!user) return;
    setMode("custom");
    setPw("");
    setGenerated(null);
    setErr(null);
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- reset per person opened, not per parent render

  if (!user) return null;
  const tooShort = mode === "custom" && pw.length < MIN_PASSWORD;
  const where = `${user.email}${user.extension ? ` or extension ${user.extension}` : ""}`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!user || tooShort) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ initial_password?: string; custom?: boolean }>(
        `/tenants/${tid}/users/${user.id}/reset_password`,
        mode === "custom" ? { password: pw } : {},
      );
      if (r.initial_password) setGenerated(r.initial_password);
      else {
        toast.success(`Password set for ${user.display_name}. They sign in with ${where}.`);
        onClose();
      }
    } catch (e) {
      if (e instanceof ApiError) setErr(e);
      else toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (generated) {
    return (
      <Dialog
        open
        onOpenChange={(v) => !v && onClose()}
        title={`New password for ${user.display_name}`}
        description="Share these details securely. The password is shown only once; they can change it under Account after signing in."
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <div className="space-y-3">
          <CopyField label="Sign-in e-mail" value={user.email} mono={false} />
          {user.extension && <CopyField label="Or sign in with extension" value={user.extension} />}
          <CopyField label="Temporary password" value={generated} secret />
        </div>
      </Dialog>
    );
  }

  const choice = (active: boolean) =>
    cn(
      "flex-1 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors",
      active ? "border-primary bg-primary/5 font-medium text-fg" : "border-border text-muted-fg hover:bg-muted",
    );

  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title={`Set password for ${user.display_name}`}
      description="Their other sessions are signed out. They can change it later under Account."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="user-pw-form" loading={busy} disabled={tooShort}>Set password</Button>
        </>
      }
    >
      <form id="user-pw-form" onSubmit={submit} className="space-y-4">
        <div className="space-y-1.5">
          <div className="text-[13px] font-medium">New password</div>
          <div className="flex gap-2" role="radiogroup" aria-label="New password">
            <button type="button" role="radio" aria-checked={mode === "custom"} className={choice(mode === "custom")} onClick={() => setMode("custom")}>Type my own</button>
            <button type="button" role="radio" aria-checked={mode === "generate"} className={choice(mode === "generate")} onClick={() => setMode("generate")}>Generate a strong one</button>
          </div>
        </div>
        {mode === "custom" ? (
          <Field label="Sign-in password" htmlFor="user-pw" error={err?.fieldError("password")} hint={`At least ${MIN_PASSWORD} characters, or what your company's sign-in rules ask.`}>
            <PasswordInput id="user-pw" autoComplete="new-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} className="font-mono" aria-invalid={!!err?.fieldError("password")} />
          </Field>
        ) : (
          <p className="text-[12.5px] text-muted-fg">A random password is made and shown once, hidden until you press the eye button.</p>
        )}
        <div className="rounded-lg bg-subtle px-3 py-2.5 text-[12.5px] text-muted-fg">
          Signs in with <span className="font-medium text-fg">{user.email}</span>
          {user.extension ? <> or extension <span className="font-mono font-medium text-fg">{user.extension}</span></> : null}
        </div>
        {err && !err.errors.length && <p className="text-[13px] text-danger">{err.detail ?? err.title}</p>}
      </form>
    </Dialog>
  );
}
