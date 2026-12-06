import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { MessageCircle, Phone, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { errorText } from "@/lib/api";
import { usePhone } from "@/lib/phone";
import { ROLE_LABEL, type Role } from "@/lib/types";
import { collab, collabKey, useCollab, usePresence, type Conversation, type DirectoryEntry, type Person } from "@/lib/collab";
import { PresenceAvatar, PresenceLabel } from "./presence";
import { relative } from "@/lib/format";
import { tenantPath } from "@/lib/session";

/** Opens the direct chat with a colleague, creating it the first time. */
export function useOpenChat() {
  const c = useCollab();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const open = useCallback(
    async (userId: string) => {
      if (!c?.enabled) return;
      const list = qc.getQueryData<Conversation[]>(collabKey(c.tid, "conversations")) ?? [];
      const existing = list.find((x) => x.kind === "direct" && x.members.some((m) => m.user_id === userId) && (userId !== c.myId || x.members.length === 1));
      if (existing) {
        navigate(tenantPath(c.tid, `team/${existing.id}`));
        return;
      }
      setBusy(true);
      try {
        const conv = await collab<Conversation>(c.tid, "conversations", { method: "POST", body: { kind: "direct", user_ids: [userId] } });
        qc.setQueryData<Conversation[]>(collabKey(c.tid, "conversations"), (old) => (old ? [conv, ...old.filter((x) => x.id !== conv.id)] : old));
        navigate(tenantPath(c.tid, `team/${conv.id}`));
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [c, qc, navigate],
  );
  return { open, busy };
}

/** Calls a colleague's extension on the browser phone. */
export function useCallPerson() {
  const { phone } = usePhone();
  return useCallback(
    (ext: string | null | undefined) => {
      if (!ext) return;
      try {
        if (!phone) throw new Error("The browser phone is not available here");
        phone.dial(ext);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Could not place the call");
      }
    },
    [phone],
  );
}

export function useToggleFavorite() {
  const c = useCollab();
  const qc = useQueryClient();
  return useCallback(
    async (p: Person) => {
      if (!c?.enabled) return;
      const next = !p.favorite;
      qc.setQueryData<Person[]>(collabKey(c.tid, "people"), (old) => old?.map((x) => (x.user_id === p.user_id ? { ...x, favorite: next } : x)));
      qc.setQueryData<{ items: DirectoryEntry[] }>(collabKey(c.tid, "directory"), (old) =>
        old ? { ...old, items: old.items.map((x) => (x.user_id === p.user_id ? { ...x, favorite: next } : x)) } : old,
      );
      try {
        await collab(c.tid, `favorites/${p.user_id}`, { method: next ? "PUT" : "DELETE" });
      } catch (e) {
        toast.error(errorText(e));
        void qc.invalidateQueries({ queryKey: collabKey(c.tid, "people") });
        void qc.invalidateQueries({ queryKey: collabKey(c.tid, "directory") });
      }
    },
    [c, qc],
  );
}

/** A colleague's card: live presence, status message, how to reach them. */
export function ProfileDialog({ person, onOpenChange }: { person: Person | null; onOpenChange: (v: boolean) => void }) {
  const c = useCollab();
  const live = usePresence(person?.user_id);
  const p = live ?? person?.presence ?? null;
  const { open: openChat, busy } = useOpenChat();
  const call = useCallPerson();
  const fav = useToggleFavorite();
  const qcPeople = useQueryClient().getQueryData<Person[]>(collabKey(c?.tid ?? "", "people"));
  const current = (person && qcPeople?.find((x) => x.user_id === person.user_id)) ?? person;
  if (!person || !current) return null;
  const me = current.user_id === c?.myId;
  return (
    <Dialog open={!!person} onOpenChange={onOpenChange} title={current.display_name} description={[current.title, current.department].filter(Boolean).join(" · ") || undefined}>
      <div className="space-y-4">
        <div className="flex items-center gap-4">
          <PresenceAvatar userId={current.user_id} name={current.display_name} size={64} presence={p} />
          <div className="min-w-0 space-y-1">
            <PresenceLabel p={p} className="text-[14px]" />
            {p?.message && (
              <div className="rounded-lg bg-muted px-2.5 py-1.5 text-[13px]">
                {p.message_emoji && <span className="mr-1">{p.message_emoji}</span>}
                {p.message}
              </div>
            )}
            {p?.availability === "offline" && p.last_seen_at && <div className="text-[12.5px] text-muted-fg">Last seen {relative(p.last_seen_at)}</div>}
            {p && p.clients.length > 0 && <div className="text-[12px] text-muted-fg">Signed in on {p.clients.map(clientName).join(", ")}</div>}
            {p && current.extension && p.phone_online != null && (
              <div className="text-[12px] text-muted-fg">{p.phone_online ? `Phone on ${current.extension} is online` : `No phone signed in on ${current.extension}`}</div>
            )}
          </div>
        </div>
        <dl className="grid grid-cols-[110px_1fr] gap-y-2 text-[13px]">
          <dt className="text-muted-fg">Extension</dt>
          <dd className="font-mono">{current.extension ?? "None"}</dd>
          <dt className="text-muted-fg">Email</dt>
          <dd className="truncate"><a className="text-primary hover:underline" href={`mailto:${current.email}`}>{current.email}</a></dd>
          <dt className="text-muted-fg">Role</dt>
          <dd>{current.roles.map((r) => ROLE_LABEL[r as Role] ?? r).join(", ") || "None"}</dd>
        </dl>
        {!me && (
          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            <Button loading={busy} onClick={() => void openChat(current.user_id).then(() => onOpenChange(false))}>
              <MessageCircle className="h-4 w-4" />Chat
            </Button>
            <Button variant="secondary" disabled={!current.extension} onClick={() => { call(current.extension); onOpenChange(false); }}>
              <Phone className="h-4 w-4" />Call {current.extension ?? ""}
            </Button>
            <Button variant="ghost" onClick={() => void fav(current)}>
              <Star className={current.favorite ? "h-4 w-4 fill-amber-400 text-amber-400" : "h-4 w-4"} />
              {current.favorite ? "Remove favourite" : "Add to favourites"}
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

const clientName = (k: string) => ({ web: "web", desktop: "desktop app", "chrome-extension": "Chrome", android: "Android" } as Record<string, string>)[k] ?? k;
