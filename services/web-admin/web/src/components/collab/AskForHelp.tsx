import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { Check, Hand, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import { collab, collabKey, useCollab, usePeople, type Availability, type Conversation, type Person } from "@/lib/collab";
import { PresenceAvatar, presenceText } from "./presence";
import { tenantPath } from "@/lib/session";

/** The call the agent is on, shared with the request as a call card. */
export interface HelpCall { call_id: string; number?: string | null; name?: string | null; direction?: string | null; queue?: string | null; started_at?: number | null }

const QUICK = ["Customer is asking for a supervisor", "Can you listen in on this call?", "I need approval for a refund", "Not sure how to handle this one"];
const ORDER: Record<Availability, number> = { available: 0, busy: 1, away: 2, dnd: 3, offline: 4 };
const ALL = "all";

/**
 * "Raise hand": an agent asks a supervisor for help in one click. The request goes to the chosen
 * supervisor (or every supervisor who is online) as a chat with an @mention, so it reaches them even
 * on Do not disturb, with the current call attached as a call card.
 */
export function AskForHelp({ call, className }: { call?: HelpCall | null; className?: string }) {
  const c = useCollab();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const people = usePeople(c?.tid ?? "", !!c?.enabled);
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState<string>(ALL);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const sups = useMemo(() => {
    const list = (people.data ?? []).filter((p) => p.user_id !== c?.myId && p.roles.some((r) => r === "supervisor" || r === "tenant_admin"));
    const avail = (p: Person) => ORDER[(c?.store.presence.get(p.user_id) ?? p.presence)?.availability ?? "offline"];
    return list.sort((a, b) => avail(a) - avail(b) || a.display_name.localeCompare(b.display_name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [people.data, c?.myId, open]);
  if (!c?.enabled) return null;

  const online = sups.filter((p) => (c.store.presence.get(p.user_id) ?? p.presence)?.availability !== "offline");

  const send = async () => {
    const targets = to === ALL ? (online.length ? online : sups) : sups.filter((p) => p.user_id === to);
    if (!targets.length) return;
    setBusy(true);
    try {
      const myName = people.data?.find((p) => p.user_id === c.myId)?.display_name ?? "Agent";
      const convs = qc.getQueryData<Conversation[]>(collabKey(c.tid, "conversations")) ?? [];
      let conv: Conversation | undefined;
      if (targets.length === 1) {
        const uid = targets[0]!.user_id;
        conv = convs.find((x) => x.kind === "direct" && x.members.some((m) => m.user_id === uid));
        conv ??= await collab<Conversation>(c.tid, "conversations", { method: "POST", body: { kind: "direct", user_ids: [uid] } });
      } else {
        // One standing "help" group per agent, so requests don't scatter over many chats.
        const title = `Help for ${myName}`;
        conv = convs.find((x) => x.kind === "group" && x.created_by === c.myId && x.title === title);
        if (conv) {
          const missing = targets.filter((t) => !conv!.members.some((m) => m.user_id === t.user_id)).map((t) => t.user_id);
          if (missing.length) await collab(c.tid, `conversations/${conv.id}/members`, { method: "POST", body: { user_ids: missing } });
        } else {
          conv = await collab<Conversation>(c.tid, "conversations", { method: "POST", body: { kind: "group", title, topic: "Help requests from the agent desktop", user_ids: targets.map((t) => t.user_id) } });
        }
      }
      const text = `✋ ${targets.map((t) => `<@${t.user_id}>`).join(" ")} ${note.trim() || "I need help"}`;
      const body = call
        ? {
            kind: "call",
            body: text,
            client_id: crypto.randomUUID(),
            meta: Object.fromEntries(
              Object.entries({
                call_id: call.call_id,
                number: call.number || undefined,
                name: call.name || undefined,
                direction: call.direction || undefined,
                queue: call.queue || undefined,
                started_at: call.started_at ? new Date(call.started_at).toISOString() : undefined,
              }).filter(([, v]) => v !== undefined),
            ),
          }
        : { body: text, client_id: crypto.randomUUID() };
      await collab(c.tid, `conversations/${conv.id}/messages`, { method: "POST", body });
      void qc.invalidateQueries({ queryKey: collabKey(c.tid, "conversations") });
      setOpen(false);
      setNote("");
      const cid = conv.id;
      toast.success(targets.length === 1 ? `Asked ${targets[0]!.display_name} for help` : `Asked ${targets.length} supervisors for help`, {
        action: { label: "Open chat", onClick: () => navigate(tenantPath(c.tid, `team/${cid}`)) },
      });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant="secondary" size="sm" className={className} aria-label="Ask a supervisor for help">
          <Hand className="h-4 w-4 text-amber-500" />Ask for help
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} className="z-50 w-[340px] rounded-2xl border border-border bg-card p-4 shadow-pop animate-slide-up focus:outline-none">
          <div className="text-[14px] font-semibold">Ask a supervisor</div>
          <p className="mt-0.5 text-[12.5px] text-muted-fg">{call ? "Your current call is attached so they can see who it's with." : "They get a chat that reaches them even on Do not disturb."}</p>
          {sups.length === 0 ? (
            <p className="mt-4 rounded-lg bg-muted px-3 py-3 text-[13px] text-muted-fg">Nobody in this tenant is a supervisor yet.</p>
          ) : (
            <>
              <ul className="mt-3 max-h-56 space-y-0.5 overflow-y-auto scroll-thin" role="radiogroup" aria-label="Send to">
                {sups.length > 1 && (
                  <Choice selected={to === ALL} onClick={() => setTo(ALL)}>
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-500/15 text-amber-600"><Hand className="h-4 w-4" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] font-medium">Every supervisor online</span>
                      <span className="block text-[12px] text-muted-fg">{online.length ? `${online.length} online now` : "Nobody is online; all of them get it"}</span>
                    </span>
                  </Choice>
                )}
                {sups.map((p) => {
                  const pr = c.store.presence.get(p.user_id) ?? p.presence;
                  return (
                    <Choice key={p.user_id} selected={to === p.user_id || (sups.length === 1)} onClick={() => setTo(p.user_id)}>
                      <PresenceAvatar userId={p.user_id} name={p.display_name} size={32} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{p.display_name}</span>
                        <span className="block truncate text-[12px] text-muted-fg">{pr ? presenceText(pr) : "Offline"}</span>
                      </span>
                    </Choice>
                  );
                })}
              </ul>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {QUICK.map((q) => (
                  <button key={q} onClick={() => setNote(q)} className={cn("rounded-full border px-2.5 py-1 text-[12px] transition-colors", note === q ? "border-primary bg-primary/10 text-primary" : "border-border hover:bg-muted")}>{q}</button>
                ))}
              </div>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                rows={2}
                placeholder="What do you need? (optional)"
                className="mt-2 w-full resize-none rounded-lg border border-input bg-card px-3 py-2 text-[13px] outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
                }}
              />
              <Button className="mt-2 w-full" loading={busy} onClick={() => void send()} disabled={sups.length > 1 && to !== ALL && !sups.some((p) => p.user_id === to)}>
                <Send className="h-4 w-4" />Send request
              </Button>
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Choice({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <li>
      <button role="radio" aria-checked={selected} onClick={onClick} className={cn("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors", selected ? "bg-primary/[0.08]" : "hover:bg-muted")}>
        {children}
        {selected && <Check className="h-4 w-4 shrink-0 text-primary" />}
      </button>
    </li>
  );
}
