import {EmailPage,Recovery} from "@/pages/admin/EmailPage";
import { lazy, Suspense, type ComponentType } from "react";
import { PageHelp } from "@/components/help/PageHelp";
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useMe, homePath, tenantHome, useTenantId, findTenant, rememberTenants, tenantPath, isAppliance, isPlatform } from "@/lib/session";
import type { Me } from "@/lib/types";
import { setCompanyZone } from "@/lib/zone";
import { LoginPage } from "@/pages/LoginPage";
import { NotFoundPage } from "@/pages/NotFoundPage";
import { SetupPage } from "@/pages/SetupPage";
import { AppSetupPage } from "@/pages/AppSetupPage";
import { StatusPage } from "@/pages/StatusPage";
import { CONNECT_AI_TOOL, keepAiToolRequest } from "@/lib/ai-tool-request";

const AppShell = lazy(() => import("@/layout/AppShell").then(m=>({default:m.AppShell})));
const AccountPage = lazy(() => import("@/pages/AccountPage").then(m=>({default:m.AccountPage})));
const HelpPage = lazy(() => import("@/pages/HelpPage").then(m=>({default:m.HelpPage})));
const OverviewPage = lazy(() => import("@/pages/admin/OverviewPage").then(m=>({default:m.OverviewPage})));
const ExtensionsPage = lazy(() => import("@/pages/admin/ExtensionsPage").then(m=>({default:m.ExtensionsPage})));
const RolesPage = lazy(() => import("@/pages/admin/RolesPage").then(m => ({default:m.RolesPage})));
const UsersPage = lazy(() => import("@/pages/admin/UsersPage").then(m=>({default:m.UsersPage})));
const UserEditorPage = lazy(() => import("@/pages/admin/UserEditorPage").then(m=>({default:m.UserEditorPage})));

// Pages load on first visit, so the sign-in and first screen stay small.
const named = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const DesignSystemPage = named(() => import("@/pages/DesignSystemPage"), "DesignSystemPage");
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
const IntelligencePage = named(() => import("@/pages/live/IntelligencePage"), "IntelligencePage");
const CallRecordPage = named(() => import("@/pages/live/CallRecordPage"), "CallRecordPage");
const InboxPage = named(() => import("@/pages/live/InboxPage"), "InboxPage");
const CampaignsPage = named(() => import("@/pages/live/CampaignsPage"), "CampaignsPage");
const AdminAssistantPage = named(() => import("@/pages/admin/AdminAssistantPage"), "AdminAssistantPage");
const TrunksPage = named(() => import("@/pages/admin/TrunksPage"), "TrunksPage");
const CallRulesPage = named(() => import("@/pages/admin/CallRulesPage"), "CallRulesPage");
const DialCodesPage = named(() => import("@/pages/admin/DialCodesPage"), "DialCodesPage");
const ChannelsPage = named(() => import("@/pages/admin/ChannelsPage"), "ChannelsPage");
const DevicesPage = named(() => import("@/pages/admin/DevicesPage"), "DevicesPage");
const WorkforcePage = named(() => import("@/pages/live/WorkforcePage"), "WorkforcePage");
const MySchedulePage = named(() => import("@/pages/live/MySchedulePage"), "MySchedulePage");
const QualityPage = named(() => import("@/pages/live/QualityPage"), "QualityPage");
const RecordingSettingsPage = named(() => import("@/pages/admin/RecordingSettingsPage"), "RecordingSettingsPage");
const CallsPage = named(() => import("@/pages/admin/CallsPage"), "CallsPage");
const AuditPage = named(() => import("@/pages/admin/AuditPage"), "AuditPage");
const PrivacyPage = named(() => import("@/pages/admin/PrivacyPage"), "PrivacyPage");
const SecurityPage = named(() => import("@/pages/admin/SecurityPage"), "SecurityPage");
const SystemPage = named(() => import("@/pages/admin/SystemPage"), "SystemPage");
const MoveOverPage = named(() => import("@/pages/admin/MoveOverPage"), "MoveOverPage");
const GettingStartedPage = named(() => import("@/pages/admin/GettingStartedPage"), "GettingStartedPage");
const TenantsPage = named(() => import("@/pages/platform/TenantsPage"), "TenantsPage");
const AdminsPage = named(() => import("@/pages/platform/AdminsPage"), "AdminsPage");
const AiPage = named(() => import("@/pages/admin/AiPage"), "AiPage");
const PlatformAiPage = named(() => import("@/pages/admin/AiPage"), "PlatformAiPage");
const LiveTeamPage = named(() => import("@/pages/live/LiveTeamPage"), "LiveTeamPage");
const WallboardPage = named(() => import("@/pages/live/WallboardPage"), "WallboardPage");
const AiAgentsPage = named(() => import("@/pages/live/AiAgentsPage"), "AiAgentsPage");
const KnowledgePage = named(() => import("@/pages/live/KnowledgePage"), "KnowledgePage");
const AgentDesktopPage = named(() => import("@/pages/live/AgentDesktopPage"), "AgentDesktopPage");
const TeamPage = named(() => import("@/pages/live/TeamPage"), "TeamPage");
const PhonePage = named(() => import("@/pages/PhonePage"), "PhonePage");
const ConnectAiToolPage = named(() => import("@/pages/ConnectAiToolPage"), "ConnectAiToolPage");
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
    <Route key="assistant" path="assistant" element={<AdminAssistantPage />} />,
    <Route key="overview" path="overview" element={<OverviewPage />} />,
    <Route key="overview/getting-started" path="overview/getting-started" element={<GettingStartedPage />} />,
    <Route key="overview/move-over" path="overview/move-over" element={<MoveOverPage />} />,
    <Route key="extensions" path="extensions" element={<ExtensionsPage />} />,
    <Route key="lines" path="lines" element={<TrunksPage />} />,
    <Route key="call-rules" path="call-rules" element={<CallRulesPage />} />,
    <Route key="dial-codes" path="dial-codes" element={<DialCodesPage />} />,
    <Route key="email" path="email" element={<EmailPage />} />,
    <Route key="users" path="users" element={<UsersPage />} />,
    <Route key="users/roles" path="users/roles" element={<RolesPage />} />,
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
    <Route key="workforce" path="workforce" element={<WorkforcePage />} />,
    <Route key="schedule" path="schedule" element={<MySchedulePage />} />,
    <Route key="recording" path="recording" element={<RecordingSettingsPage />} />,
    <Route key="audit" path="audit" element={<AuditPage />} />,
    // System page: /system once the menu has its item (AppShell owner); until then it opens under the Audit log menu item.
    <Route key="system" path="system" element={<SystemPage />} />,
    <Route key="audit-system" path="audit/system" element={<SystemPage />} />,
    <Route key="audit-privacy" path="audit/privacy" element={<PrivacyPage />} />,
    <Route key="audit-security" path="audit/security" element={<SecurityPage />} />,
    <Route key="wallboard" path="wallboard" element={<WallboardPage />} />,
    <Route key="live-team" path="live-team" element={<LiveTeamPage />} />,
    <Route key="ai-agents" path="ai-agents" element={<AiAgentsPage />} />,
    <Route key="ai-agents/knowledge" path="ai-agents/knowledge" element={<KnowledgePage />} />,
    <Route key="reports" path="reports" element={<ReportsPage />} />,
    <Route key="analytics" path="analytics" element={<AnalyticsPage />} />,
    <Route key="intelligence" path="intelligence" element={<IntelligencePage />} />,
    <Route key="intelligence-call" path="intelligence/calls/:callId" element={<CallRecordPage />} />,
    <Route key="inbox" path="inbox" element={<InboxPage />} />,
    <Route key="campaigns" path="campaigns" element={<CampaignsPage />} />,
    <Route key="channels" path="channels" element={<ChannelsPage />} />,
    <Route key="agent" path="agent" element={<AgentDesktopPage />} />,
    <Route key="team" path="team" element={<TeamPage />} />,
    <Route key="team/:cid" path="team/:cid" element={<TeamPage />} />,
    <Route key="team/:cid/:channel" path="team/:cid/:channel" element={<TeamPage />} />,
    <Route key="phone" path="phone" element={<PhonePage />} />,
    <Route key="meet" path="meet" element={<MeetPage />} />,
    <Route key="help" path="help" element={<HelpPage />} />,
  ];
}

