import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Headset, Plus, Save, X } from "lucide-react";
import { agentStatus } from "@/lib/presence-status";
import { errorText } from "@/lib/api";
import { svc, useServiceAvailable } from "@/lib/svc";
import { tenantPath } from "@/lib/session";
import type { Page } from "@/lib/types";
import { cn } from "@/lib/cn";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { ALL_CHANNELS, CHANNEL_LABEL, DEFAULT_CAPACITY, type AnyChannel } from "@/lib/channels";

// ACD shapes (services/acd/openapi.yaml)
type Channel = AnyChannel;
interface SkillLevel { skill_id?: string; name: string; level: number }
interface Skill { id: string; name: string; description: string | null }
interface Queue { id: string; name: string; display_name: string; number: string | null; channels: Channel[]; enabled: boolean; members?: string[] | null }
type Capacity = Record<Channel, number>;
interface Agent {
  id: string; extension: string | null; display_name: string; enabled: boolean; skills: SkillLevel[]; capacity: Capacity;
  live: { state: string; reason: string | null; answered_today?: number } | null;
}

const CHANNELS: Array<{ id: Channel; label: string; max: number }> = ALL_CHANNELS.map((id) => ({ id, label: id === "voice" ? "Calls" : CHANNEL_LABEL[id], max: id === "voice" ? 1 : 50 }));
const STATE: Record<string, { label: string; tone: "success" | "warning" | "info" | "neutral" }> = {
  available: { label: "Available", tone: "success" }, reserved: { label: "Ringing", tone: "info" }, on_call: { label: "On a call", tone: "info" },
  wrap_up: { label: "Wrap-up", tone: "info" }, away: { label: "Away", tone: "warning" }, logged_out: { label: "Logged out", tone: "neutral" },
};

/**
 * The person as a contact-center agent: queues, skills with levels, how many chats/e-mails at once,
 * and whether they take queue calls at all. Everything is stored by the ACD; this is a view on it.
 */
