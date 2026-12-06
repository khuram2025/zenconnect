import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useMe, homePath, tenantHome, useTenantId, findTenant, rememberTenants, tenantPath } from "@/lib/session";
import type { Me } from "@/lib/types";
import { AppShell } from "@/layout/AppShell";
import { LoginPage } from "@/pages/LoginPage";
import { AccountPage } from "@/pages/AccountPage";
import { OverviewPage } from "@/pages/admin/OverviewPage";
import { ExtensionsPage } from "@/pages/admin/ExtensionsPage";
import { UsersPage } from "@/pages/admin/UsersPage";
import { UserEditorPage } from "@/pages/admin/UserEditorPage";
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
const CallRulesPage = named(() => import("@/pages/admin/CallRulesPage"), "CallRulesPage");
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
const MeetPage = named(() => import("@/pages/MeetPage"), "MeetPage");
const MeetingPage = named(() => import("@/pages/MeetingPage"), "MeetingPage");

/** The meeting screen (/m/<code>) is full-screen and also opens for guests who are not signed in. */
function MeetingRoute() {
  return (
    <Suspense fallback={<div className="flex h-screen items-center justify-center bg-slate-950 text-white/60"><Loader2 className="h-5 w-5 animate-spin" /></div>}>
      <MeetingPage />
    </Suspense>
  );
}

/** /<company> opens the first page of the view the user is in (phone in the user view). */
function TenantHome() {
  const { data: me } = useMe();
  const tid = useTenantId();
  return <Navigate to={me ? tenantHome(me, tid) : tenantPath(tid, "overview")} replace />;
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
        <Route path="/m/:code" element={<MeetingRoute />} />
        <Route path="*" element={<Navigate to={`/login${loc.pathname !== "/" ? `?next=${encodeURIComponent(loc.pathname)}` : ""}`} replace />} />
      </Routes>
    );
  }
  rememberTenants(me);
  return (
    <Routes>
      <Route path="/login" element={<Navigate to={homePath(me)} replace />} />
      <Route path="/m/:code" element={<MeetingRoute />} />
      <Route element={<AppShell me={me} />}>
        <Route index element={<Navigate to={homePath(me)} replace />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/platform/tenants" element={<TenantsPage />} />
        <Route path="/platform/admins" element={<AdminsPage />} />
        <Route path="/platform/ai" element={<PlatformAiPage />} />
        <Route path="/:company" element={<CompanyGate me={me} />}>
          <Route index element={<TenantHome />} />
          <Route path="overview" element={<OverviewPage />} />
          <Route path="extensions" element={<ExtensionsPage />} />
          <Route path="lines" element={<TrunksPage />} />
          <Route path="call-rules" element={<CallRulesPage />} />
          <Route path="users" element={<UsersPage />} />
          <Route path="users/:userId" element={<UserEditorPage />} />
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
          <Route path="meet" element={<MeetPage />} />
        </Route>
        <Route path="/t/:tid/*" element={<OldCompanyLink me={me} />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

/** Shows the company's pages only for a company the user belongs to; the URL uses its short name. */
function CompanyGate({ me }: { me: Me }) {
  const { company } = useParams();
  const loc = useLocation();
  const t = findTenant(me, company);
  if (!t) return <NotFoundPage />;
  // Typed with capitals, or an id pasted in place of the short name: show the canonical URL.
  if (company !== t.slug) {
    const rest = loc.pathname.split("/").slice(2).join("/");
    return <Navigate to={`${tenantPath(t, rest)}${loc.search}${loc.hash}`} replace />;
  }
  return <Outlet />;
}

/** Old links (/t/<company id>/...) still work: they move to /<short name>/... */
function OldCompanyLink({ me }: { me: Me }) {
  const { tid, "*": rest } = useParams();
  const loc = useLocation();
  const t = findTenant(me, tid);
  if (!t) return <NotFoundPage />;
  return <Navigate to={`${tenantPath(t, rest ?? "")}${loc.search}${loc.hash}`} replace />;
}
