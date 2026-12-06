import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { BarChart3, Gauge, PhoneIncoming, PhoneOutgoing, ReceiptText, ShieldCheck } from "lucide-react";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { Tabs } from "@/components/admin";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/misc";
import { TestPanel, useOptions } from "@/components/callrules/shared";
import { OutboundTab } from "@/components/callrules/Outbound";
import { InboundTab } from "@/components/callrules/Inbound";
import { PermissionsTab } from "@/components/callrules/Permissions";
import { RatesTab } from "@/components/callrules/Rates";
import { QuotasTab } from "@/components/callrules/Quotas";
import { useAlerts, UsageTab } from "@/components/callrules/Usage";

type Tab = "outbound" | "inbound" | "permissions" | "rates" | "quotas" | "usage";
const TABS: Tab[] = ["outbound", "inbound", "permissions", "rates", "quotas", "usage"];

/** Call rules, permissions, prices, quotas and usage (migrations 030-032, server/src/routes/call-rules.ts). */
export function CallRulesPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const [params, setParams] = useSearchParams();
  const initial = params.get("tab") as Tab | null;
  const [tab, setTabState] = useState<Tab>(initial && TABS.includes(initial) ? initial : "outbound");
  const setTab = (t: Tab) => {
    setTabState(t);
    setParams((p) => { p.set("tab", t); return p; }, { replace: true });
  };
  const opts = useOptions(tid);
  const alerts = useAlerts(tid);

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Call rules and costs"
        description="Where outside calls go and who may make them, where incoming calls go by caller and time, what calls cost, and the limits that keep the bill and fraud in check." />
      <TestPanel tid={tid} opts={opts.data} />
      <Tabs value={tab} onChange={setTab} tabs={[
        { id: "outbound", label: <><PhoneOutgoing className="h-3.5 w-3.5" />Outbound</> },
        { id: "inbound", label: <><PhoneIncoming className="h-3.5 w-3.5" />Inbound</> },
        { id: "permissions", label: <><ShieldCheck className="h-3.5 w-3.5" />Permissions</> },
        { id: "rates", label: <><ReceiptText className="h-3.5 w-3.5" />Rates</> },
        { id: "quotas", label: <><Gauge className="h-3.5 w-3.5" />Quotas and fraud</> },
        { id: "usage", label: <><BarChart3 className="h-3.5 w-3.5" />Usage{alerts.data?.unacknowledged ? <Badge tone="danger">{alerts.data.unacknowledged}</Badge> : null}</> },
      ]} />
      {tab === "outbound" && <OutboundTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
      {tab === "inbound" && <InboundTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
      {tab === "permissions" && <PermissionsTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
      {tab === "rates" && <RatesTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
      {tab === "quotas" && <QuotasTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
      {tab === "usage" && <UsageTab tid={tid} opts={opts.data} isAdmin={isAdmin} />}
    </div>
  );
}
