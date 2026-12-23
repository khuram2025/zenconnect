import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, TriangleAlert } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { aiToolRequest, CONNECT_AI_TOOL, forgetAiToolRequest } from "@/lib/ai-tool-request";
import { fromServer } from "@/i18n";
import { isAppliance, isPlatform, useMe } from "@/lib/session";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EXPIRY, PermissionChoice, startingChoice, type Permission } from "@/components/integrations/PermissionChoice";

/**
 * Where an outside AI tool sends an administrator to be approved (ADR 0175). The server reads who asks from the
 * maker's own document; this page shows it, takes the choice, and sends the browser back to the tool.
 */
interface Asked { name: string; from: string; returns_to: string; this_computer: boolean; permissions: Permission[]; cancel_url: string; problem: string | null }

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="min-h-screen bg-bg px-4 py-8 text-fg sm:py-12">
      <div className="mx-auto w-full max-w-lg space-y-5">
        <Logo />
        <div className="space-y-5 rounded-2xl border border-border bg-card p-5 sm:p-6">
          <h1 className="break-words text-xl font-semibold tracking-tight">{title}</h1>
          {children}
        </div>
      </div>
    </main>
  );
}
const note = "text-[13.5px] text-muted-fg";

export function ConnectAiToolPage() {
  const { data: me } = useMe();
  const [request] = useState(aiToolRequest);
  const mine = me?.tenants ?? [];
  const [company, setCompany] = useState(() => (isAppliance(me) ? me?.site?.company_id : me?.user.tenant_id) ?? (mine.length === 1 ? mine[0]!.id : ""));
  const admin = isPlatform(me) || !!me?.user.roles.includes("tenant_admin");
  const other = async () => {
    await api("/auth/logout", { method: "POST", body: {} }).catch(() => {});
    window.location.assign(`/login?next=${encodeURIComponent(CONNECT_AI_TOOL)}`);
  };
  if (!request) return <Frame title="Start from the AI tool"><p className={note}>This page approves an AI tool that asked to connect. Nothing is waiting here, so add ZenConnect in the AI tool and it will send you back.</p></Frame>;
  if (!admin) {
    return (
      <Frame title="An administrator has to approve this">
        <p className={note}>{`An AI tool asks to connect to ZenConnect. You are signed in as ${me?.user.display_name}, who cannot approve it.`}</p>
        <Button variant="secondary" onClick={other}>Sign in as someone else</Button>
      </Frame>
    );
  }
  if (!company) {
    return (
      <Frame title="Which company is this for?">
        <Field label="Company" htmlFor="connect-company"><Select id="connect-company" value={company} onValueChange={setCompany} placeholder="Choose a company" options={mine.map((t) => ({ value: t.id, label: t.name }))} /></Field>
      </Frame>
    );
  }
  return <Ask tid={company} company={mine.find((t) => t.id === company)?.name ?? ""} request={request} onOther={other} />;
}

function Ask({ tid, company, request, onOther }: { tid: string; company: string; request: Record<string, string>; onOther: () => void }) {
  const { data: me } = useMe();
  const q = useQuery({ queryKey: ["ai-tool-request", tid], queryFn: () => api<Asked>(`/tenants/${tid}/ai-tool-sign-in/check`, { method: "POST", body: request }), retry: false, staleTime: Infinity });
  if (q.isLoading) return <div role="status" className="grid min-h-screen place-items-center bg-bg text-muted-fg"><Loader2 className="h-5 w-5 animate-spin" aria-hidden /><span className="sr-only">Checking who asks</span></div>;
  if (!q.data) {
    return (
      <Frame title={q.error instanceof ApiError ? q.error.title : "This did not work"}>
        <p role="alert" className="break-words text-[13.5px]">{errorText(q.error)}</p>
        <Button variant="secondary" onClick={() => { forgetAiToolRequest(); window.location.assign("/"); }}>Open ZenConnect</Button>
      </Frame>
    );
  }
  const leave = () => { forgetAiToolRequest(); window.location.assign(q.data.cancel_url); };
  if (q.data.problem) {
    return (
      <Frame title={`${q.data.name} cannot connect`}>
        <p role="alert" className="text-[13.5px]">{`Its request has a mistake: ${fromServer(q.data.problem)}. Nothing was approved.`}</p>
        <Button variant="secondary" onClick={leave}>{`Go back to ${q.data.returns_to}`}</Button>
      </Frame>
    );
  }
  return <Decide tid={tid} company={company} person={me?.user.display_name ?? ""} asked={q.data} request={request} onLeave={leave} onOther={onOther} />;
}

function Decide({ tid, company, person, asked, request, onLeave, onOther }: { tid: string; company: string; person: string; asked: Asked; request: Record<string, string>; onLeave: () => void; onOther: () => void }) {
  const [name, setName] = useState(asked.name);
  const [picked, setPicked] = useState(() => startingChoice(asked.permissions));
  const [expiry, setExpiry] = useState("90");
  const save = useMutation({
    mutationFn: () => api<{ redirect_to: string }>(`/tenants/${tid}/ai-tool-sign-in/approve`, {
      method: "POST", body: { ...request, name: name.trim(), allowed: picked, expires_in_days: expiry === "never" ? null : Number(expiry) },
    }),
    onSuccess: (r) => { forgetAiToolRequest(); window.location.assign(r.redirect_to); },
  });
  const busy = save.isPending || save.isSuccess;
  return (
    <Frame title={`Connect ${asked.name} to ZenConnect?`}>
      <div className="space-y-2 text-[13.5px]">
        <p>{`An AI tool from ${asked.from} asks to use ZenConnect for ${company}. Approve it only if you started this in the AI tool yourself.`}</p>
        <p className="text-muted-fg">{`What you allow goes to the maker of the AI tool. You are signed in as ${person}.`}</p>
        {asked.this_computer && (
          <p className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />The answer goes to a program on this computer. ZenConnect cannot check which program that is.</p>
        )}
      </div>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <PermissionChoice permissions={asked.permissions} picked={picked} onChange={setPicked} />
        <Field label="Name" htmlFor="connect-name" hint="How it appears in your list of AI tools" error={save.error instanceof ApiError ? save.error.fieldError("name") : undefined}>
          <Input id="connect-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Ends" htmlFor="connect-expiry"><Select id="connect-expiry" value={expiry} onValueChange={setExpiry} options={EXPIRY} /></Field>
        {save.isError && <p role="alert" className="text-[13px] text-danger">{errorText(save.error)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" loading={busy} disabled={busy || !name.trim() || picked.length === 0}>Approve</Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={onLeave}>Cancel</Button>
        </div>
        <p className="text-[12.5px] text-muted-fg">{`After either choice you return to ${asked.this_computer ? "the program on this computer" : asked.returns_to}. You can change or end this later under Integrations, API & webhooks.`}</p>
      </form>
      <Button variant="ghost" size="sm" onClick={onOther}>Sign in as someone else</Button>
    </Frame>
  );
}
