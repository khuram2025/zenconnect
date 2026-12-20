import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Megaphone, Phone, SkipForward, Timer, UserRound } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { cn } from "@/lib/cn";
import { phone } from "@/lib/format";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

// Preview dialing on the agent desktop (dialer openapi: preview/next, dial, skip, disposition).
// The campaign list comes from web-admin (/agent/preview_campaigns); every action goes through
// the service proxy with the agent's own token, whose `ext` claim the dialer checks.

interface Disposition { code: string; label: string; final?: boolean; success?: boolean; callback?: boolean; dnc?: boolean }
interface PreviewCampaign {
  id: string; name: string; description: string | null; queue_number: string | null;
  preview_seconds: number | null; preview_auto_dial: boolean; dispositions: Disposition[];
}
interface Attempt { id: string; campaign_id: string; phone: string; attempt_no: number; preview_until?: string; disposition?: string }
interface RecordRow { id: string; phone: string; timezone?: string; fields?: Record<string, unknown>; external_ref?: string; attempts?: number; last_outcome?: string }
interface Preview { attempt: Attempt; record: RecordRow }

const FIELD_ORDER = ["name", "first_name", "last_name", "company", "account", "email", "city", "country", "notes"];
/** Campaign names are slugs (renewals_q1); show them as words. */
const title = (c: PreviewCampaign) => c.name.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const label = (k: string) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const REFUSED: Record<string, string> = {
  dnc: "it is on a do-not-call list", no_consent: "there is no consent on record", outside_hours: "it is outside calling hours there",
  holiday: "it is a public holiday there", daily_cap: "the daily attempt limit is reached",
};
// Why the dialer couldn't ring the agent's own phone (the contact goes back to the list).
const AGENT_SIDE: Record<string, string> = {
  unregistered: "Your phone isn't connected. Turn on the browser phone or register your desk phone, then try again",
  unknown_extension: "The phone system doesn't know your extension yet",
  busy: "Your phone is busy", rejected: "Your phone declined the call",
  capacity: "The phone system is at capacity. Try again in a moment", timeout: "The phone system didn't answer in time",
};
const OUTCOME: Record<string, string> = { no_answer: "No answer", busy: "Busy", machine: "Answering machine", abandoned: "Abandoned", failed: "Failed", skipped: "Skipped" };

