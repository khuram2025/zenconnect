import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useMe, homePath, tenantHome, useTenantId, findTenant, rememberTenants, tenantPath, isAppliance, isPlatform } from "@/lib/session";
import type { Me } from "@/lib/types";
import { AppShell } from "@/layout/AppShell";
import { LoginPage } from "@/pages/LoginPage";
import { AccountPage } from "@/pages/AccountPage";
import { OverviewPage } from "@/pages/admin/OverviewPage";
import { ExtensionsPage } from "@/pages/admin/ExtensionsPage";
import { UsersPage } from "@/pages/admin/UsersPage";
import { UserEditorPage } from "@/pages/admin/UserEditorPage";
import { NotFoundPage } from "@/pages/NotFoundPage";
import { SetupPage } from "@/pages/SetupPage";

// Pages load on first visit, so the sign-in and first screen stay small.
const named = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const DepartmentsPage = named(() => import("@/pages/admin/DepartmentsPage"), "DepartmentsPage");
const DepartmentPage = named(() => import("@/pages/admin/DepartmentsPage"), "DepartmentPage");
const QueuesPage = named(() => import("@/pages/admin/QueuesPage"), "QueuesPage");
const IvrPage = named(() => import("@/pages/admin/IvrPage"), "IvrPage");
const IvrEditorPage = named(() => import("@/pages/admin/IvrEditorPage"), "IvrEditorPage");
const ReceptionistPage = named(() => import("@/pages/admin/ReceptionistPage"), "ReceptionistPage");
const BusinessHoursPage = named(() => import("@/pages/admin/BusinessHoursPage"), "BusinessHoursPage");
const IntegrationsPage = named(() => import("@/pages/admin/IntegrationsPage"), "IntegrationsPage");
const ReportsPage = named(() => import("@/pages/live/ReportsPage"), "ReportsPage");
const AnalyticsPage = named(() => import("@/pages/live/AnalyticsPage"), "AnalyticsPage");
const InboxPage = named(() => import("@/pages/live/InboxPage"), "InboxPage");
const CampaignsPage = named(() => import("@/pages/live/CampaignsPage"), "CampaignsPage");
const TrunksPage = named(() => import("@/pages/admin/TrunksPage"), "TrunksPage");
const CallRulesPage = named(() => import("@/pages/admin/CallRulesPage"), "CallRulesPage");
const ChannelsPage = named(() => import("@/pages/admin/ChannelsPage"), "ChannelsPage");
const DevicesPage = named(() => import("@/pages/admin/DevicesPage"), "DevicesPage");
const QualityPage = named(() => import("@/pages/live/QualityPage"), "QualityPage");
const RecordingSettingsPage = named(() => import("@/pages/admin/RecordingSettingsPage"), "RecordingSettingsPage");
const CallsPage = named(() => import("@/pages/admin/CallsPage"), "CallsPage");
const AuditPage = named(() => import("@/pages/admin/AuditPage"), "AuditPage");
const TenantsPage = named(() => import("@/pages/platform/TenantsPage"), "TenantsPage");
const AdminsPage = named(() => import("@/pages/platform/AdminsPage"), "AdminsPage");
const AiPage = named(() => import("@/pages/admin/AiPage"), "AiPage");
const PlatformAiPage = named(() => import("@/pages/admin/AiPage"), "PlatformAiPage");
const WallboardPage = named(() => import("@/pages/live/WallboardPage"), "WallboardPage");
const SupervisorPage = named(() => import("@/pages/live/SupervisorPage"), "SupervisorPage");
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

