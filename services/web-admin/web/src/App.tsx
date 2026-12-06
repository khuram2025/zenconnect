import { lazy, type ComponentType } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useMe, homePath, tenantHome, useTenantId } from "@/lib/session";
import { AppShell } from "@/layout/AppShell";
import { LoginPage } from "@/pages/LoginPage";
import { AccountPage } from "@/pages/AccountPage";
import { OverviewPage } from "@/pages/admin/OverviewPage";
import { ExtensionsPage } from "@/pages/admin/ExtensionsPage";
import { UsersPage } from "@/pages/admin/UsersPage";
import { NotFoundPage } from "@/pages/NotFoundPage";

// Pages load on first visit, so the sign-in and first screen stay small.
const named = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const QueuesPage = named(() => import("@/pages/admin/QueuesPage"), "QueuesPage");
const IvrPage = named(() => import("@/pages/admin/IvrPage"), "IvrPage");
const IvrEditorPage = named(() => import("@/pages/admin/IvrEditorPage"), "IvrEditorPage");
const ReceptionistPage = named(() => import("@/pages/admin/ReceptionistPage"), "ReceptionistPage");
const BusinessHoursPage = named(() => import("@/pages/admin/BusinessHoursPage"), "BusinessHoursPage");
const IntegrationsPage = named(() => import("@/pages/admin/IntegrationsPage"), "IntegrationsPage");
const ReportsPage = named(() => import("@/pages/live/ReportsPage"), "ReportsPage");
const InboxPage = named(() => import("@/pages/live/InboxPage"), "InboxPage");
const CampaignsPage = named(() => import("@/pages/live/CampaignsPage"), "CampaignsPage");
const TrunksPage = named(() => import("@/pages/admin/TrunksPage"), "TrunksPage");
const ChannelsPage = named(() => import("@/pages/admin/ChannelsPage"), "ChannelsPage");
const DevicesPage = named(() => import("@/pages/admin/DevicesPage"), "DevicesPage");
const CallsPage = named(() => import("@/pages/admin/CallsPage"), "CallsPage");
const AuditPage = named(() => import("@/pages/admin/AuditPage"), "AuditPage");
const TenantsPage = named(() => import("@/pages/platform/TenantsPage"), "TenantsPage");
const AdminsPage = named(() => import("@/pages/platform/AdminsPage"), "AdminsPage");
const AiPage = named(() => import("@/pages/admin/AiPage"), "AiPage");
const PlatformAiPage = named(() => import("@/pages/admin/AiPage"), "PlatformAiPage");
const WallboardPage = named(() => import("@/pages/live/WallboardPage"), "WallboardPage");
const AgentDesktopPage = named(() => import("@/pages/live/AgentDesktopPage"), "AgentDesktopPage");
const TeamPage = named(() => import("@/pages/live/TeamPage"), "TeamPage");
const PhonePage = named(() => import("@/pages/PhonePage"), "PhonePage");

/** /t/<tid> opens the first page of the view the user is in (phone in the user view). */
function TenantHome() {
  const { data: me } = useMe();
  const tid = useTenantId();
  return <Navigate to={me ? tenantHome(me, tid) : `/t/${tid}/overview`} replace />;
}

export function App() {
  const { data: me, isLoading } = useMe();
  const loc = useLocation();

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center text-muted-fg">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (!me) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to={`/login${loc.pathname !== "/" ? `?next=${encodeURIComponent(loc.pathname)}` : ""}`} replace />} />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route path="/login" element={<Navigate to={homePath(me)} replace />} />
      <Route element={<AppShell me={me} />}>
        <Route index element={<Navigate to={homePath(me)} replace />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/platform/tenants" element={<TenantsPage />} />
        <Route path="/platform/admins" element={<AdminsPage />} />
        <Route path="/platform/ai" element={<PlatformAiPage />} />
        <Route path="/t/:tid">
          <Route index element={<TenantHome />} />
          <Route path="overview" element={<OverviewPage />} />
          <Route path="extensions" element={<ExtensionsPage />} />
          <Route path="lines" element={<TrunksPage />} />
          <Route path="users" element={<UsersPage />} />
          <Route path="queues" element={<QueuesPage />} />
          <Route path="ivr" element={<IvrPage />} />
          <Route path="ivr/:flowId" element={<IvrEditorPage />} />
          <Route path="receptionist" element={<ReceptionistPage />} />
          <Route path="hours" element={<BusinessHoursPage />} />
          <Route path="integrations" element={<IntegrationsPage />} />
          <Route path="ai" element={<AiPage />} />
          <Route path="phones" element={<DevicesPage />} />
          <Route path="calls" element={<CallsPage />} />
          <Route path="audit" element={<AuditPage />} />
          <Route path="wallboard" element={<WallboardPage />} />
          <Route path="reports" element={<ReportsPage />} />
          <Route path="inbox" element={<InboxPage />} />
          <Route path="campaigns" element={<CampaignsPage />} />
          <Route path="channels" element={<ChannelsPage />} />
          <Route path="agent" element={<AgentDesktopPage />} />
          <Route path="team" element={<TeamPage />} />
          <Route path="team/:cid" element={<TeamPage />} />
          <Route path="phone" element={<PhonePage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