export function PreviewDialer({ tid, ext }: { tid: string; ext: string }) {
  const campaigns = useQuery({
    queryKey: ["agent-preview", tid],
    queryFn: () => api<{ items: PreviewCampaign[] }>(`/tenants/${tid}/agent/preview_campaigns`),
    refetchInterval: 10_000,
    retry: false,
  });
  const items = campaigns.data?.items ?? [];
  const [chosen, setChosen] = useState<string>("");
  const [card, setCard] = useState<Preview | null>(null);
  const [dialled, setDialled] = useState<Preview | null>(null);
  const [now, setNow] = useState(Date.now());
  const [reserved,setReserved]=useState<PreviewCampaign>();
  const activeId=card?.attempt.campaign_id??dialled?.attempt.campaign_id;
  const campaign = activeId ? items.find(c=>c.id===activeId)??(reserved?.id===activeId?reserved:undefined) : items.find(c=>c.id===chosen)??items[0];
  // The dialer checks this against the token's ext claim (absent when an admin practises as an agent).
  const body = { extension: ext };

  useEffect(() => {
    if (!card?.attempt.preview_until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [card]);
  useEffect(() => {
    if (!items.some(c=>c.id===chosen) && items[0]) setChosen(items[0].id);
  }, [items, chosen]);

  const next = useMutation({
    mutationFn: (id: string) => svc<Preview>("dialer", `tenants/${tid}/campaigns/${id}/preview/next`, { method: "POST", body }),
    onSuccess: (r) => { setReserved(items.find(c=>c.id===r.attempt.campaign_id)); setCard(r); setNow(Date.now()); },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "no_records") toast.info("No contacts are due in this campaign right now.");
      else toast.error(errorText(e));
    },
  });
  const act = useMutation({
    mutationFn: ({ what, c }: { what: "dial" | "skip"; c: Preview }) =>
      svc<Attempt>("dialer", `tenants/${tid}/campaigns/${c.attempt.campaign_id}/preview/${c.attempt.id}/${what}`, { method: "POST", body }),
    onSuccess: (_r, { what, c }) => {
      setCard(null);
      if (what === "dial") {
        setDialled(c);
        toast.success("Calling. Your phone rings first, then the customer.");
      } else toast.message("Skipped. The contact goes back to the list.");
    },
    onError: (e) => {
      const side = e instanceof ApiError ? /^bad request: (\w+)$/.exec(e.detail ?? "")?.[1] : undefined;
      if (e instanceof ApiError && e.code === "compliance") toast.error(`This number can't be called now: ${REFUSED[e.detail ?? ""] ?? e.detail ?? "compliance rules"}.`);
      else if (side && AGENT_SIDE[side]) toast.error(`${AGENT_SIDE[side]}. The contact went back to the list.`);
      else toast.error(errorText(e));
      if (e instanceof ApiError && (e.status === 409 || e.status === 422)) setCard(null);
    },
  });

  const auto=useQuery({
    queryKey:["preview-result",tid,ext,card?.attempt.id],
    enabled: !!card && !!campaign?.preview_auto_dial && !!card.attempt.preview_until && now>=Date.parse(card.attempt.preview_until),
    queryFn:()=>svc<{dialed_at?:string;outcome?:string;ended_at?:string}>("dialer",`tenants/${tid}/campaigns/${card!.attempt.campaign_id}/preview/${card!.attempt.id}?extension=${encodeURIComponent(ext)}`),
    refetchInterval:2500,retry:1,
  });
  useEffect(()=>{
    if(!card||!auto.data||act.isPending)return;
    if(auto.data.outcome==="blocked"||auto.data.outcome==="skipped"){setCard(null);toast.info("The automatic call was skipped.");}
    else if (auto.data.outcome === "no_route" || auto.data.outcome === "failed" || auto.data.outcome === "lost") {
      setCard(null);
      toast.error(auto.data.outcome === "no_route" ? "No outbound route for this number." : "The automatic call failed.");
    }
    else if(auto.data.dialed_at){setDialled(card);setCard(null);}
  },[card,auto.data,act.isPending]);
  if(!items.length && !card && !dialled)return null;

  const left = card?.attempt.preview_until ? Math.max(0, Math.round((Date.parse(card.attempt.preview_until) - now) / 1000)) : null;
  const fields = card ? Object.entries(card.record.fields ?? {}).filter(([, v]) => v !== null && v !== "" && typeof v !== "object")
    .sort(([a], [b]) => (FIELD_ORDER.indexOf(a) + 1 || 99) - (FIELD_ORDER.indexOf(b) + 1 || 99)) : [];
  const name = card ? String(card.record.fields?.name ?? card.record.fields?.Name ?? [card.record.fields?.first_name, card.record.fields?.last_name].filter(Boolean).join(" ") ?? "") : "";

  return (
    <Card data-testid="preview-dialer">
      <CardHeader title="Campaign calls" description={card && campaign ? title(campaign) : "Preview a contact, then call when you're ready."} action={<Megaphone className="h-4 w-4 text-muted-fg" />} />
      <div className="space-y-3 px-4 pb-4 pt-3">
        {dialled && <DispositionForm tid={tid} c={dialled} campaign={campaign} body={body} onDone={() => setDialled(null)} />}

        {!card && !dialled && (
          <>
            {items.length > 1 && <Select value={chosen} onValueChange={setChosen} options={items.map((c) => ({ value: c.id, label: title(c) }))} />}
            {items.length === 1 && (
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium">{title(items[0]!)}</div>
                {items[0]!.description && <div className="truncate text-[12px] text-muted-fg">{items[0]!.description}</div>}
              </div>
            )}
            <Button className="w-full" loading={next.isPending} onClick={() => campaign && next.mutate(campaign.id)} data-testid="preview-next">
              <UserRound className="h-4 w-4" />Get next contact
            </Button>
          </>
        )}

        {card && (
          <div className="space-y-3">
            <div className="rounded-lg border border-border bg-subtle p-3">
              {name.trim() && <div className="truncate text-[14px] font-semibold">{name}</div>}
              <div className="font-mono text-[15px] font-semibold tabular">{phone(card.record.phone)}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                <Badge>Attempt {card.attempt.attempt_no}</Badge>
                {card.record.last_outcome && <Badge tone="warning">Last: {OUTCOME[card.record.last_outcome] ?? label(card.record.last_outcome)}</Badge>}
                {card.record.timezone && <Badge>{card.record.timezone}</Badge>}
              </div>
            </div>
            {fields.length > 0 && (
              <dl className="max-h-40 space-y-1.5 overflow-y-auto text-[12.5px]">
                {fields.filter(([k]) => !["name", "first_name", "last_name"].includes(k)).map(([k, v]) => (
                  <div key={k} className="flex gap-2"><dt className="w-24 shrink-0 text-muted-fg">{label(k)}</dt><dd className="min-w-0 break-words">{String(v)}</dd></div>
                ))}
              </dl>
            )}
            {left !== null && (
              <div className={cn("flex items-center gap-1.5 text-[12px]", left <= 10 ? "text-warning" : "text-muted-fg")}>
                <Timer className="h-3.5 w-3.5" />
                {left > 0 ? (campaign?.preview_auto_dial ? `Dials automatically in ${left}s` : `Held for you for ${left}s`) : campaign?.preview_auto_dial ? "Dialling…" : "Time's up; the contact was released"}
              </div>
            )}
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <Button loading={act.isPending && act.variables?.what === "dial"} disabled={act.isPending || left === 0} onClick={() => act.mutate({ what: "dial", c: card })} data-testid="preview-dial">
                <Phone className="h-4 w-4" />Call now
              </Button>
              <Button variant="secondary" disabled={act.isPending||left===0} loading={act.isPending && act.variables?.what === "skip"} onClick={() => act.mutate({ what: "skip", c: card })} aria-label="Skip this contact">
                <SkipForward className="h-4 w-4" />Skip
              </Button>
            </div>
            {left === 0 && (!campaign?.preview_auto_dial||auto.isError) && <Button variant="ghost" size="sm" className="w-full" onClick={() => setCard(null)}>Back</Button>}
          </div>
        )}
      </div>
    </Card>
  );
}

