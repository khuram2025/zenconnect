import { useMemo, useState } from "react";
import { Check, Search, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import type { Person } from "@/lib/collab";
import { PresenceAvatar, PresenceLabel } from "./presence";

/**
 * Pick colleagues: for a new chat (one person = direct chat, more = group with a name),
 * or to add people to a group.
 */
export function PeoplePicker({
  open, onOpenChange, people, exclude = [], mode, canAnnounce, busy, onDone,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  people: Person[];
  exclude?: string[];
  mode: "new" | "add";
  canAnnounce?: boolean;
  busy?: boolean;
  onDone: (v: { user_ids: string[]; title?: string; topic?: string; announcement?: boolean }) => void;
}) {
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [announce, setAnnounce] = useState(false);
  const skip = useMemo(() => new Set(exclude), [exclude]);
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return people
      .filter((p) => !skip.has(p.user_id))
      .filter((p) => !s || p.display_name.toLowerCase().includes(s) || p.email.toLowerCase().includes(s) || (p.extension ?? "").startsWith(s) || (p.department ?? "").toLowerCase().includes(s));
  }, [people, q, skip]);
  const byId = useMemo(() => new Map(people.map((p) => [p.user_id, p])), [people]);
  const group = mode === "new" && (picked.length > 1 || announce);
  const toggle = (id: string) => setPicked((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));
  const reset = () => {
    setQ("");
    setPicked([]);
    setTitle("");
    setAnnounce(false);
  };
  const submit = () => {
    if (!picked.length || (group && !title.trim())) return;
    onDone({ user_ids: picked, ...(group ? { title: title.trim(), announcement: announce } : {}) });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
      title={mode === "new" ? "New chat" : "Add people"}
      description={mode === "new" ? "Pick one colleague for a direct chat, or several for a group." : "They will see the conversation's history from now on."}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={submit} loading={busy} disabled={!picked.length || (group && !title.trim())}>
            {mode === "add" ? `Add ${picked.length || ""}`.trim() : group ? (announce ? "Create channel" : "Create group") : "Open chat"}
          </Button>
        </>
      }
    >
      {picked.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          {picked.map((id) => (
            <span key={id} className="inline-flex items-center gap-1 rounded-full bg-primary/10 py-0.5 pl-1 pr-1.5 text-[12.5px] font-medium text-primary">
              <PresenceAvatar userId={id} name={byId.get(id)?.display_name ?? "?"} size={18} />
              {byId.get(id)?.display_name}
              <button onClick={() => toggle(id)} aria-label={`Remove ${byId.get(id)?.display_name}`} className="rounded-full p-0.5 hover:bg-primary/15">
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {group && (
        <div className="mb-3">
          <Field label={announce ? "Channel name" : "Group name"} htmlFor="grp-title">
            <Input id="grp-title" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={announce ? "e.g. Floor announcements" : "e.g. Billing team"} autoFocus />
          </Field>
        </div>
      )}
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, extension or team" className="pl-8" autoFocus={!group} aria-label="Search people" />
      </div>
      <ul className="mt-2 max-h-[300px] overflow-y-auto scroll-thin" role="listbox" aria-multiselectable>
        {list.map((p) => {
          const on = picked.includes(p.user_id);
          return (
            <li key={p.user_id}>
              <button
                role="option"
                aria-selected={on}
                onClick={() => toggle(p.user_id)}
                className={cn("flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-muted", on && "bg-primary/5")}
              >
                <PresenceAvatar userId={p.user_id} name={p.display_name} size={32} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium">{p.display_name}{p.extension && <span className="ml-1.5 font-mono text-[11.5px] text-muted-fg">{p.extension}</span>}</span>
                  <PresenceLabel p={p.presence} userId={p.user_id} className="text-[12px]" />
                </span>
                <span className={cn("flex h-5 w-5 items-center justify-center rounded-md border", on ? "border-primary bg-primary text-primary-fg" : "border-input")}>{on && <Check className="h-3.5 w-3.5" />}</span>
              </button>
            </li>
          );
        })}
        {!list.length && <li className="px-2 py-6 text-center text-[13px] text-muted-fg">No one matches “{q}”.</li>}
      </ul>
      {mode === "new" && canAnnounce && (
        <label className="mt-3 flex items-start gap-2 text-[12.5px]">
          <input type="checkbox" className="mt-0.5" checked={announce} onChange={(e) => setAnnounce(e.target.checked)} />
          <span>
            <span className="font-medium">Announcement channel</span>
            <span className="block text-muted-fg">Only you (and owners you add) can post; everyone else reads and reacts.</span>
          </span>
        </label>
      )}
    </Dialog>
  );
}