export function CallCenterTab({ tid, extension, displayName, canEdit }: { tid: string; extension: string; displayName: string; canEdit: boolean }) {
  const available = useServiceAvailable("acd");
  const qc = useQueryClient();
  const agents = useQuery({ queryKey: ["acd", tid, "agents"], queryFn: () => svc<Page<Agent>>("acd", `tenants/${tid}/agents?limit=200`), enabled: available });
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<Page<Queue>>("acd", `tenants/${tid}/queues?limit=200`), enabled: available });
  const skills = useQuery({ queryKey: ["acd", tid, "skills"], queryFn: () => svc<Page<Skill>>("acd", `tenants/${tid}/skills?limit=200`), enabled: available });
  const agent = agents.data?.items.find((a) => a.extension === extension) ?? null;

  const [enabled, setEnabled] = useState(true);
  const [cap, setCap] = useState<Capacity>({ ...DEFAULT_CAPACITY });
  const [mySkills, setMySkills] = useState<SkillLevel[]>([]);
  const [inQueues, setInQueues] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState("");

  const memberOf = useMemo(() => new Set((queues.data?.items ?? []).filter((q) => agent && q.members?.includes(agent.id)).map((q) => q.id)), [queues.data, agent]);
  useEffect(() => {
    if (!agent) return;
    setEnabled(agent.enabled);
    setCap({ ...DEFAULT_CAPACITY, ...agent.capacity });
    setMySkills(agent.skills.map((s) => ({ name: s.name, level: s.level })));
  }, [agent]);
  useEffect(() => setInQueues(new Set(memberOf)), [memberOf]);

  if (!available) return <Card><EmptyState icon={<Headset />} title="Contact center is not running" description="Queues and agents need the routing service on this system." /></Card>;
  if (agents.isLoading || queues.isLoading) return <Skeleton className="h-96" />;

  const refresh = () => qc.invalidateQueries({ queryKey: ["acd", tid] });

  if (!agent) {
    return (
      <Card>
        <EmptyState icon={<Headset />} title={`${displayName} is not an agent`} description="Agents take calls and chats from queues. Make them one to pick queues, skills and how many chats they handle at once."
          action={canEdit && <Button loading={busy} onClick={async () => {
            setBusy(true);
            try {
              await svc("acd", `tenants/${tid}/agents`, { method: "POST", body: { extension } });
              toast.success(`${displayName} is now an agent`);
              refresh();
            } catch (e) {
              toast.error(errorText(e));
            }
            setBusy(false);
          }}><Plus className="h-4 w-4" />Make an agent</Button>} />
      </Card>
    );
  }

  const dirty = enabled !== agent.enabled
    || CHANNELS.some((c) => cap[c.id] !== (agent.capacity?.[c.id] ?? cap[c.id]))
    || JSON.stringify(mySkills) !== JSON.stringify(agent.skills.map((s) => ({ name: s.name, level: s.level })))
    || inQueues.size !== memberOf.size || [...inQueues].some((q) => !memberOf.has(q));

  async function save() {
    setBusy(true);
    try {
      await svc("acd", `tenants/${tid}/agents/${agent!.id}`, { method: "PATCH", body: { enabled, capacity: cap, skills: mySkills } });
      // Queue membership lives on the queue: patch only queues whose membership changed.
      for (const q of queues.data?.items ?? []) {
        const was = memberOf.has(q.id);
        const now = inQueues.has(q.id);
        if (was === now) continue;
        const members = new Set(q.members ?? []);
        if (now) members.add(agent!.id); else members.delete(agent!.id);
        await svc("acd", `tenants/${tid}/queues/${q.id}`, { method: "PATCH", body: { members: [...members] } });
      }
      toast.success("Contact center settings saved");
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
    setBusy(false);
  }

  const free = (skills.data?.items ?? []).filter((s) => !mySkills.some((m) => m.name === s.name));
  const live = agent.live ? STATE[agent.live.state] ?? { label: agent.live.state, tone: "neutral" as const } : STATE.logged_out!;

  return (
    <>
      <Card>
        <CardHeader title="Agent" description="Takes calls and chats from the queues below."
          action={<div className="flex items-center gap-2"><Badge tone={live.tone}>{agent.live?.state === "away" ? agentStatus("away", agent.live.reason).en : live.label}</Badge>{agent.live?.answered_today !== undefined && <span className="text-[12.5px] text-muted-fg">{agent.live.answered_today} answered today</span>}</div>} />
        <CardBody className="space-y-4">
          <label className="flex items-start justify-between gap-4">
            <span><span className="block text-[13.5px] font-medium">Takes queue contacts</span><span className="block text-[12.5px] text-muted-fg">Off keeps the settings but offers them nothing.</span></span>
            <Switch checked={enabled} onCheckedChange={setEnabled} />
          </label>
          <div>
            <div className="mb-2 text-[13px] font-medium">At the same time</div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {CHANNELS.map((c) => (
                <label key={c.id} className="space-y-1">
                  <span className="block text-[12.5px] text-muted-fg">{c.label}</span>
                  <Input type="number" min={0} max={c.max} value={cap[c.id]} onChange={(e) => setCap({ ...cap, [c.id]: Math.max(0, Math.min(c.max, Number(e.target.value) || 0)) })} />
                </label>
              ))}
            </div>
            <p className="mt-1.5 text-[12.5px] text-muted-fg">0 = never offered that channel.</p>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Queues" description="Contacts from these queues are offered to them." action={<Link to={tenantPath(tid, "queues")}><Button size="sm" variant="secondary">Manage queues</Button></Link>} />
        <CardBody>
          {queues.data?.items.length ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {queues.data.items.map((q) => {
                const on = inQueues.has(q.id);
                return (
                  <button key={q.id} type="button" aria-pressed={on} onClick={() => { const n = new Set(inQueues); if (on) n.delete(q.id); else n.add(q.id); setInQueues(n); }}
                    className={cn("flex items-center justify-between rounded-lg border px-3 py-2 text-left text-[13px]", on ? "border-primary bg-primary/5" : "border-border hover:bg-muted")}>
                    <span><span className="font-medium">{q.display_name || q.name}</span>{q.number && <span className="ml-2 font-mono text-muted-fg">{q.number}</span>}<span className="ml-2 text-[12px] text-muted-fg">{q.channels.join(", ")}</span></span>
                    <span className={cn("h-4 w-4 rounded border", on ? "border-primary bg-primary" : "border-border")} />
                  </button>
                );
              })}
            </div>
          ) : <p className="text-[13px] text-muted-fg">No queues yet.</p>}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Skills" description="Queues that ask for a skill offer contacts to agents at or above the level they need. 5 is expert." />
        <CardBody className="space-y-3">
          {mySkills.length === 0 && <p className="text-[13px] text-muted-fg">No skills yet.</p>}
          {mySkills.map((s, i) => (
            <div key={s.name} className="flex items-center gap-3">
              <span className="w-40 truncate font-mono text-[13px]">{s.name}</span>
              <div className="flex gap-1" role="radiogroup" aria-label={`${s.name} level`}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button key={n} type="button" role="radio" aria-checked={s.level === n} onClick={() => setMySkills(mySkills.map((x, j) => (j === i ? { ...x, level: n } : x)))}
                    className={cn("h-8 w-8 rounded-md border text-[13px] font-medium", n <= s.level ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg")}>{n}</button>
                ))}
              </div>
              <Button variant="ghost" size="iconSm" aria-label={`Remove ${s.name}`} onClick={() => setMySkills(mySkills.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
            </div>
          ))}
          {free.length > 0 && (
            <div className="flex items-center gap-2">
              <Select className="w-56" value={pick} placeholder="Add a skill" onValueChange={setPick} options={free.map((s) => ({ value: s.name, label: s.name }))} />
              <Button size="sm" variant="secondary" disabled={!pick} onClick={() => { setMySkills([...mySkills, { name: pick, level: 3 }]); setPick(""); }}><Plus className="h-3.5 w-3.5" />Add</Button>
            </div>
          )}
          {!skills.data?.items.length && <p className="text-[12.5px] text-muted-fg">Create skills (e.g. lang_ar, billing) under Queues, Skills.</p>}
        </CardBody>
      </Card>

      {canEdit && (
        <div className="flex justify-end">
          <Button onClick={save} disabled={!dirty} loading={busy}><Save className="h-4 w-4" />Save contact center settings</Button>
        </div>
      )}
    </>
  );
}
