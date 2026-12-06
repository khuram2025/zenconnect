import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bot, Copy, ExternalLink, FileText, LayoutTemplate, MoreHorizontal, Pencil, Phone, Plus, Search, Sparkles, Trash2, Workflow } from "lucide-react";
import { errorText, patch } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { relative } from "@/lib/format";
import { ivr, isReceptionist, useRoutingContext, type Did, type IvrFlowRecord } from "@/lib/ivr";
import { blankFlow, TEMPLATES, type FlowDef } from "@/lib/ivr-flow";
import type { Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { ConfirmDelete } from "@/components/admin";

/**
 * All IVRs of the tenant: digital receptionists (built by chat) and step-by-step flows.
 * Each row shows whether it is live, which numbers ring it and when it last changed;
 * a flow opens in the step editor, a receptionist in its chat.
 */
export function IvrPage() {
  const tid = useTenantId();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const canEdit = roles.has("tenant_admin") || roles.has("platform_admin") || roles.has("developer");
  const canPublish = roles.has("tenant_admin") || roles.has("platform_admin");
  const flows = useQuery({ queryKey: ["ivr", tid, "flows"], queryFn: () => ivr<Page<IvrFlowRecord>>(tid, "flows?limit=200") });
  const ctx = useRoutingContext(tid);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<IvrFlowRecord | null>(null);
  const [deleting, setDeleting] = useState<IvrFlowRecord | null>(null);
  const [assigning, setAssigning] = useState<IvrFlowRecord | null>(null);

  const numbersOf = (id: string) => ctx.dids.filter((d) => d.target_type === "ivr" && d.target_value === id);
  const items = useMemo(() => {
    const all = flows.data?.items ?? [];
    const t = q.trim().toLowerCase();
    return t ? all.filter((f) => f.name.toLowerCase().includes(t) || numbersOf(f.id).some((d) => d.e164.includes(t))) : all;
  }, [flows.data, q, ctx.dids]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (f: IvrFlowRecord) => (isReceptionist(f) ? navigate(tenantPath(tid, `receptionist?flow=${f.id}`)) : navigate(tenantPath(tid, `ivr/${f.id}`)));
  const refresh = () => qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] });

  const duplicate = useMutation({
    mutationFn: async (f: IvrFlowRecord) => {
      if (!f.latest_version) throw new Error("This IVR has nothing saved yet.");
      const v = await ivr<{ definition: FlowDef }>(tid, `flows/${f.id}/versions/${f.latest_version}`);
      const name = `Copy of ${f.name}`.slice(0, 120);
      return ivr<IvrFlowRecord>(tid, "flows", { method: "POST", body: { name, description: f.description, definition: { ...v.definition, name } } });
    },
    onSuccess: (r) => { toast.success(`Created ${r.name}. It is a draft until you publish it.`); refresh(); },
    onError: (e) => toast.error(e instanceof Error && !("status" in e) ? e.message : errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (f: IvrFlowRecord) => ivr(tid, `flows/${f.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("IVR deleted"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  const live = (flows.data?.items ?? []).filter((f) => f.published_version).length;
  const withNumbers = new Set(ctx.dids.filter((d) => d.target_type === "ivr").map((d) => d.target_value)).size;

  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <PageHeader
        title="IVRs"
        description="Every auto attendant and call flow, whether it is live, and which numbers ring it. Build one by chat, from a template, by describing it, or step by step."
        actions={canEdit ? <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New IVR</Button> : undefined}
      />
      <ServiceGate service="ivr-studio">
        {flows.isLoading ? (
          <Skeleton className="h-64" />
        ) : !flows.data?.items.length ? (
          <Card>
            <EmptyState
              icon={<Workflow />}
              title="No IVRs yet"
              description="An IVR answers your numbers: a greeting, a menu, opening hours and where calls go. The quickest start is to describe it in a chat."
              action={canEdit ? <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New IVR</Button> : undefined}
            />
          </Card>
        ) : (
          <Card>
            <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
              <div className="relative w-full max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-fg" />
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or number" className="pl-8" aria-label="Search IVRs" />
              </div>
              <span className="ml-auto text-[12.5px] text-muted-fg">{flows.data.items.length} IVR{flows.data.items.length === 1 ? "" : "s"} · {live} live · {withNumbers} answering numbers</span>
            </div>
            <Table>
              <thead>
                <tr><Th>Name</Th><Th>Status</Th><Th>Numbers</Th><Th>Last change</Th><Th className="w-10" /></tr>
              </thead>
              <tbody>
                {items.map((f) => {
                  const nums = numbersOf(f.id);
                  const rec = isReceptionist(f);
                  return (
                    <tr key={f.id} className="cursor-pointer hover:bg-subtle/60" onClick={() => open(f)}>
                      <Td>
                        <div className="flex items-center gap-2.5">
                          <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", rec ? "bg-primary/10 text-primary" : "bg-muted text-muted-fg")}>
                            {rec ? <Bot className="h-4 w-4" /> : <Workflow className="h-4 w-4" />}
                          </span>
                          <div className="min-w-0 max-w-[460px]">
                            <div className="truncate font-medium">{f.name}</div>
                            <div className="truncate text-[12px] text-muted-fg">{rec ? "Digital receptionist · edited by chat" : f.description || "Call flow · edited step by step"}</div>
                          </div>
                        </div>
                      </Td>
                      <Td>
                        <div className="flex flex-wrap gap-1">
                          {f.published_version ? <Badge tone="success">Live · v{f.published_version}</Badge> : <Badge>Draft</Badge>}
                          {f.published_version !== null && f.latest_version > f.published_version && <Badge tone="warning">v{f.latest_version} not published</Badge>}
                        </div>
                      </Td>
                      <Td>
                        {nums.length ? (
                          <div className="flex flex-col gap-0.5 font-mono text-[12.5px]">{nums.map((d) => <span key={d.id} className={cn(!d.enabled && "text-muted-fg line-through")}>{d.e164}</span>)}</div>
                        ) : (
                          <span className="text-[12.5px] text-muted-fg">None</span>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap text-[12.5px] text-muted-fg">{relative(f.updated_at)}</Td>
                      <Td onClick={(e) => e.stopPropagation()}>
                        <Menu>
                          <MenuTrigger className="rounded-md p-1.5 text-muted-fg hover:bg-muted" aria-label={`More for ${f.name}`}><MoreHorizontal className="h-4 w-4" /></MenuTrigger>
                          <MenuContent>
                            <MenuItem icon={rec ? <Sparkles /> : <Pencil />} onSelect={() => open(f)}>{rec ? "Change by chat" : "Edit steps"}</MenuItem>
                            {rec && <MenuItem icon={<Pencil />} onSelect={() => navigate(tenantPath(tid, `ivr/${f.id}`))}>Edit steps directly</MenuItem>}
                            {canPublish && <MenuItem icon={<Phone />} onSelect={() => setAssigning(f)}>Numbers…</MenuItem>}
                            {canEdit && <MenuItem icon={<FileText />} onSelect={() => setRenaming(f)}>Rename</MenuItem>}
                            {canEdit && <MenuItem icon={<Copy />} onSelect={() => duplicate.mutate(f)}>Duplicate</MenuItem>}
                            <MenuItem icon={<ExternalLink />} onSelect={() => window.open(`/api/v1/svc-ui/ivr-studio/index.html?tenant=${encodeURIComponent(tid)}&flow=${f.id}`, "_blank", "noopener")}>Open in classic canvas</MenuItem>
                            {canPublish && (
                              <>
                                <MenuSeparator />
                                <MenuItem danger icon={<Trash2 />} onSelect={() => (nums.length ? toast.error(`${nums.map((d) => d.e164).join(", ")} still ring${nums.length === 1 ? "s" : ""} this IVR. Point ${nums.length === 1 ? "it" : "them"} elsewhere first.`) : setDeleting(f))}>Delete</MenuItem>
                              </>
                            )}
                          </MenuContent>
                        </Menu>
                      </Td>
                    </tr>
                  );
                })}
                {!items.length && (
                  <tr><Td colSpan={5} className="py-10 text-center text-muted-fg">Nothing matches "{q}".</Td></tr>
                )}
              </tbody>
            </Table>
          </Card>
        )}
      </ServiceGate>
      {creating && <NewIvrDialog tid={tid} onClose={() => setCreating(false)} />}
      {renaming && <RenameDialog tid={tid} flow={renaming} onClose={() => setRenaming(null)} />}
      {assigning && <NumbersDialog tid={tid} flow={assigning} dids={ctx.dids} onClose={() => setAssigning(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ""}?`}
        description="The IVR and all its versions are removed. This can't be undone."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}

// ---- new IVR ----

function NewIvrDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const ctx = useRoutingContext(tid);
  const [mode, setMode] = useState<"pick" | "describe">("pick");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const generate = useMutation({
    mutationFn: (prompt: string) =>
      ivr<{ flow: FlowDef; notes: string[] }>(tid, "generate", {
        method: "POST",
        body: { prompt, context: { queues: ctx.queues.map((q) => q.name), extensions: ctx.extensions.map((x) => x.number), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } },
      }),
    onSuccess: (r) => {
      const taken = new Set((qc.getQueryData<Page<IvrFlowRecord>>(["ivr", tid, "flows"])?.items ?? []).map((f) => f.name));
      const base = name.trim() || r.flow.name;
      let unique = base;
      for (let i = 2; taken.has(unique); i++) unique = `${base} ${i}`;
      const flow = { ...r.flow, name: unique };
      navigate(tenantPath(tid, `ivr/new`), { state: { flow, notes: r.notes } });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const card = "flex w-full items-start gap-3 rounded-xl border border-border p-3.5 text-left transition-colors hover:border-primary/40 hover:bg-primary/5 disabled:opacity-60";
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title="New IVR" description="Pick how to start. Everything can be changed afterwards, and nothing reaches callers until you publish.">
      {mode === "pick" ? (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3">
            <button className={card} onClick={() => navigate(tenantPath(tid, `receptionist?new=1`))}>
              <Bot className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Receptionist by chat</span><span className="text-[12.5px] text-muted-fg">Answer a few questions; easiest for a main number.</span></span>
            </button>
            <button className={card} onClick={() => setMode("describe")}>
              <Sparkles className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Describe it</span><span className="text-[12.5px] text-muted-fg">Write what callers should get; we draft the steps.</span></span>
            </button>
            <button className={card} onClick={() => navigate(tenantPath(tid, `ivr/new`), { state: { flow: blankFlow(name.trim() || "New IVR") } })}>
              <Workflow className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <span><span className="block text-[13.5px] font-medium">Blank</span><span className="text-[12.5px] text-muted-fg">Start from a greeting and build step by step.</span></span>
            </button>
          </div>
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><LayoutTemplate className="h-4 w-4" />Templates</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {TEMPLATES.map((t) => (
                <button key={t.id} className={card} disabled={generate.isPending} onClick={() => { setName(t.title); generate.mutate(t.prompt); }}>
                  <span>
                    <span className="block text-[13.5px] font-medium">{t.title}</span>
                    <span className="text-[12.5px] text-muted-fg">{t.text}</span>
                  </span>
                </button>
              ))}
            </div>
            {generate.isPending && <p className="mt-2 text-[12.5px] text-muted-fg">Drafting the steps…</p>}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <Field label="Name" htmlFor="n-name"><Input id="n-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Support line" autoFocus /></Field>
          <Field label="What should callers get?" htmlFor="n-text" hint="Mention the menu options, opening hours, languages and where calls go. You can change every step afterwards.">
            <Textarea id="n-text" value={text} onChange={(e) => setText(e.target.value)} rows={5} placeholder="Greet callers in English and Arabic. Press 1 for sales, press 2 for support. Open Sunday to Thursday 9 to 6; after hours take a voicemail for 1000." />
          </Field>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setMode("pick")}>Back</Button>
            <Button onClick={() => generate.mutate(text)} loading={generate.isPending} disabled={text.trim().length < 10}><Sparkles className="h-4 w-4" />Draft it</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function RenameDialog({ tid, flow, onClose }: { tid: string; flow: IvrFlowRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(flow.name);
  const save = useMutation({
    mutationFn: () => ivr<IvrFlowRecord>(tid, `flows/${flow.id}`, { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => { toast.success("Renamed"); qc.invalidateQueries({ queryKey: ["ivr", tid, "flows"] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Rename IVR" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim() || name.trim() === flow.name}>Save</Button></>}>
      <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus aria-label="Name" onKeyDown={(e) => e.key === "Enter" && name.trim() && save.mutate()} />
    </Dialog>
  );
}

/** Point phone numbers at an IVR (only once it is live, so callers never reach an empty flow). */
export function NumbersDialog({ tid, flow, dids, onClose }: { tid: string; flow: Pick<IvrFlowRecord, "id" | "name" | "published_version">; dids: Did[]; onClose: () => void }) {
  const qc = useQueryClient();
  const ours = dids.filter((d) => d.target_type === "ivr" && d.target_value === flow.id);
  const others = dids.filter((d) => !(d.target_type === "ivr" && d.target_value === flow.id));
  const [pick, setPick] = useState("");
  const assign = useMutation({
    mutationFn: (d: Did) => patch<Did>(`/tenants/${tid}/dids/${d.id}`, { target_type: "ivr", target_value: flow.id }),
    onSuccess: (d) => { toast.success(`${d.e164} now rings ${flow.name}`); setPick(""); qc.invalidateQueries({ queryKey: ["dids", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const ringsNow = (d: Did) => (d.target_type === "ivr" ? "another IVR" : `${d.target_type} ${d.target_value}`);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Numbers for ${flow.name}`} description="Calls to these numbers are answered by this IVR. To stop, point the number somewhere else on Voice & chat." footer={<Button variant="secondary" onClick={onClose}>Done</Button>}>
      <div className="space-y-4">
        {ours.length ? (
          <ul className="space-y-1.5">{ours.map((d) => <li key={d.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2"><span className="font-mono text-[13px]">{d.e164}</span><span className="text-[12px] text-muted-fg">{d.description ?? ""}</span></li>)}</ul>
        ) : (
          <p className="text-[13px] text-muted-fg">No number rings this IVR yet.</p>
        )}
        {!flow.published_version ? (
          <p className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">Publish it first, so callers never reach an empty IVR.</p>
        ) : others.length ? (
          <div className="flex gap-2">
            <Select value={pick} onValueChange={setPick} placeholder="Add a number" options={others.map((d) => ({ value: d.id, label: `${d.e164} · now rings ${ringsNow(d)}` }))} />
            <Button onClick={() => { const d = others.find((x) => x.id === pick); if (d) assign.mutate(d); }} disabled={!pick} loading={assign.isPending}>Ring this IVR</Button>
          </div>
        ) : (
          <p className="text-[12.5px] text-muted-fg">All your numbers already ring it. Add numbers on Voice & chat.</p>
        )}
      </div>
    </Dialog>
  );
}
