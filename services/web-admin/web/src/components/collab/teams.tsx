import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Globe, Lock, LogOut, Search, Shield, Trash2, UserMinus, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import { errorText } from "@/lib/api";
import { collab, collabKey, useCollab, useTeams, type Conversation, type Person, type Team, type TeamColor } from "@/lib/collab";
import { PresenceAvatar, PresenceLabel } from "./presence";
import { PeoplePicker } from "./PeoplePicker";
import { TEAM_COLORS, TeamAvatar } from "./bits";

/** Dialogs for teams: create, add a channel, manage (members and settings), browse public teams. */

function useRefreshTeams() {
  const c = useCollab()!;
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: collabKey(c.tid, "teams") });
    void qc.invalidateQueries({ queryKey: collabKey(c.tid, "team") });
    void qc.invalidateQueries({ queryKey: collabKey(c.tid, "conversations") });
  };
}

function Privacy({ value, onChange }: { value: "public" | "private"; onChange: (v: "public" | "private") => void }) {
  const opts = [
    { v: "private" as const, icon: <Lock className="h-4 w-4" />, label: "Private", hint: "Only people the owners add can find and join it" },
    { v: "public" as const, icon: <Globe className="h-4 w-4" />, label: "Public", hint: "Anyone in the company can find and join it" },
  ];
  return (
    <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Privacy">
      {opts.map((o) => (
        <button
          key={o.v}
          type="button"
          role="radio"
          aria-checked={value === o.v}
          onClick={() => onChange(o.v)}
          className={cn("flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors", value === o.v ? "border-primary bg-primary/[0.06]" : "border-border hover:bg-muted")}
        >
          <span className={cn("mt-0.5", value === o.v ? "text-primary" : "text-muted-fg")}>{o.icon}</span>
          <span>
            <span className="block text-[13px] font-semibold">{o.label}</span>
            <span className="block text-[11.5px] text-muted-fg">{o.hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function Colors({ value, onChange, name }: { value: TeamColor; onChange: (v: TeamColor) => void; name: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Team colour">
      {TEAM_COLORS.map((col) => (
        <button key={col} type="button" role="radio" aria-checked={value === col} aria-label={col} onClick={() => onChange(col)} className={cn("rounded-[10px] p-0.5 ring-offset-2 ring-offset-card", value === col && "ring-2 ring-primary")}>
          <TeamAvatar name={name || "Team"} color={col} size={30} />
        </button>
      ))}
    </div>
  );
}

/** Pick people inside a dialog (search + checkboxes). */
function PeopleChecklist({ people, picked, onToggle }: { people: Person[]; picked: string[]; onToggle: (id: string) => void }) {
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return people.filter((p) => !s || p.display_name.toLowerCase().includes(s) || (p.department ?? "").toLowerCase().includes(s) || (p.extension ?? "").startsWith(s)).slice(0, 80);
  }, [people, q]);
  return (
    <div className="rounded-xl border border-border">
      <div className="relative border-b border-border p-2">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" aria-label="Search people" className="pl-8" />
      </div>
      <ul className="max-h-56 overflow-y-auto p-1 scroll-thin">
        {list.map((p) => {
          const on = picked.includes(p.user_id);
          return (
            <li key={p.user_id}>
              <button type="button" onClick={() => onToggle(p.user_id)} aria-pressed={on} className={cn("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-muted", on && "bg-primary/[0.06]")}>
                <PresenceAvatar userId={p.user_id} name={p.display_name} size={28} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{p.display_name}</span>
                  <span className="block truncate text-[11.5px] text-muted-fg">{[p.title, p.department].filter(Boolean).join(" · ") || p.email}</span>
                </span>
                <span className={cn("flex h-5 w-5 items-center justify-center rounded-md border", on ? "border-primary bg-primary text-primary-fg" : "border-input")}>{on && <Check className="h-3.5 w-3.5" />}</span>
              </button>
            </li>
          );
        })}
        {!list.length && <li className="px-3 py-4 text-center text-[12.5px] text-muted-fg">Nobody matches “{q}”.</li>}
      </ul>
    </div>
  );
}

export function CreateTeamDialog({ open, onOpenChange, people, onCreated }: { open: boolean; onOpenChange: (v: boolean) => void; people: Person[]; onCreated: (t: Team) => void }) {
  const c = useCollab()!;
  const refresh = useRefreshTeams();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("private");
  const [color, setColor] = useState<TeamColor>("indigo");
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    if (open) {
      setName("");
      setDescription("");
      setVisibility("private");
      setColor(TEAM_COLORS[Math.floor(Math.random() * 6)]!);
      setPicked([]);
    }
  }, [open]);
  const create = useMutation({
    mutationFn: () => collab<Team>(c.tid, "teams", { method: "POST", body: { name: name.trim(), description: description.trim(), visibility, color, user_ids: picked } }),
    onSuccess: (t) => {
      refresh();
      onOpenChange(false);
      toast.success(`Team “${t.name}” created with a General channel`);
      onCreated(t);
    },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      wide
      title="Create a team"
      description="A team brings people together with channels for each topic. It starts with a General channel."
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={create.isPending} disabled={!name.trim()} onClick={() => create.mutate()} data-testid="create-team-submit">Create team</Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-4">
          <TeamAvatar name={name || "Team"} color={color} size={56} />
          <div className="min-w-0 flex-1 space-y-3">
            <Field label="Team name" htmlFor="team-name">
              <Input id="team-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Customer care" autoFocus />
            </Field>
            <Field label="Description" htmlFor="team-desc">
              <Input id="team-desc" value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} placeholder="What does this team work on?" />
            </Field>
          </div>
        </div>
        <Field label="Colour"><Colors value={color} onChange={setColor} name={name} /></Field>
        <Field label="Privacy"><Privacy value={visibility} onChange={setVisibility} /></Field>
        <Field label={`Members${picked.length ? ` (${picked.length} picked)` : ""}`} hint="You are the owner. You can add people later too.">
          <PeopleChecklist people={people} picked={picked} onToggle={(id) => setPicked((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]))} />
        </Field>
      </div>
    </Dialog>
  );
}

export function AddChannelDialog({ team, onOpenChange, onCreated }: { team: Team | null; onOpenChange: (v: boolean) => void; onCreated: (c: Conversation) => void }) {
  const c = useCollab()!;
  const refresh = useRefreshTeams();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  useEffect(() => {
    if (team) {
      setName("");
      setDescription("");
    }
  }, [team]);
  const create = useMutation({
    mutationFn: () => collab<Conversation>(c.tid, `teams/${team!.id}/channels`, { method: "POST", body: { name: name.trim(), description: description.trim() } }),
    onSuccess: (conv) => {
      refresh();
      onOpenChange(false);
      onCreated(conv);
    },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog
      open={!!team}
      onOpenChange={onOpenChange}
      title={`Add a channel to ${team?.name ?? "the team"}`}
      description="Everyone in the team can see and post in it."
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={create.isPending} disabled={!name.trim()} onClick={() => create.mutate()} data-testid="add-channel-submit">Add channel</Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Channel name" htmlFor="new-ch-name">
          <Input id="new-ch-name" value={name} maxLength={50} onChange={(e) => setName(e.target.value)} placeholder="e.g. Escalations" autoFocus />
        </Field>
        <Field label="Description (optional)" htmlFor="new-ch-desc">
          <Input id="new-ch-desc" value={description} maxLength={250} onChange={(e) => setDescription(e.target.value)} placeholder="What's this channel for?" />
        </Field>
      </div>
    </Dialog>
  );
}

export function ManageTeamDialog({ teamId, onOpenChange, people, onOpenProfile, onLeft }: {
  teamId: string | null; onOpenChange: (v: boolean) => void; people: Map<string, Person>; onOpenProfile: (id: string) => void; onLeft: () => void;
}) {
  const c = useCollab()!;
  const refresh = useRefreshTeams();
  const [tab, setTab] = useState<"members" | "settings">("members");
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<"leave" | "delete" | null>(null);
  const q = useQuery({
    queryKey: collabKey(c.tid, "team", teamId),
    queryFn: () => collab<Team>(c.tid, `teams/${teamId}`),
    enabled: !!teamId,
  });
  const t = q.data;
  const owner = t?.my_role === "owner";
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("private");
  const [color, setColor] = useState<TeamColor>("indigo");
  useEffect(() => {
    if (t) {
      setName(t.name);
      setDescription(t.description ?? "");
      setVisibility(t.visibility);
      setColor(t.color);
    }
  }, [t]);
  useEffect(() => {
    if (teamId) setTab("members");
  }, [teamId]);
  const after = () => {
    refresh();
    void q.refetch();
  };
  const add = useMutation({
    mutationFn: (ids: string[]) => collab(c.tid, `teams/${teamId}/members`, { method: "POST", body: { user_ids: ids } }),
    onSuccess: () => { setAdding(false); after(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const role = useMutation({
    mutationFn: (v: { uid: string; role: "owner" | "member" }) => collab(c.tid, `teams/${teamId}/members/${v.uid}`, { method: "PATCH", body: { role: v.role } }),
    onSuccess: after,
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (uid: string) => collab(c.tid, `teams/${teamId}/members/${uid}`, { method: "DELETE" }),
    onSuccess: (_d, uid) => {
      if (uid === c.myId) {
        setConfirm(null);
        refresh();
        onOpenChange(false);
        onLeft();
      } else after();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const save = useMutation({
    mutationFn: () => collab(c.tid, `teams/${teamId}`, { method: "PATCH", body: { name: name.trim(), description: description.trim(), visibility, color } }),
    onSuccess: () => { after(); toast.success("Team updated"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const del = useMutation({
    mutationFn: () => collab(c.tid, `teams/${teamId}`, { method: "DELETE" }),
    onSuccess: () => { setConfirm(null); refresh(); onOpenChange(false); onLeft(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const dirty = t && (name.trim() !== t.name || description.trim() !== (t.description ?? "") || visibility !== t.visibility || color !== t.color);
  const name_ = (id: string) => people.get(id)?.display_name ?? "Former colleague";

  return (
    <Dialog open={!!teamId} onOpenChange={onOpenChange} wide title={t ? <span className="flex items-center gap-2.5"><TeamAvatar name={t.name} color={t.color} size={28} />{t.name}</span> : "Team"} description={t ? `${t.visibility === "public" ? "Public" : "Private"} team · ${t.member_count} ${t.member_count === 1 ? "person" : "people"}` : undefined}>
      <div className="mb-3 flex gap-5 border-b border-border" role="tablist">
        {(["members", "settings"] as const).map((x) => (
          <button key={x} role="tab" aria-selected={tab === x} onClick={() => setTab(x)} className={cn("-mb-px border-b-2 pb-2 text-[13px] font-medium", tab === x ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg")}>
            {x === "members" ? "Members" : "Settings"}
          </button>
        ))}
      </div>
      {tab === "members" ? (
        <div className="space-y-3">
          {owner && <Button size="sm" onClick={() => setAdding(true)}><UserPlus className="h-4 w-4" /> Add people</Button>}
          <ul className="max-h-[46vh] space-y-0.5 overflow-y-auto scroll-thin">
            {(t?.members ?? []).map((m) => (
              <li key={m.user_id} className="group flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-muted">
                <button className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={() => onOpenProfile(m.user_id)}>
                  <PresenceAvatar userId={m.user_id} name={name_(m.user_id)} size={32} />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium">{name_(m.user_id)}{m.user_id === c.myId && " (you)"}</span>
                    <PresenceLabel userId={m.user_id} p={people.get(m.user_id)?.presence} className="text-[11.5px]" />
                  </span>
                </button>
                {m.role === "owner" && <span className="rounded bg-primary/10 px-1.5 text-[10.5px] font-medium text-primary dark:text-blue-200">Owner</span>}
                {owner && m.user_id !== c.myId && (
                  <span className="flex gap-0.5">
                    <Button size="sm" variant="ghost" onClick={() => role.mutate({ uid: m.user_id, role: m.role === "owner" ? "member" : "owner" })} aria-label={m.role === "owner" ? `Make ${name_(m.user_id)} a member` : `Make ${name_(m.user_id)} an owner`}>
                      <Shield className="h-3.5 w-3.5" />{m.role === "owner" ? "Make member" : "Make owner"}
                    </Button>
                    <Button size="iconSm" variant="ghost" onClick={() => remove.mutate(m.user_id)} aria-label={`Remove ${name_(m.user_id)}`}><UserMinus className="h-4 w-4" /></Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
          <div className="flex justify-end border-t border-border pt-3">
            <Button variant="outlineDanger" size="sm" onClick={() => setConfirm("leave")}><LogOut className="h-4 w-4" /> Leave team</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {!owner && <p className="rounded-lg bg-muted px-3 py-2 text-[12.5px] text-muted-fg">Only the team's owners can change these settings.</p>}
          <Field label="Team name" htmlFor="mt-name"><Input id="mt-name" value={name} disabled={!owner} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Description" htmlFor="mt-desc"><Input id="mt-desc" value={description} disabled={!owner} maxLength={500} onChange={(e) => setDescription(e.target.value)} /></Field>
          {owner && <Field label="Colour"><Colors value={color} onChange={setColor} name={name} /></Field>}
          {owner && <Field label="Privacy"><Privacy value={visibility} onChange={setVisibility} /></Field>}
          {owner && (
            <div className="flex items-center justify-between border-t border-border pt-3">
              <Button variant="outlineDanger" size="sm" onClick={() => setConfirm("delete")}><Trash2 className="h-4 w-4" /> Delete team</Button>
              <Button loading={save.isPending} disabled={!dirty || !name.trim()} onClick={() => save.mutate()}>Save changes</Button>
            </div>
          )}
        </div>
      )}
      <PeoplePicker open={adding} onOpenChange={setAdding} people={[...people.values()]} exclude={(t?.members ?? []).map((m) => m.user_id)} mode="add" busy={add.isPending} onDone={(v) => add.mutate(v.user_ids)} />
      <Dialog
        open={!!confirm}
        onOpenChange={(v) => !v && setConfirm(null)}
        title={confirm === "delete" ? `Delete “${t?.name}”?` : `Leave “${t?.name}”?`}
        description={confirm === "delete" ? "Every channel, post, reply and file in the team is removed for everyone. This can't be undone." : "You leave every channel in the team. An owner can add you back."}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)}>Cancel</Button>
            {confirm === "delete"
              ? <Button variant="danger" loading={del.isPending} onClick={() => del.mutate()}>Delete team</Button>
              : <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(c.myId)}>Leave</Button>}
          </>
        }
      />
    </Dialog>
  );
}

export function BrowseTeamsDialog({ open, onOpenChange, onJoined }: { open: boolean; onOpenChange: (v: boolean) => void; onJoined: (t: Team) => void }) {
  const c = useCollab()!;
  const refresh = useRefreshTeams();
  const teams = useTeams(c.tid, open, true);
  const join = useMutation({
    mutationFn: (id: string) => collab<Team>(c.tid, `teams/${id}/join`, { method: "POST" }),
    onSuccess: (t) => {
      refresh();
      toast.success(`You joined ${t.name}`);
      onOpenChange(false);
      onJoined(t);
    },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} wide title="Join a team" description="Public teams anyone in the company can join.">
      {teams.isLoading ? (
        <div className="py-8 text-center text-[13px] text-muted-fg">Loading teams…</div>
      ) : !teams.data?.length ? (
        <div className="py-8 text-center text-[13px] text-muted-fg">There are no public teams you aren't already in.</div>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2">
          {teams.data.map((t) => (
            <li key={t.id} className="flex items-start gap-3 rounded-xl border border-border p-3">
              <TeamAvatar name={t.name} color={t.color} size={40} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px] font-semibold">{t.name}</div>
                <div className="line-clamp-2 text-[12px] text-muted-fg">{t.description || "No description"}</div>
                <div className="mt-1 text-[11.5px] text-muted-fg">{t.member_count} {t.member_count === 1 ? "member" : "members"}</div>
              </div>
              <Button size="sm" variant="secondary" loading={join.isPending && join.variables === t.id} onClick={() => join.mutate(t.id)}>Join</Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
