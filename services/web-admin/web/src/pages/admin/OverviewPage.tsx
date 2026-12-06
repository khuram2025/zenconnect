import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Activity, ArrowRight, Clock, Phone, PhoneCall, PhoneIncoming, PhoneMissed, Plus, Users } from "lucide-react";
import { api } from "@/lib/api";
import { useTenantId, useMe, rolesIn, tenantPath } from "@/lib/session";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { EmptyState, PageHeader, Skeleton, Stat } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { BarChart } from "@/components/charts/BarChart";
import { relative, shortDuration } from "@/lib/format";

interface Overview {
  tenant: { id: string; name: string; slug: string; sip_domain: string | null; created_at: string };
  counts: { extensions: number; users: number; agents: number };
  today: { calls: number; answered: number; avg_talk_seconds: number; talk_seconds: number };
  hourly: Array<{ hour: number; calls: number }>;
  recent_calls: Array<{ id: string; caller_id_number: string | null; destination_number: string | null; start_stamp: string; billsec: number; hangup_cause: string | null; answered: boolean }>;
}

export function OverviewPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const { data, isLoading } = useQuery({ queryKey: ["overview", tid], queryFn: () => api<Overview>(`/tenants/${tid}/overview`), refetchInterval: 30_000 });
  const greeting = new Date().getHours() < 12 ? "Good morning" : new Date().getHours() < 18 ? "Good afternoon" : "Good evening";
  const answerRate = data && data.today.calls ? Math.round((data.today.answered / data.today.calls) * 100) : null;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        eyebrow={data?.tenant.name}
        title={`${greeting}, ${me?.user.display_name.split(" ")[0] ?? ""}`}
        description="Here is how your phone system is doing today."
        actions={
          roles.has("tenant_admin") && (
            <>
              <Link to={tenantPath(tid, `extensions?new=1`)}><Button variant="secondary"><Plus className="h-4 w-4" />Extension</Button></Link>
              <Link to={tenantPath(tid, `users?new=1`)}><Button variant="secondary"><Plus className="h-4 w-4" />User</Button></Link>
              <Link to={tenantPath(tid, `wallboard`)}><Button><Activity className="h-4 w-4" />Live wallboard</Button></Link>
            </>
          )
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {isLoading || !data ? (
          Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-[106px] rounded-xl" />)
        ) : (
          <>
            <Stat label="Calls today" value={data.today.calls} icon={<PhoneIncoming />} sub={`${data.today.answered} answered`} />
            <Stat label="Answer rate" value={answerRate === null ? "–" : `${answerRate}%`} icon={<PhoneCall />} tone="success" sub={answerRate === null ? "No calls yet today" : `${data.today.calls - data.today.answered} not answered`} />
            <Stat label="Average talk time" value={shortDuration(data.today.avg_talk_seconds)} icon={<Clock />} tone="info" sub={`${shortDuration(data.today.talk_seconds)} in total`} />
            <Stat label="Extensions" value={data.counts.extensions} icon={<Phone />} tone="warning" sub={`${data.counts.users} users, ${data.counts.agents} agents`} />
          </>
        )}
      </div>

      <div className="mt-5 grid gap-5 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title="Calls per hour" description="Last 24 hours, from call detail records" />
          <CardBody>
            {data ? (
              <BarChart height={250} label="Calls per hour, last 24 hours" data={data.hourly.map((h) => ({ x: h.hour, y: h.calls }))} formatX={(x) => `${String(x).padStart(2, "0")}:00`} />
            ) : (
              <Skeleton className="h-[272px]" />
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader
            title="Recent calls"
            action={<Link to={tenantPath(tid, `calls`)} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">All calls <ArrowRight className="h-3.5 w-3.5" /></Link>}
          />
          <CardBody className="pt-2">
            {data && data.recent_calls.length === 0 && (
              <EmptyState icon={<PhoneCall />} title="No calls yet" description="Calls appear here as soon as the PBX records them." className="py-8" />
            )}
            <ul className="divide-y divide-border">
              {data?.recent_calls.map((c) => (
                <li key={c.id} className="flex items-center gap-3 py-2.5">
                  <span className={`flex h-8 w-8 items-center justify-center rounded-full ${c.answered ? "bg-success/10 text-success" : "bg-danger/10 text-danger"}`}>
                    {c.answered ? <PhoneIncoming className="h-4 w-4" /> : <PhoneMissed className="h-4 w-4" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium">
                      {c.caller_id_number ?? "Unknown"} <span className="text-muted-fg">→</span> {c.destination_number}
                    </div>
                    <div className="text-[12px] text-muted-fg">{relative(c.start_stamp)}</div>
                  </div>
                  <Badge tone={c.answered ? "neutral" : "danger"}>{c.answered ? shortDuration(c.billsec) : "Missed"}</Badge>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      </div>

      {data && (
        <Card className="mt-5">
          <CardBody className="flex flex-wrap items-center gap-x-10 gap-y-3 text-[13px]">
            <div><span className="text-muted-fg">SIP domain</span><div className="font-mono font-medium">{data.tenant.sip_domain ?? "Not set"}</div></div>
            <div><span className="text-muted-fg">Tenant ID</span><div className="font-mono text-[12.5px]">{data.tenant.id}</div></div>
            <div><span className="text-muted-fg">Created</span><div className="font-medium">{new Date(data.tenant.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}</div></div>
            <div className="ml-auto flex items-center gap-2 text-muted-fg"><Users className="h-4 w-4" />{data.counts.users} people can sign in</div>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