/** A company's pages; under /<company> on a multi-company install, at the top level on an appliance. */
function companyPages() {
  return [
    <Route key="index" index element={<TenantHome />} />,
    <Route key="overview" path="overview" element={<OverviewPage />} />,
    <Route key="extensions" path="extensions" element={<ExtensionsPage />} />,
    <Route key="lines" path="lines" element={<TrunksPage />} />,
    <Route key="call-rules" path="call-rules" element={<CallRulesPage />} />,
    <Route key="users" path="users" element={<UsersPage />} />,
    <Route key="users/:userId" path="users/:userId" element={<UserEditorPage />} />,
    <Route key="departments" path="departments" element={<DepartmentsPage />} />,
    <Route key="departments/:deptId" path="departments/:deptId" element={<DepartmentPage />} />,
    <Route key="queues" path="queues" element={<QueuesPage />} />,
    <Route key="ivr" path="ivr" element={<IvrPage />} />,
    <Route key="ivr/:flowId" path="ivr/:flowId" element={<IvrEditorPage />} />,
    <Route key="receptionist" path="receptionist" element={<ReceptionistPage />} />,
    <Route key="hours" path="hours" element={<BusinessHoursPage />} />,
    <Route key="integrations" path="integrations" element={<IntegrationsPage />} />,
    <Route key="ai" path="ai" element={<AiPage />} />,
    <Route key="phones" path="phones" element={<DevicesPage />} />,
    <Route key="calls" path="calls" element={<CallsPage />} />,
    <Route key="quality" path="quality" element={<QualityPage />} />,
    <Route key="recording" path="recording" element={<RecordingSettingsPage />} />,
    <Route key="audit" path="audit" element={<AuditPage />} />,
    <Route key="wallboard" path="wallboard" element={<WallboardPage />} />,
    <Route key="supervisor" path="supervisor" element={<SupervisorPage />} />,
    <Route key="reports" path="reports" element={<ReportsPage />} />,
    <Route key="analytics" path="analytics" element={<AnalyticsPage />} />,
    <Route key="inbox" path="inbox" element={<InboxPage />} />,
    <Route key="campaigns" path="campaigns" element={<CampaignsPage />} />,
    <Route key="channels" path="channels" element={<ChannelsPage />} />,
    <Route key="agent" path="agent" element={<AgentDesktopPage />} />,
    <Route key="team" path="team" element={<TeamPage />} />,
    <Route key="team/:cid" path="team/:cid" element={<TeamPage />} />,
    <Route key="phone" path="phone" element={<PhonePage />} />,
    <Route key="meet" path="meet" element={<MeetPage />} />,
  ];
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
  const appliance = isAppliance(me);
  // First start of an appliance: the system admin names the company and creates its admin.
  if (me.site?.setup_needed && isPlatform(me)) {
    return (
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route path="/setup" element={<Navigate to={homePath(me)} replace />} />
      <Route path="/login" element={<Navigate to={homePath(me)} replace />} />
      <Route path="/m/:code" element={<MeetingRoute />} />
      <Route element={<AppShell me={me} />}>
        {!appliance && <Route index element={<Navigate to={homePath(me)} replace />} />}
        <Route path="/account" element={<AccountPage />} />
        {!appliance && <Route path="/platform/tenants" element={<TenantsPage />} />}
        {!appliance && <Route path="/platform/ai" element={<PlatformAiPage />} />}
        <Route path="/platform/admins" element={<AdminsPage />} />
        {appliance ? (
          <>
            <Route element={<SiteGate me={me} />}>{companyPages()}</Route>
            {/* Links from before appliance mode, or from a multi-company install, drop the company. */}
            <Route path="/:company/*" element={<OldCompanyLink me={me} />} />
          </>
        ) : (
          <Route path="/:company" element={<CompanyGate me={me} />}>{companyPages()}</Route>
        )}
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

/**
 * Appliance: the company's pages at the top level. "/" opens the first page of the user's view.
 * Without a company (a system admin before setup) there is nothing to show but the account page.
 */
function SiteGate({ me }: { me: Me }) {
  const loc = useLocation();
  if (!me.site?.company_id) return loc.pathname === "/" ? <Navigate to="/account" replace /> : <NotFoundPage />;
  return <Outlet />;
}

/**
 * Old links still work: /t/<company id>/... moves to /<short name>/... (multi-company) or to the
 * page itself (appliance), and so does /<short name>/... on an appliance.
 */
function OldCompanyLink({ me }: { me: Me }) {
  const { tid, company, "*": rest } = useParams();
  const loc = useLocation();
  const t = findTenant(me, tid ?? company);
  if (!t) return <NotFoundPage />;
  return <Navigate to={`${tenantPath(t, rest ?? "")}${loc.search}${loc.hash}`} replace />;
}
