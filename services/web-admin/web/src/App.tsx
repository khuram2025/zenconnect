import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useMe, homePath } from "@/lib/session";
import { AppShell } from "@/layout/AppShell";
import { LoginPage } from "@/pages/LoginPage";
import { AccountPage } from "@/pages/AccountPage";
import { OverviewPage } from "@/pages/admin/OverviewPage";
import { ExtensionsPage } from "@/pages/admin/ExtensionsPage";
import { UsersPage } from "@/pages/admin/UsersPage";
import { QueuesPage } from "@/pages/admin/QueuesPage";
import { IvrPage } from "@/pages/admin/IvrPage";
import { IntegrationsPage } from "@/pages/admin/IntegrationsPage";
import { ReportsPage } from "@/pages/live/ReportsPage";
import { InboxPage } from "@/pages/live/InboxPage";
import { CampaignsPage } from "@/pages/live/CampaignsPage";
import { ChannelsPage } from "@/pages/admin/ChannelsPage";
import { DevicesPage } from "@/pages/admin/DevicesPage";
import { CallsPage } from "@/pages/admin/CallsPage";
import { AuditPage } from "@/pages/admin/AuditPage";
import { TenantsPage } from "@/pages/platform/TenantsPage";
import { AdminsPage } from "@/pages/platform/AdminsPage";
import { WallboardPage } from "@/pages/live/WallboardPage";
import { AgentDesktopPage } from "@/pages/live/AgentDesktopPage";
import { NotFoundPage } from "@/pages/NotFoundPage";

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
        <Route path="/t/:tid">
          <Route index element={<Navigate to="overview" replace />} />
          <Route path="overview" element={<OverviewPage />} />
          <Route path="extensions" element={<ExtensionsPage />} />
          <Route path="users" element={<UsersPage />} />
          <Route path="queues" element={<QueuesPage />} />
          <Route path="ivr" element={<IvrPage />} />
          <Route path="integrations" element={<IntegrationsPage />} />
          <Route path="phones" element={<DevicesPage />} />
          <Route path="calls" element={<CallsPage />} />
          <Route path="audit" element={<AuditPage />} />
          <Route path="wallboard" element={<WallboardPage />} />
          <Route path="reports" element={<ReportsPage />} />
          <Route path="inbox" element={<InboxPage />} />
          <Route path="campaigns" element={<CampaignsPage />} />
          <Route path="channels" element={<ChannelsPage />} />
          <Route path="agent" element={<AgentDesktopPage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
