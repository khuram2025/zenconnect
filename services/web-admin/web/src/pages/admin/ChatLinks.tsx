import { displayZone } from "@/lib/zone";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Copy, ExternalLink, Link2, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import type { Page } from "@/lib/types";
import { svc } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { ConfirmDelete, fe } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, Table, Td, Th } from "@/components/ui/misc";

// ---- channels service shapes (services/channels/openapi.yaml, migration 053) ----
export interface ChatLink {
  id: string; account_id: string; alias: string; target_type: "queue" | "department"; queue_name: string;
  department_id?: string; title: string; subtitle?: string; greeting_text?: string; color: string; language?: string;
  published: boolean; published_at: string | null; expires_at: string | null; url: string; live: boolean;
  created_at: string; updated_at: string;
}
interface ChatAccount { id: string; kind: string; name: string; enabled: boolean }
interface AcdQueue { id: string; name: string; display_name: string; channels: string[] }
interface Department { id: string; name: string }

const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);

/**
 * Branded hosted chat pages for a queue or a department (/l/<alias>). They ask for a name and an
 * e-mail before the first message, and stay private until published.
 */
export function ChatLinksSection({ tid, isAdmin, accounts }: { tid: string; isAdmin: boolean; accounts: ChatAccount[] }) {
  const qc = useQueryClient();
  const links = useQuery({ queryKey: ["channels", tid, "chat_links"], queryFn: () => svc<Page<ChatLink>>("channels", `tenants/${tid}/chat_links`) });
  const [editing, setEditing] = useState<ChatLink | "new" | null>(null);
  const [deleting, setDeleting] = useState<ChatLink | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["channels", tid, "chat_links"] });
  const publish = useMutation({
    mutationFn: (l: ChatLink) => svc<ChatLink>("channels", `tenants/${tid}/chat_links/${l.id}`, { method: "PATCH", body: { published: !l.published } }),
    onSuccess: (l) => { toast.success(l.published ? `${l.title} is published` : `${l.title} is private again`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (l: ChatLink) => svc("channels", `tenants/${tid}/chat_links/${l.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Chat link deleted"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = links.data?.items ?? [];
  const chatAccounts = accounts.filter((a) => a.kind === "chat");
  const copy = (l: ChatLink) => navigator.clipboard?.writeText(l.url).then(() => toast.success("Link copied"), () => {});

  return (
    <section className="mt-10">
      <div className="mb-3 flex items-end gap-3">
        <div className="flex-1">
          <h2 className="text-[16px] font-semibold">Chat links</h2>
          <p className="text-[13px] text-muted-fg">A branded chat page for one queue or department, to share in e-mail signatures or on a website. Visitors give their name and e-mail first. New links are private until you publish them.</p>
        </div>
        {isAdmin && chatAccounts.length > 0 && <Button size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New chat link</Button>}
      </div>
      <Card>
        {links.isLoading ? <div className="p-6 text-[13px] text-muted-fg">Loading…</div>
          : links.error ? <EmptyState title="Chat links could not be loaded" description={errorText(links.error)} />
          : items.length === 0 ? (
            <EmptyState icon={<Link2 />} title="No chat links yet"
              description={chatAccounts.length === 0 ? "Add a web chat channel first. Links use its offline message and history." : "Create one for a queue such as sales or billing, then publish it when it's ready."}
              action={isAdmin && chatAccounts.length > 0 && <Button onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New chat link</Button>} />
          ) : (
            <Table>
              <thead><tr><Th>Page</Th><Th>Address</Th><Th>Goes to</Th><Th>Status</Th>{isAdmin && <Th className="w-12" />}</tr></thead>
              <tbody>
                {items.map((l) => (
                  <tr key={l.id} className="hover:bg-subtle/60">
                    <Td>
                      <div className="flex items-center gap-2">
                        <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: l.color }} aria-hidden />
                        <div className="min-w-0"><div className="truncate font-medium">{l.title}</div>{l.subtitle && <div className="truncate text-[12px] text-muted-fg">{l.subtitle}</div>}</div>
                      </div>
                    </Td>
                    <Td>
                      <div className="flex items-center gap-1">
                        <span className="truncate font-mono text-[12.5px]">/l/{l.alias}</span>
                        <Button size="iconSm" variant="ghost" aria-label={`Copy link ${l.alias}`} onClick={() => copy(l)}><Copy className="h-3.5 w-3.5" /></Button>
                        {l.live && <a href={l.url} target="_blank" rel="noreferrer noopener" aria-label={`Open ${l.alias}`} className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-fg hover:bg-subtle hover:text-fg"><ExternalLink className="h-3.5 w-3.5" /></a>}
                      </div>
                    </Td>
                    <Td className="text-muted-fg">{l.target_type === "department" ? "Department · " : "Queue · "}<span className="font-mono text-[12.5px]">{l.queue_name}</span></Td>
                    <Td>
                      <div className="flex items-center gap-2">
                        {isAdmin && <Switch checked={l.published} onCheckedChange={() => publish.mutate(l)} />}
                        {l.live ? <Badge tone="success">Published</Badge> : l.published ? <Badge tone="warning">Expired</Badge> : <Badge>Private</Badge>}
                      </div>
                      {l.expires_at && <div className="mt-0.5 text-[11.5px] text-muted-fg">Until {new Date(l.expires_at).toLocaleDateString(undefined, { timeZone: displayZone() })}</div>}
                    </Td>
                    {isAdmin && (
                      <Td>
                        <Menu>
                          <MenuTrigger asChild><Button size="iconSm" variant="ghost" aria-label={`More for ${l.alias}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                          <MenuContent>
                            <MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={() => setEditing(l)}>Edit</MenuItem>
                            <MenuSeparator />
                            <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={() => setDeleting(l)}>Delete</MenuItem>
                          </MenuContent>
                        </Menu>
                      </Td>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
      </Card>
      {editing && <LinkDialog tid={tid} link={editing === "new" ? null : editing} accounts={chatAccounts} onClose={() => setEditing(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Delete the chat link ${deleting?.alias}?`}
        description="The page stops working at once. Conversations started from it stay in the inbox and reports."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </section>
  );
}

function LinkDialog({ tid, link, accounts, onClose }: { tid: string; link: ChatLink | null; accounts: ChatAccount[]; onClose: () => void }) {
  const qc = useQueryClient();
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`), retry: false });
  const departments = useQuery({ queryKey: ["departments", tid], queryFn: () => api<Page<Department>>(`/tenants/${tid}/departments`), retry: false });
  const chatQueues = (queues.data?.items ?? []).filter((q) => q.channels.includes("chat"));
  const [f, setF] = useState(() => ({
    title: link?.title ?? "",
    alias: link?.alias ?? "",
    subtitle: link?.subtitle ?? "",
    greeting_text: link?.greeting_text ?? "",
    color: link?.color ?? "#2563eb",
    account_id: link?.account_id ?? accounts[0]?.id ?? "",
    target_type: link?.target_type ?? ("queue" as "queue" | "department"),
    queue_name: link?.queue_name ?? "",
    department_id: link?.department_id ?? "",
    expires: link?.expires_at ? link.expires_at.slice(0, 10) : "",
    published: link?.published ?? false,
  }));
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));
  const [aliasTouched, setAliasTouched] = useState(!!link);
  useEffect(() => { if (!aliasTouched) set("alias", slug(f.title)); }, [f.title]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => {
      const { expires, ...rest } = f;
      const body: Record<string, unknown> = { ...rest, department_id: f.target_type === "department" ? f.department_id : undefined };
      if (expires) body.expires_at = new Date(`${expires}T23:59:59`).toISOString();
      else if (link?.expires_at) body.clear_expiry = true;
      return link
        ? svc<ChatLink>("channels", `tenants/${tid}/chat_links/${link.id}`, { method: "PATCH", body })
        : svc<ChatLink>("channels", `tenants/${tid}/chat_links`, { method: "POST", body });
    },
    onSuccess: (l) => { toast.success(link ? "Chat link saved" : l.published ? "Chat link created and published" : "Chat link created (private)"); qc.invalidateQueries({ queryKey: ["channels", tid, "chat_links"] }); onClose(); },
  });
  const err = save.error;
  const conflict = err instanceof ApiError && err.code === "alias_taken";

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={link ? `Edit ${link.title}` : "New chat link"}
      description="Visitors see the title, subtitle, greeting and colour. Everything is shown as plain text."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="link-form" type="submit" loading={save.isPending}>{link ? "Save" : "Create link"}</Button></>}
    >
      <form id="link-form" className="grid gap-5 lg:grid-cols-[1fr_260px]" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <div className="space-y-4">
          {err && !(err instanceof ApiError && err.errors.length) && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{conflict ? "That address is already used. Pick another." : errorText(err)}</p>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Title" error={fe(err, "title")}><Input value={f.title} maxLength={80} onChange={(e) => set("title", e.target.value)} placeholder="Acme sales" autoFocus required /></Field>
            <Field label="Address" hint="Lower case letters, digits and hyphens." error={fe(err, "alias") || (conflict ? "Already used" : undefined)}>
              <div className="flex items-center rounded-lg border border-input focus-within:ring-2 focus-within:ring-ring">
                <span className="pl-3 font-mono text-[12.5px] text-muted-fg">/l/</span>
                <input className="min-w-0 flex-1 bg-transparent px-1 py-2 font-mono text-[13px] outline-none" value={f.alias} onChange={(e) => { setAliasTouched(true); set("alias", e.target.value.toLowerCase()); }} maxLength={48} required aria-label="Address" />
              </div>
            </Field>
          </div>
          <Field label="Subtitle" error={fe(err, "subtitle")}><Input value={f.subtitle} maxLength={160} onChange={(e) => set("subtitle", e.target.value)} placeholder="We usually reply within a few minutes" /></Field>
          <Field label="Greeting" hint="Shown above the form and as the first message in the chat." error={fe(err, "greeting_text")}><Textarea rows={2} maxLength={500} value={f.greeting_text} onChange={(e) => set("greeting_text", e.target.value)} /></Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Goes to">
              <Select value={f.target_type} onValueChange={(v) => set("target_type", v as "queue" | "department")} options={[{ value: "queue", label: "A queue" }, { value: "department", label: "A department" }]} />
            </Field>
            {f.target_type === "department" && (
              <Field label="Department" error={fe(err, "department_id")}>
                <Select value={f.department_id} placeholder="Pick a department" onValueChange={(v) => set("department_id", v)} options={(departments.data?.items ?? []).map((d) => ({ value: d.id, label: d.name }))} />
              </Field>
            )}
            <Field label={f.target_type === "department" ? "Its chat queue" : "Queue"} error={fe(err, "queue_name")}>
              <Select value={f.queue_name} placeholder="Pick a chat queue" onValueChange={(v) => set("queue_name", v)} options={chatQueues.map((q) => ({ value: q.name, label: q.display_name || q.name }))} />
            </Field>
          </div>
          {chatQueues.length === 0 && !queues.isLoading && <p className="text-[12.5px] text-muted-fg">No queue takes web chat yet. Turn on Web chat for a queue on the Queues page.</p>}
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Brand colour" error={fe(err, "color")}><Input type="color" value={f.color} onChange={(e) => set("color", e.target.value)} className="h-10 p-1" /></Field>
            <Field label="Web chat channel" hint="Offline message and history come from it." error={fe(err, "account_id")}>
              <Select value={f.account_id} onValueChange={(v) => set("account_id", v)} options={accounts.map((a) => ({ value: a.id, label: a.name }))} />
            </Field>
            <Field label="Stops working after" hint="Optional." error={fe(err, "expires_at")}><Input type="date" value={f.expires} onChange={(e) => set("expires", e.target.value)} /></Field>
          </div>
          <label className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
            <span><span className="block text-[13px] font-medium">Published</span><span className="block text-[12px] text-muted-fg">Until then the address answers "not found" for everyone. Search engines are asked not to index it either way.</span></span>
            <Switch checked={f.published} onCheckedChange={(v) => set("published", v)} />
          </label>
        </div>
        <Preview f={f} />
      </form>
    </Dialog>
  );
}

/** What the hosted page looks like (same layout as services/channels link.html). */
function Preview({ f }: { f: { title: string; subtitle: string; greeting_text: string; color: string } }) {
  return (
    <div aria-label="Preview" className="self-start overflow-hidden rounded-xl border border-border bg-white text-[12px] text-[#111827] shadow-sm">
      <div className="px-4 py-3 text-white" style={{ backgroundColor: f.color }}>
        <div className="truncate text-[14px] font-semibold">{f.title || "Title"}</div>
        {f.subtitle && <div className="truncate opacity-90">{f.subtitle}</div>}
      </div>
      {f.greeting_text && <div className="mx-3 mt-3 whitespace-pre-wrap rounded-lg bg-[#f9fafb] p-2">{f.greeting_text}</div>}
      <div className="space-y-2 p-3">
        {["Your name", "E-mail", "How can we help?"].map((l) => (
          <div key={l}><div className="mb-0.5 font-semibold">{l}</div><div className={cn("rounded-md border border-[#d1d5db]", l.startsWith("How") ? "h-10" : "h-6")} /></div>
        ))}
        <div className="inline-block rounded-md px-3 py-1.5 text-white" style={{ backgroundColor: f.color }}>Start chat</div>
      </div>
    </div>
  );
}