export function App() {
  const loc = useLocation();
  // The design-system gallery (P0-02) holds only demo data and needs no sign-in.
  if (loc.pathname === "/design-system") return <Suspense fallback={null}><DesignSystemPage /></Suspense>;
  // A phone app set-up QR code opened by a phone's own camera (migration 125): no sign-in, nothing sent.
  if (loc.pathname === "/app/setup") return <AppSetupPage />;
  // The public status page (ADR 0170): no sign-in, and off until an administrator turns it on.
  if (loc.pathname === "/status") return <StatusPage />;
  return <SignedInApp />;
}

function SignedInApp() {
  const { data: me, isLoading } = useMe();
  const loc = useLocation();
  if(loc.pathname==="/reset-password")return <Recovery reset/>;
  if(loc.pathname==="/forgot-password")return <Recovery/>;

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center text-muted-fg">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  // An AI tool sent somebody here (ADR 0175). Its request is too long to carry through every way of signing in.
  if (loc.pathname === CONNECT_AI_TOOL) keepAiToolRequest(loc.search);
  if (!me) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/m/:code" element={<MeetingRoute />} />
        <Route path={CONNECT_AI_TOOL} element={<Navigate to={`/login?next=${encodeURIComponent(CONNECT_AI_TOOL)}`} replace />} />
        <Route path="*" element={<Navigate to={`/login${loc.pathname !== "/" ? `?next=${encodeURIComponent(loc.pathname+loc.search+loc.hash)}` : ""}`} replace />} />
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
      <Route path="/login" element={<Navigate to={(()=>{const next=new URLSearchParams(loc.search).get("next");return next && (next===CONNECT_AI_TOOL || /^\/intelligence(?:\/calls\/[a-f\d-]{36})?(?:[?#].*)?$/i.test(next))?next:homePath(me)})()} replace />} />
      <Route path="/m/:code" element={<MeetingRoute />} />
      <Route path={CONNECT_AI_TOOL} element={<Suspense fallback={null}><ConnectAiToolPage /></Suspense>} />
      <Route element={<Suspense fallback={<div role="status" className="grid min-h-screen place-items-center text-muted-fg">Opening workspace…</div>}><AppShell me={me} /></Suspense>}>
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
  setCompanyZone(t.time_zone); // before the company's pages render
  // Typed with capitals, or an id pasted in place of the short name: show the canonical URL.
  if (company !== t.slug) {
    const rest = loc.pathname.split("/").slice(2).join("/");
    return <Navigate to={`${tenantPath(t, rest)}${loc.search}${loc.hash}`} replace />;
  }
  return <><Outlet /><PageHelp base={`/${t.slug}`} /></>;
}

/**
 * Appliance: the company's pages at the top level. "/" opens the first page of the user's view.
 * Without a company (a system admin before setup) there is nothing to show but the account page.
 */
function SiteGate({ me }: { me: Me }) {
  const loc = useLocation();
  if (!me.site?.company_id) return loc.pathname === "/" ? <Navigate to="/account" replace /> : <NotFoundPage />;
  return <><Outlet /><PageHelp base="" /></>;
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
