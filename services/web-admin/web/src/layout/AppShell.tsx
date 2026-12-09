import { Suspense, useEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import {
  Activity, ArrowLeft, Building2, Cable, ChevronsUpDown, Check, FileClock, Headset, LayoutDashboard, LogOut, Moon, Phone, PhoneCall,
  Scale, Hash, Search, Shield, Sun, UserCog, Users, ListOrdered, Workflow, Plug, Smartphone, BarChart3, Inbox, MessagesSquare, Megaphone, Menu as MenuIcon, Sparkles, X, BookUser, MessageCircle, Bot, CalendarClock, Settings, Video, ClipboardCheck, Disc3,
  Network, ChartNoAxesCombined,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Logo } from "@/components/Logo";
import { Avatar, Kbd } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { CommandPalette } from "./CommandPalette";
import { IncomingCallPopup, PhoneDock } from "@/components/phone/PhoneDock";
import { MeetingRinger } from "@/components/meet/MeetingRinger";
import { VideoCallWindow } from "@/components/phone/VideoCall";
import { PhoneProvider } from "@/lib/phone";
import { CollabProvider, useCollab, usePresence } from "@/lib/collab";
import { PresenceDot, StatusButton } from "@/components/collab/presence";
import { cn } from "@/lib/cn";
import { isAppliance, isPlatform, rolesIn, useSignOut, tenantPath, findTenant } from "@/lib/session";
import { canAdmin, isAdminPath, useViewMode, userHome } from "@/lib/view";
import { useTheme } from "@/lib/theme";
import { ROLE_LABEL, type Me, type Role } from "@/lib/types";

/** `user`: also shown in the user view (everything is shown in the admin view). */
export interface NavItem { to: string; label: string; icon: LucideIcon; roles: Role[]; group: string; shortcut?: string; badge?: "team"; user?: true }

export function navFor(me: Me, tid: string | undefined): NavItem[] {
  const items: NavItem[] = [];
  if (tid) {
    items.push(
      { to: tenantPath(tid, `agent`), label: "Agent desktop", icon: Headset, roles: ["agent"], group: "Workspace", shortcut: "G A", user: true },
      { to: tenantPath(tid, `phone`), label: "Phone", icon: BookUser, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Workspace", shortcut: "G P", user: true },
      { to: tenantPath(tid, `wallboard`), label: "Live wallboard", icon: Activity, roles: ["supervisor", "tenant_admin"], group: "Workspace", shortcut: "G W" },
      { to: tenantPath(tid, `meet`), label: "Meet", icon: Video, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Workspace", shortcut: "G V", user: true },
      { to: tenantPath(tid, `team`), label: "Team chat", icon: MessageCircle, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Workspace", shortcut: "G H", badge: "team", user: true },
      { to: tenantPath(tid, `inbox`), label: "Inbox", icon: Inbox, roles: ["agent", "supervisor", "tenant_admin"], group: "Workspace", shortcut: "G N", user: true },
      { to: tenantPath(tid, `campaigns`), label: "Campaigns", icon: Megaphone, roles: ["supervisor", "tenant_admin"], group: "Workspace", shortcut: "G M" },
      { to: tenantPath(tid, `analytics`), label: "Analytics", icon: ChartNoAxesCombined, roles: ["supervisor", "tenant_admin"], group: "Workspace", shortcut: "G Y" },
      { to: tenantPath(tid, `reports`), label: "Reports", icon: BarChart3, roles: ["supervisor", "tenant_admin"], group: "Workspace", shortcut: "G R" },
      { to: tenantPath(tid, `quality`), label: "Quality", icon: ClipboardCheck, roles: ["agent", "supervisor", "tenant_admin"], group: "Workspace", shortcut: "G S", user: true },
      { to: tenantPath(tid, `overview`), label: "Overview", icon: LayoutDashboard, roles: ["tenant_admin", "supervisor", "developer"], group: "Administration", shortcut: "G O" },
      { to: tenantPath(tid, `lines`), label: "Voice & chat", icon: Cable, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G L" },
      { to: tenantPath(tid, `call-rules`), label: "Call rules and costs", icon: Scale, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `dial-codes`), label: "Dial codes and voicemail", icon: Hash, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `extensions`), label: "Extensions", icon: Phone, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G E" },
      { to: tenantPath(tid, `users`), label: "Users", icon: Users, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G U" },
      { to: tenantPath(tid, `departments`), label: "Departments and groups", icon: Network, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G G" },
      { to: tenantPath(tid, `queues`), label: "Queues", icon: ListOrdered, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G Q" },
      { to: tenantPath(tid, `receptionist`), label: "Digital receptionist", icon: Bot, roles: ["tenant_admin", "developer"], group: "Administration", shortcut: "G D" },
      { to: tenantPath(tid, `hours`), label: "Business hours", icon: CalendarClock, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G B" },
      { to: tenantPath(tid, `ivr`), label: "IVRs", icon: Workflow, roles: ["tenant_admin", "supervisor", "developer"], group: "Administration", shortcut: "G I" },
      { to: tenantPath(tid, `phones`), label: "Desk phones", icon: Smartphone, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `channels`), label: "Messaging channels", icon: MessagesSquare, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `integrations`), label: "Integrations", icon: Plug, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `ai`), label: "AI models and keys", icon: Sparkles, roles: ["tenant_admin"], group: "Administration" },
      { to: tenantPath(tid, `calls`), label: "Call history", icon: PhoneCall, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G C" },
      { to: tenantPath(tid, `recording`), label: "Recording and AI", icon: Disc3, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `audit`), label: "Audit log", icon: FileClock, roles: ["tenant_admin"], group: "Administration" },
    );
  }
  if (isAppliance(me)) {
    // One company: its settings are the only ones, so there is no company list or site AI page.
    items.push({ to: "/platform/admins", label: "System admins", icon: Shield, roles: ["platform_admin"], group: "System" });
  } else {
    items.push(
      { to: "/platform/tenants", label: "Tenants", icon: Building2, roles: ["platform_admin"], group: "Platform", shortcut: "G T" },
      { to: "/platform/admins", label: "Platform admins", icon: Shield, roles: ["platform_admin"], group: "Platform" },
      { to: "/platform/ai", label: "AI providers", icon: Sparkles, roles: ["platform_admin"], group: "Platform" },
    );
  }
  const roles = rolesIn(me);
  return items.filter((i) => i.roles.some((r) => roles.has(r)));
}

export function AppShell({ me }: { me: Me }) {
  const tenantMatch = useMatch("/:company/*");
  // Appliance: always the one company (its pages have no company in the URL).
  const tid = isAppliance(me)
    ? me.site?.company_id ?? undefined
    : findTenant(me, tenantMatch?.params.company)?.id ?? (isPlatform(me) ? undefined : me.tenants[0]?.id);
  const tenant = me.tenants.find((t) => t.id === tid);
  const nav = useMemo(() => navFor(me, tid), [me, tid]);
  const [view, setView] = useViewMode(me);
  const admin = canAdmin(me);
  // The sidebar follows the view; search and "G then X" shortcuts still reach every page.
  const sideNav = useMemo(() => (view === "admin" ? nav : nav.filter((n) => n.user)), [nav, view]);
  const groups = [...new Set(sideNav.map((n) => n.group))];
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const loc = useLocation();
  const navigate = useNavigate();
  const { toggle } = useTheme();

  useEffect(() => setMobileNav(false), [loc.pathname]);

  // Opening an admin page (a link, a bookmark, search) shows the admin menu with it. This runs
  // only when the page changes, so "Exit admin settings" is not undone before it navigates.
  useEffect(() => {
    if (admin && isAdminPath(loc.pathname)) setView("admin");
  }, [loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  const switchView = (to: "user" | "admin") => {
    if (to === "admin") navigate(tid ? (rolesIn(me).has("tenant_admin") || rolesIn(me).has("developer") ? tenantPath(tid, "overview") : tenantPath(tid, "wallboard")) : isAppliance(me) ? "/platform/admins" : "/platform/tenants");
    else if (tid) navigate(userHome(me, tid));
    setView(to);
  };

  // ⌘K / Ctrl+K palette, and "G then X" navigation shortcuts.
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || el.getAttribute("role") === "combobox";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "g") {
        g = Date.now();
        return;
      }
      if (Date.now() - g < 900) {
        const hit = nav.find((n) => n.shortcut === `G ${e.key.toUpperCase()}`);
        if (hit) {
          e.preventDefault();
          navigate(hit.to);
        }
        g = 0;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [nav, navigate]);

  const sidebar = (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-fg">
      <div className="flex h-14 items-center px-4">
        <Logo light />
      </div>
      <div className="px-3 pb-2">
        <TenantSwitcher me={me} currentId={tid} />
      </div>
      {admin && (
        <div className="px-3 pb-1">
          <button
            type="button"
            onClick={() => switchView(view === "admin" ? "user" : "admin")}
            data-testid="view-switch"
            aria-pressed={view === "admin"}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              view === "admin" ? "bg-primary/15 text-white hover:bg-primary/25" : "text-sidebar-muted hover:bg-sidebar-active/60 hover:text-sidebar-fg",
            )}
          >
            {view === "admin" ? <ArrowLeft className="h-[17px] w-[17px] shrink-0" /> : <Settings className="h-[17px] w-[17px] shrink-0" />}
            <span className="flex-1">{view === "admin" ? "Exit admin settings" : "Admin settings"}</span>
          </button>
        </div>
      )}
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3 scroll-thin" aria-label="Main">
        {groups.map((g) => (
          <div key={g}>
            <div className="px-2.5 pb-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-sidebar-muted/80">{g}</div>
            <ul className="space-y-0.5">
              {sideNav.filter((n) => n.group === g).map((n) => (
                <li key={n.to}>
                  <NavLink
                    to={n.to}
                    className={({ isActive }) =>
                      cn(
                        "group flex items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-[13.5px] font-medium transition-colors",
                        isActive ? "bg-sidebar-active text-white shadow-[inset_2px_0_0_hsl(var(--primary))]" : "text-sidebar-muted hover:bg-sidebar-active/60 hover:text-sidebar-fg",
                      )
                    }
                  >
                    <n.icon className="h-[17px] w-[17px] shrink-0" />
                    {n.label}
                    {n.badge === "team" && <TeamBadge />}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="border-t border-white/5 p-3">
        <Menu>
          <MenuTrigger className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-sidebar-active/70">
            <span className="relative flex shrink-0">
              <Avatar name={me.user.display_name} size={30} />
              <MyPresenceDot />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-white">{me.user.display_name}</div>
              <div className="truncate text-[11.5px] text-sidebar-muted">{me.user.roles.map((r) => ROLE_LABEL[r]).join(", ")}</div>
            </div>
            <ChevronsUpDown className="h-4 w-4 text-sidebar-muted" />
          </MenuTrigger>
          <MenuContent align="start" className="w-60">
            <MenuLabel>{me.user.email}</MenuLabel>
            <MenuItem icon={<UserCog />} onSelect={() => navigate("/account")}>Account and password</MenuItem>
            {admin && (
              <MenuItem icon={view === "admin" ? <ArrowLeft /> : <Settings />} onSelect={() => switchView(view === "admin" ? "user" : "admin")}>
                {view === "admin" ? "Exit admin settings" : "Admin settings"}
              </MenuItem>
            )}
            <MenuItem icon={<Moon />} onSelect={toggle}>Toggle dark mode</MenuItem>
            <MenuSeparator />
            <SignOutItem />
          </MenuContent>
        </Menu>
      </div>
    </div>
  );

  return (
    <PhoneProvider me={me} tid={tid}>
    <CollabProvider me={me} tid={tid}>
    <OpenChatListener tid={tid} />
    <div className="flex h-screen overflow-hidden">
      <aside className="hidden w-[248px] shrink-0 lg:block">{sidebar}</aside>
      {mobileNav && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-950/50" onClick={() => setMobileNav(false)} />
          <aside className="absolute inset-y-0 left-0 w-[264px] animate-slide-up">{sidebar}</aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-card/80 px-4 backdrop-blur lg:px-6">
          <button className="rounded-md p-1.5 text-muted-fg hover:bg-muted lg:hidden" onClick={() => setMobileNav(true)} aria-label="Open navigation">
            {mobileNav ? <X className="h-5 w-5" /> : <MenuIcon className="h-5 w-5" />}
          </button>
          <div className="min-w-0 truncate text-[13px] text-muted-fg">
            {tenant ? (
              <>
                <span className="font-medium text-fg">{tenant.name}</span>
                {tenant.sip_domain && <span className="ml-2 hidden font-mono text-[12px] sm:inline">{tenant.sip_domain}</span>}
              </>
            ) : (
              <span className="font-medium text-fg">Platform</span>
            )}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => setPaletteOpen(true)}
              className="hidden h-9 w-72 items-center gap-2 rounded-lg border border-border bg-subtle px-3 text-[13px] text-muted-fg transition-colors hover:border-input md:flex"
            >
              <Search className="h-4 w-4" />
              Search or jump to…
              <span className="ml-auto flex gap-1"><Kbd>⌘</Kbd><Kbd>K</Kbd></span>
            </button>
            <button onClick={() => setPaletteOpen(true)} className="rounded-md p-2 text-muted-fg hover:bg-muted md:hidden" aria-label="Search">
              <Search className="h-4 w-4" />
            </button>
            <StatusButton name={me.user.display_name} />
            <PhoneDock tid={tid} />
            <Tip label="Toggle theme" side="bottom">
              <button onClick={toggle} className="rounded-lg p-2 text-muted-fg hover:bg-muted hover:text-fg" aria-label="Toggle theme">
                <Sun className="hidden h-[18px] w-[18px] dark:block" />
                <Moon className="h-[18px] w-[18px] dark:hidden" />
              </button>
            </Tip>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto scroll-thin">
          <Suspense fallback={<div className="flex h-64 items-center justify-center text-muted-fg"><span className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" /></div>}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} me={me} nav={nav} />
      <IncomingCallPopup />
      <VideoCallWindow tid={tid} />
      {tid && <MeetingRinger tid={tid} />}
    </div>
    </CollabProvider>
    </PhoneProvider>
  );
}

/** Unread team chat messages next to the nav item (red when someone @mentioned you). */
function TeamBadge() {
  const c = useCollab();
  if (!c?.enabled || c.unread === 0) return null;
  return (
    <span className={cn("ml-auto min-w-[20px] rounded-full px-1.5 text-center text-[11px] font-semibold leading-[18px] text-white", c.mentions > 0 ? "bg-danger" : "bg-primary")}>
      {c.unread > 99 ? "99+" : c.unread}
    </span>
  );
}

function MyPresenceDot() {
  const c = useCollab();
  const p = usePresence(c?.enabled ? c.myId : null);
  if (!c?.enabled) return null;
  return (
    <span className="absolute -bottom-0.5 -right-0.5 flex rounded-full bg-sidebar p-[2px]">
      <PresenceDot availability={p?.availability} size={10} />
    </span>
  );
}

/** Chat pop-ups and links ask to open a chat; this takes the user there from any page. */
function OpenChatListener({ tid }: { tid: string | undefined }) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!tid) return;
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ conversation_id?: string }>).detail?.conversation_id;
      if (id) navigate(tenantPath(tid, `team/${id}`));
    };
    window.addEventListener("zc:open-chat", on);
    return () => window.removeEventListener("zc:open-chat", on);
  }, [tid, navigate]);
  return null;
}

function SignOutItem() {
  const signOut = useSignOut();
  return <MenuItem icon={<LogOut />} onSelect={signOut} danger>Sign out</MenuItem>;
}

function TenantSwitcher({ me, currentId }: { me: Me; currentId?: string }) {
  const navigate = useNavigate();
  const loc = useLocation();
  const current = me.tenants.find((t) => t.id === currentId);
  // An appliance serves one company: its name is shown, with nothing to switch to.
  const canSwitch = !isAppliance(me) && (isPlatform(me) || me.tenants.length > 1);
  const label = current?.name ?? (isPlatform(me) ? "Choose a tenant" : "No tenant");

  const body = (
    <span className="flex w-full items-center gap-2.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-2 text-left">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/10 text-[12px] font-semibold text-white">
        {(current?.name ?? "P").slice(0, 1).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-white">{label}</span>
        <span className="block truncate text-[11.5px] text-sidebar-muted">{current?.sip_domain ?? (isPlatform(me) ? `${me.tenants.length} tenants` : "")}</span>
      </span>
      {canSwitch && <ChevronsUpDown className="h-4 w-4 text-sidebar-muted" />}
    </span>
  );
  if (!canSwitch) return body;

  return (
    <Menu>
      <MenuTrigger className="w-full rounded-lg hover:brightness-125">{body}</MenuTrigger>
      <MenuContent align="start" className="w-[224px]">
        <MenuLabel>Switch tenant</MenuLabel>
        {me.tenants.map((t) => (
          <MenuItem
            key={t.id}
            icon={t.id === currentId ? <Check className="text-primary" /> : <Building2 />}
            onSelect={() => {
              const section = (currentId && loc.pathname.match(/^\/[^/]+\/([^/]+)/)?.[1]) || "overview";
              navigate(tenantPath(t, `${section}`));
            }}
          >
            <span className="truncate">{t.name}</span>
          </MenuItem>
        ))}
        {isPlatform(me) && (
          <>
            <MenuSeparator />
            <MenuItem icon={<Building2 />} onSelect={() => navigate("/platform/tenants")}>Manage tenants</MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}
