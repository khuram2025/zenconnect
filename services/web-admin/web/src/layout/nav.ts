import {
  Activity, Bot, BookUser, Building2, Cable, CalendarClock, ChartNoAxesCombined, ClipboardCheck, Disc3, FileClock, Gauge, Headset, Inbox,
  LayoutDashboard, ListOrdered, Megaphone, MessageCircle, MessagesSquare, Network, Phone, PhoneCall, Plug, Scale, Shield, Smartphone,
  Sparkles, Users, Video, Workflow, BarChart3,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { isAppliance, rolesIn, tenantPath } from "@/lib/session";
import type { Me, Role } from "@/lib/types";

/**
 * The console's navigation, in one place so the sidebar, search, keyboard shortcuts, page titles and
 * the breadcrumb agree. Groups follow the jobs people do rather than the services behind them:
 *
 * - Workspace: your own phone, meetings, chat and inbox (everyone).
 * - Supervise: live queues and agents, campaigns (supervisors and company admins).
 * - Insights: analytics, reports, call history and quality.
 * - The admin groups (Organization, Phone system, Contact center, Apps and AI) only in the admin view.
 *
 * `tier` says which view lists an item: "user" and "supervise" items are in the everyday (user) view
 * for whoever holds the role, so a supervisor never has to open Admin settings to watch the queues.
 * "admin" items are listed only after "Admin settings". Search and "G then X" reach every page the
 * person's roles allow, whatever the view.
 */
export type NavTier = "user" | "supervise" | "admin";
export type NavGroup =
  | "Workspace" | "Supervise" | "Insights" | "Organization" | "Phone system" | "Contact center" | "Apps and AI" | "Platform" | "System";

export interface NavItem {
  to: string;
  /** The company section (first path segment after the company), for matching and the view rules. */
  section?: string;
  label: string;
  icon: LucideIcon;
  roles: Role[];
  group: NavGroup;
  tier: NavTier;
  shortcut?: string;
  badge?: "team";
  /** One line shown in search and the shortcut list, so people know what a page is for. */
  hint?: string;
}

const SUP: Role[] = ["supervisor", "tenant_admin"];
const ADM: Role[] = ["tenant_admin", "supervisor"];
const ALL: Role[] = ["agent", "supervisor", "tenant_admin", "developer"];

type Def = Omit<NavItem, "to"> & { section: string };

/** Company pages, in sidebar order. */
const COMPANY_NAV: Def[] = [
  { section: "agent", label: "Agent desktop", icon: Headset, roles: ["agent"], group: "Workspace", tier: "user", shortcut: "G A", hint: "Take queue calls and chats, set your status" },
  { section: "phone", label: "Phone", icon: BookUser, roles: ALL, group: "Workspace", tier: "user", shortcut: "G P", hint: "People, calls and your extension" },
  { section: "meet", label: "Meet", icon: Video, roles: ALL, group: "Workspace", tier: "user", shortcut: "G V", hint: "Video meetings" },
  { section: "team", label: "Team chat", icon: MessageCircle, roles: ALL, group: "Workspace", tier: "user", shortcut: "G H", badge: "team", hint: "Messages with colleagues" },
  { section: "inbox", label: "Inbox", icon: Inbox, roles: ["agent", "supervisor", "tenant_admin"], group: "Workspace", tier: "user", shortcut: "G N", hint: "Web chat, WhatsApp and email conversations" },

  { section: "supervisor", label: "Supervisor dashboard", icon: Gauge, roles: SUP, group: "Supervise", tier: "supervise", shortcut: "G F", hint: "What needs attention now: queues, service level, agents" },
  { section: "wallboard", label: "Live wallboard", icon: Activity, roles: SUP, group: "Supervise", tier: "supervise", shortcut: "G W", hint: "Big-screen view with live transcripts and AI alerts" },
  { section: "campaigns", label: "Campaigns", icon: Megaphone, roles: SUP, group: "Supervise", tier: "supervise", shortcut: "G M", hint: "Outbound dialer campaigns" },

  { section: "analytics", label: "Analytics", icon: ChartNoAxesCombined, roles: SUP, group: "Insights", tier: "supervise", shortcut: "G Y", hint: "Calls, queues and agents over time" },
  { section: "reports", label: "Reports", icon: BarChart3, roles: SUP, group: "Insights", tier: "supervise", shortcut: "G R", hint: "Standard and custom reports" },
  { section: "calls", label: "Call history", icon: PhoneCall, roles: ADM, group: "Insights", tier: "supervise", shortcut: "G C", hint: "Every call with recordings" },
  { section: "quality", label: "Quality", icon: ClipboardCheck, roles: ["agent", "supervisor", "tenant_admin"], group: "Insights", tier: "user", shortcut: "G S", hint: "Call scores and reviews" },

  { section: "overview", label: "Admin overview", icon: LayoutDashboard, roles: ["tenant_admin", "supervisor", "developer"], group: "Organization", tier: "admin", shortcut: "G O", hint: "Setup status and system health" },
  { section: "users", label: "Users", icon: Users, roles: ADM, group: "Organization", tier: "admin", shortcut: "G U" },
  { section: "departments", label: "Departments and groups", icon: Network, roles: ADM, group: "Organization", tier: "admin", shortcut: "G G" },
  { section: "audit", label: "Audit log", icon: FileClock, roles: ["tenant_admin"], group: "Organization", tier: "admin" },

  { section: "lines", label: "Voice & chat", icon: Cable, roles: ADM, group: "Phone system", tier: "admin", shortcut: "G L", hint: "SIP trunks, numbers and messaging lines" },
  { section: "call-rules", label: "Call rules and costs", icon: Scale, roles: ADM, group: "Phone system", tier: "admin" },
  { section: "extensions", label: "Extensions", icon: Phone, roles: ADM, group: "Phone system", tier: "admin", shortcut: "G E" },
  { section: "phones", label: "Desk phones", icon: Smartphone, roles: ADM, group: "Phone system", tier: "admin" },

  { section: "queues", label: "Queues", icon: ListOrdered, roles: ADM, group: "Contact center", tier: "admin", shortcut: "G Q" },
  { section: "ivr", label: "IVRs", icon: Workflow, roles: ["tenant_admin", "supervisor", "developer"], group: "Contact center", tier: "admin", shortcut: "G I" },
  { section: "receptionist", label: "Digital receptionist", icon: Bot, roles: ["tenant_admin", "developer"], group: "Contact center", tier: "admin", shortcut: "G D" },
  { section: "hours", label: "Business hours", icon: CalendarClock, roles: ADM, group: "Contact center", tier: "admin", shortcut: "G B" },
  { section: "channels", label: "Messaging channels", icon: MessagesSquare, roles: ADM, group: "Contact center", tier: "admin" },
  { section: "recording", label: "Recording and AI", icon: Disc3, roles: ADM, group: "Contact center", tier: "admin" },

  { section: "integrations", label: "Integrations", icon: Plug, roles: ADM, group: "Apps and AI", tier: "admin" },
  { section: "ai", label: "AI models and keys", icon: Sparkles, roles: ["tenant_admin"], group: "Apps and AI", tier: "admin" },
];

/** Company sections listed in the everyday (user) view for someone holding the role. */
export const USER_VIEW_SECTIONS: ReadonlySet<string> = new Set(COMPANY_NAV.filter((d) => d.tier !== "admin").map((d) => d.section));

/** Every page the person's roles allow (the admin view and search list all of them). */
export function navFor(me: Me, tid: string | undefined): NavItem[] {
  const items: NavItem[] = [];
  if (tid) for (const d of COMPANY_NAV) items.push({ ...d, to: tenantPath(tid, d.section) });
  if (isAppliance(me)) {
    // One company: its settings are the only ones, so there is no company list or site AI page.
    items.push({ to: "/platform/admins", label: "System admins", icon: Shield, roles: ["platform_admin"], group: "System", tier: "admin" });
  } else {
    items.push(
      { to: "/platform/tenants", label: "Tenants", icon: Building2, roles: ["platform_admin"], group: "Platform", tier: "admin", shortcut: "G T" },
      { to: "/platform/admins", label: "Platform admins", icon: Shield, roles: ["platform_admin"], group: "Platform", tier: "admin" },
      { to: "/platform/ai", label: "AI providers", icon: Sparkles, roles: ["platform_admin"], group: "Platform", tier: "admin" },
    );
  }
  const roles = rolesIn(me);
  return items.filter((i) => i.roles.some((r) => roles.has(r)));
}

/** The sidebar: the user view lists everyday and supervision pages, the admin view everything. */
export function sidebarFor(nav: NavItem[], view: "user" | "admin"): NavItem[] {
  return view === "admin" ? nav : nav.filter((n) => n.tier !== "admin");
}

/** Groups in display order, each with its items. */
export function grouped(nav: NavItem[]): Array<{ group: NavGroup; items: NavItem[] }> {
  const out: Array<{ group: NavGroup; items: NavItem[] }> = [];
  for (const n of nav) {
    const g = out.find((x) => x.group === n.group);
    if (g) g.items.push(n);
    else out.push({ group: n.group, items: [n] });
  }
  return out;
}

/** The nav item of the page being shown (longest matching path), for the title and breadcrumb. */
export function currentItem(nav: NavItem[], pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  for (const n of nav) {
    const to = n.to.split("?")[0]!;
    if ((pathname === to || pathname.startsWith(`${to}/`)) && (!best || to.length > best.to.length)) best = n;
  }
  return best;
}