function DispositionForm({ tid, c, campaign, body, onDone }: { tid: string; c: Preview; campaign?: PreviewCampaign; body: Record<string, unknown>; onDone: () => void }) {
  const list = campaign?.dispositions ?? [];
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [when, setWhen] = useState("");
  const d = list.find((x) => x.code === code);
  const save = useMutation({
    mutationFn: () => svc("dialer", `tenants/${tid}/campaigns/${c.attempt.campaign_id}/attempts/${c.attempt.id}/disposition`, {
      method: "POST",
      body: { ...body, code, ...(note.trim() ? { note: note.trim() } : {}), ...(d?.callback && when ? { callback_at: new Date(when).toISOString() } : {}) },
    }),
    onSuccess: () => { toast.success(d?.callback ? "Callback scheduled" : "Outcome saved"); onDone(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <div className="space-y-2.5" data-testid="preview-disposition">
      <div className="text-[12.5px] text-muted-fg">How did the call to <span className="font-mono text-fg">{phone(c.record.phone)}</span> go?</div>
      <div className="flex flex-wrap gap-1.5">
        {list.map((x) => (
          <button key={x.code} type="button" onClick={() => setCode(x.code)} aria-pressed={code === x.code}
            className={cn("rounded-full border px-2.5 py-1 text-[12px] font-medium", code === x.code ? "border-primary bg-primary text-primary-fg" : "border-border hover:bg-muted")}>
            {x.label}
          </button>
        ))}
      </div>
      {d?.callback && <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="Call back at" />}
      {d?.dnc && <p className="text-[12px] text-warning">The number is added to your do-not-call list.</p>}
      <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="min-h-[56px]" />
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Button disabled={!code || (d?.callback && !(Date.parse(when)>Date.now()))} loading={save.isPending} onClick={() => save.mutate()}>Save outcome</Button>
        <Button variant="ghost" disabled={save.isPending} onClick={onDone}>Close without saving</Button>
      </div>
    </div>
  );
}
