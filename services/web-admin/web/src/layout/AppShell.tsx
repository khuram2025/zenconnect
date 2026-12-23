import {Ear, QrCode, Mail as MailSettingsIcon} from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { DemoDataPill } from "../components/ds/StatusPill";
import { publicPilot } from "@/lib/pilot";
import { lazy } from "react";
import { Suspense, useEffect, useMemo, useState } from "react";
import { Link, Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import {
  CalendarDays, CalendarRange,
  House, History, Voicemail, ChevronRight, PanelLeftClose, PanelLeftOpen, Activity, ArrowLeft, Building2, Cable, ChevronsUpDown, Check, FileClock, Headset, LayoutDashboard, LogOut, Moon, Phone, PhoneCall,
  Scale, Hash, Search, Shield, Sun, UserCog, Users, ListOrdered, Workflow, Plug, Smartphone, BarChart3, Inbox, MessagesSquare, Megaphone, Menu as MenuIcon, Sparkles, X, BookUser, MessageCircle, Bot, CalendarClock, Settings, Video, ClipboardCheck, Disc3,
  Network, ChartNoAxesCombined,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Logo } from "@/components/Logo";
import { Languages } from "lucide-react";
import { locale, LOCALES, setLocale } from "@/i18n";
import { Avatar, Kbd } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { CommandPalette } from "./CommandPalette";
import { IncomingCallPopup, PhoneDock } from "@/components/phone/PhoneDock";
import { MeetingRinger } from "@/components/meet/MeetingRinger";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useCallSummary } from "@/lib/call-history";
import { PhoneProvider } from "@/lib/phone";
import { ScreenProvider } from "@/lib/screen";
import { ScreenRecordingButton } from "@/components/ScreenRecording";
import { CollabProvider, useCollab, usePresence } from "@/lib/collab";
import { PresenceDot, StatusButton } from "@/components/collab/presence";
import { cn } from "@/lib/cn";
import { isAppliance, isPlatform, rolesIn, useSignOut, tenantPath, findTenant } from "@/lib/session";
import { canAdmin, isAdminPath, useViewMode } from "@/lib/view";
import { useTheme } from "@/lib/theme";
import { ROLE_LABEL, type Me, type Role } from "@/lib/types";
import { useAiAgentsLive } from "@/lib/aiAgents";

const PilotDesk=lazy(()=>import("@/pages/live/PilotDesk").then(m=>({default:m.PilotDesk})));

/** Operational pages and settings have separate navigation. */
export interface NavItem { to: string; label: string; icon: LucideIcon; roles: Role[]; group: string; shortcut?: string; badge?: "team" | "ai" | "missed" | "voicemail"; user?: true }

export function navFor(me: Me, tid: string | undefined): NavItem[] {
  const items: NavItem[] = [];
  if (tid) {
    const staff: Role[] = ["agent", "supervisor", "tenant_admin", "developer"];
    items.push(
      { to: tenantPath(tid, "phone?tab=home"), label: "Home", icon: House, roles: staff, group: "Workspace", user: true },
      { to: tenantPath(tid, "agent"), label: "Agent desktop", icon: Headset, roles: ["agent"], group: "Contact center", shortcut: "G A", user: true },
      { to: tenantPath(tid, `phone`), label: "People", icon: BookUser, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Workspace", shortcut: "G P", user: true },
      { to: tenantPath(tid, "phone?tab=calls"), label: "My calls", badge: "missed", icon: History, roles: staff, group: "Workspace", user: true },
      { to: tenantPath(tid, "phone?tab=voicemail"), label: "Voicemail", badge: "voicemail", icon: Voicemail, roles: staff, group: "Workspace", user: true },
      { to: tenantPath(tid, "phone?tab=details"), label: "Phone details & QR", icon: QrCode, roles: staff, group: "Personal", user: true },
      { to: tenantPath(tid, "phone?tab=settings"), label: "Phone settings", icon: Settings, roles: staff, group: "Personal", user: true },
      { to: tenantPath(tid, `wallboard`), label: "Live wallboard", icon: Activity, roles: ["supervisor", "tenant_admin"], user: true, group: "Contact center", shortcut: "G W" },
      { to: tenantPath(tid, "live-team"), label: "Live team", icon: Ear, roles: ["supervisor", "tenant_admin"], user: true, group: "Contact center" },
      // Build plan P0-03: AI agents (with the live count) and Integrations sit in the Contact center group, as in the deck.
      { to: tenantPath(tid, "ai-agents"), label: "AI agents", icon: Bot, roles: ["supervisor", "tenant_admin"], user: true, group: "Contact center", badge: "ai" },
      { to: tenantPath(tid, `meet`), label: "Meet", icon: Video, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Collaborate", shortcut: "G V", user: true },
      { to: tenantPath(tid, `team`), label: "Team chat", icon: MessageCircle, roles: ["agent", "supervisor", "tenant_admin", "developer"], group: "Collaborate", shortcut: "G H", badge: "team", user: true },
      { to: tenantPath(tid, `inbox`), label: "Inbox", icon: Inbox, roles: ["agent", "supervisor", "tenant_admin"], group: "Collaborate", shortcut: "G N", user: true },
      { to: tenantPath(tid, `campaigns`), label: "Campaigns", icon: Megaphone, roles: ["supervisor", "tenant_admin"], user: true, group: "Contact center", shortcut: "G M" },
      { to: tenantPath(tid, `analytics`), label: "Analytics", icon: ChartNoAxesCombined, roles: ["quality", "supervisor", "tenant_admin"], user: true, group: "Contact center", shortcut: "G Y" },
      { to: tenantPath(tid, `reports`), label: "Reports", icon: BarChart3, roles: ["supervisor", "tenant_admin"], user: true, group: "Contact center", shortcut: "G R" },
      { to: tenantPath(tid, `quality`), label: "Quality", icon: ClipboardCheck, roles: ["quality", "agent", "supervisor", "tenant_admin"], group: "Contact center", shortcut: "G S", user: true },
      { to: tenantPath(tid, "schedule"), label: "My schedule", icon: CalendarDays, roles: ["agent"], user: true, group: "Contact center" },
      { to: tenantPath(tid, "workforce"), label: "Workforce", icon: CalendarRange, roles: ["supervisor", "tenant_admin"], user: true, group: "Supervise" },
      { to: tenantPath(tid, `overview`), label: "Overview", icon: LayoutDashboard, roles: ["tenant_admin", "supervisor", "developer"], group: "Administration", shortcut: "G O" },
      { to: tenantPath(tid, "assistant"), label: "Admin assistant", icon: Sparkles, roles: ["tenant_admin"], group: "Administration" },
      { to: tenantPath(tid, `lines`), label: "Voice & chat", icon: Cable, roles: ["tenant_admin", "supervisor"], group: "Routing", shortcut: "G L" },
      { to: tenantPath(tid, `call-rules`), label: "Call rules and costs", icon: Scale, roles: ["tenant_admin", "supervisor"], group: "Routing" },
      { to: tenantPath(tid, `dial-codes`), label: "Dial codes and voicemail", icon: Hash, roles: ["tenant_admin", "supervisor"], group: "Routing" },
      { to: tenantPath(tid, `extensions`), label: "Extensions", icon: Phone, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G E" },
      { to: tenantPath(tid, "email"), label: "SMTP & email", icon: MailSettingsIcon, roles: ["tenant_admin"], group: "Administration" },
      { to: tenantPath(tid, "users/roles"), label: "Roles & permissions", icon: Shield, roles: ["tenant_admin"], group: "Administration" },
      { to: tenantPath(tid, `users`), label: "Users", icon: Users, roles: ["tenant_admin", "supervisor", "auditor"], group: "Administration", shortcut: "G U" },
      { to: tenantPath(tid, `departments`), label: "Departments and groups", icon: Network, roles: ["tenant_admin", "supervisor"], group: "Administration", shortcut: "G G" },
      { to: tenantPath(tid, `queues`), label: "Queues", icon: ListOrdered, roles: ["tenant_admin", "supervisor"], group: "Routing", shortcut: "G Q" },
      { to: tenantPath(tid, `receptionist`), label: "Digital receptionist", icon: Bot, roles: ["tenant_admin", "developer"], group: "Routing", shortcut: "G D" },
      { to: tenantPath(tid, `hours`), label: "Business hours", icon: CalendarClock, roles: ["tenant_admin", "supervisor"], group: "Routing", shortcut: "G B" },
      { to: tenantPath(tid, `ivr`), label: "IVRs", icon: Workflow, roles: ["tenant_admin", "supervisor", "developer"], group: "Routing", shortcut: "G I" },
      { to: tenantPath(tid, `phones`), label: "Desk phones", icon: Smartphone, roles: ["tenant_admin", "supervisor"], group: "Administration" },
      { to: tenantPath(tid, `channels`), label: "Messaging channels", icon: MessagesSquare, roles: ["tenant_admin", "supervisor"], group: "Services" },
      { to: tenantPath(tid, `ai`), label: "AI models and keys", icon: Sparkles, roles: ["tenant_admin"], group: "Services" },
      { to: tenantPath(tid, `calls`), label: "Team call history", icon: PhoneCall, roles: ["quality", "tenant_admin", "supervisor"], user: true, group: "Contact center", shortcut: "G C" },
      { to: tenantPath(tid, "calls?view=recordings"), label: "Recordings", icon: Disc3, roles: ["quality", "tenant_admin", "supervisor"], user: true, group: "Contact center" },
      { to: tenantPath(tid, `integrations`), label: "Integrations", icon: Plug, roles: ["integration_admin", "tenant_admin", "supervisor"], user: true, group: "Contact center", shortcut: "G J" },
      { to: tenantPath(tid, `recording`), label: "Recording and AI", icon: Disc3, roles: ["tenant_admin", "supervisor"], group: "Services" },
      { to: tenantPath(tid, `audit`), label: "Audit log", icon: FileClock, roles: ["auditor", "tenant_admin"], group: "Services" },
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
  if(tid) items.splice(items.findIndex(x=>x.label==="Analytics")+1,0,{to:tenantPath(tid,"intelligence"),label:"Call intelligence",icon:Sparkles,roles:["quality","supervisor","tenant_admin"],user:true,group:"Contact center"});
  if(publicPilot&&tid) items.splice(2,0,{to:"/agent?tab=practice",label:"Role practice",icon:Headset,roles:["agent","tenant_admin","supervisor","developer"],group:"Workspace",user:true});
  const roles = rolesIn(me);
  return items.filter((i) => i.roles.some((r) => roles.has(r)) && (i.label !== "Admin assistant" || me.user.tenant_id === tid));
}

const AssistantDock=lazy(()=>import("@/pages/admin/AdminAssistantPage").then(m=>({default:m.Workspace})));
export function AppShell({ me }: { me: Me }) {
  const tenantMatch = useMatch("/:company/*");
  // Appliance: always the one company (its pages have no company in the URL).
  const tid = isAppliance(me)
    ? me.site?.company_id ?? undefined
    : findTenant(me, tenantMatch?.params.company)?.id ?? (isPlatform(me) ? undefined : me.tenants[0]?.id);
  const tenant = me.tenants.find((t) => t.id === tid);
  const nav = useMemo(() => navFor(me, tid), [me, tid]);
  const [preference, setView] = useViewMode(me);
  const admin = canAdmin(me);
  const loc = useLocation();
  const agentSettings = !!tid && loc.pathname.split("/").filter(Boolean)[isAppliance(me)?0:1] === "ai-agents";
  const view = admin && (agentSettings || isAdminPath(loc.pathname) || (loc.pathname === "/account" && preference === "admin")) ? "admin" : "user";
  const sideNav = useMemo(() => {
    if (view === "admin") return nav.filter(n=>!n.user || n.label==="AI agents").map(n=>n.label==="AI agents"?{...n,group:"Services"}:n);
    const order = ["Home","My calls","Team chat","Meet","People","Voicemail","Agent desktop","Inbox","Live wallboard","Live team"];
    const labels:Record<string,string>={"My calls":"Calls","Team chat":"Chat","Meet":"Meetings","Agent desktop":"Agent workspace","Live wallboard":"Live floor","Phone settings":"Settings","Phone details & QR":"Devices & QR"};
    const rank=(item:NavItem)=>order.includes(item.label)?order.indexOf(item.label):100;
    return nav.filter(n=>n.user && (!admin || n.label!=="AI agents")).sort((a,b)=>rank(a)-rank(b)).map(n=>{
      const group=["Live wallboard","Live team","Campaigns","AI agents","Analytics","Reports","Call intelligence"].includes(n.label)?"Supervise":
        n.label==="Inbox"?"Contact center":n.group==="Collaborate"?"Workspace":n.group;
      return {...n,group,label:labels[n.label]??n.label};
    });
  }, [nav, view, admin]);
  const groups = ["Workspace","Collaborate","Contact center","Supervise","Personal","Administration","Routing","Services","System","Platform"].filter(g => sideNav.some(n=>n.group===g));
  const [compact, setCompact] = useState(() => {try{return localStorage.getItem("zc.compact") === "1"}catch{return false}});
  const current = sideNav.find(n => n.to === loc.pathname + loc.search)
    ?? sideNav.find(n=>n.to.includes("?") && n.to.split("?")[0] === loc.pathname && [...new URLSearchParams(n.to.split("?")[1])].every(([k,v])=>new URLSearchParams(loc.search).get(k)===v))
    ?? sideNav.find(n => !n.to.includes("?") && (n.to === loc.pathname || loc.pathname.startsWith(n.to + "/")));
  // Keep old company URLs available for the router's canonical redirect.
  const section=loc.pathname.split("/").filter(Boolean)[isAppliance(me)?0:1];
  const [dock,setDock]=useState(false);
  const canAsk=!!tid && tid===me.user.tenant_id && me.user.roles.includes("tenant_admin");
  const full=canAsk && section==="assistant" && !oldPath(loc.pathname);
  function oldPath(p:string){return p.startsWith("/t/")}
  const [visited,setVisited]=useState(false);
  useEffect(()=>{if(full||dock)setVisited(true);if(!canAsk){setDock(false);setVisited(false)}},[full,dock,canAsk]);
  const restricted=["calls","reports","wallboard","live-team","campaigns","analytics","intelligence","ai-agents","integrations"].includes(section??"");
  const oldLink=loc.pathname.startsWith("/t/") || (isAppliance(me) && loc.pathname.startsWith("/"+tenant?.slug+"/"));
  const supervisorOnly=restricted || section==="workforce";
  const denied=!oldLink && !current && (supervisorOnly || isAdminPath(loc.pathname));
  const pilotDesk=publicPilot && tid && ["/phone","/agent"].includes(loc.pathname) && new URLSearchParams(loc.search).get("tab")==="practice";
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const navigate = useNavigate();
  const { toggle } = useTheme();

  useEffect(() => {
    setMobileNav(false);
    if (loc.pathname.endsWith("/phone")) document.querySelector("main.zc-main")?.scrollTo(0,0);
  }, [loc.pathname,loc.search]);

  useEffect(() => {
    if (admin && view !== preference && loc.pathname !== "/account") setView(view);
  }, [loc.pathname, view, admin, preference, setView]);
  useEffect(() => {
    if (!mobileNav) return;
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") setMobileNav(false); };
    window.addEventListener("keydown",close);
    return () => window.removeEventListener("keydown",close);
  }, [mobileNav]);
  const switchView = (to: "user" | "admin") => {
    if (to === "admin") navigate(nav.find(n => !n.user)?.to ?? "/account");
    else if (tid) navigate(tenantPath(tid,"phone?tab=home"));
    setView(to);
  };

  // âŒ˜K / Ctrl+K palette, and "G then X" navigation shortcuts.
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent) => {
      if(document.querySelector("[data-workspace-meeting]"))return;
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
        const hit = sideNav.find((n) => n.shortcut === `G ${e.key.toUpperCase()}`);
        if (hit) {
          e.preventDefault();
          navigate(hit.to);
        }
        g = 0;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sideNav, navigate]);

  const sidebar = (
    <div className="zc-rail flex h-full flex-col bg-sidebar text-sidebar-fg">
      <div className="zc-brand flex h-16 shrink-0 items-center px-5">
        {view==="user" ? <div className="studio-word"><i aria-hidden="true">Z</i><span>ZenConnect<small>{tenant?.name}</small></span></div> : <Logo light />}
      </div>
      {(view==="admin" || (!isAppliance(me)&&(isPlatform(me)||me.tenants.length>1))) && <div className="zc-org px-3 pb-2">
        <TenantSwitcher me={me} currentId={tid} />
      </div>}
      {admin && (tid || view !== "admin") && (
        <div className="zc-mode px-3 pb-1">
          <button
            type="button"
            onClick={() => switchView(view === "admin" ? "user" : "admin")}
            title={view === "admin" ? "Back to workspace" : "Admin settings"} data-testid="view-switch"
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
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3 scroll-thin" aria-label={view === "admin" ? "Admin settings" : "Workspace"}>
        {groups.map((g) => (
          <div key={g} data-section={g}>
            <div className="px-2.5 pb-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-sidebar-muted/80">{g}</div>
            <ul className="space-y-0.5">
              {sideNav.filter((n) => n.group === g).map((n) => (
                <li key={n.to}>
                  <Link
                    to={n.to} aria-label={n.badge === "ai" || !compact ? undefined : n.label} onClick={()=>setMobileNav(false)} title={n.label} aria-current={current === n ? "page" : undefined}
                    className={
                      cn(
                        "group flex items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-[13.5px] font-medium transition-colors",
                        current === n ? "bg-sidebar-active text-white shadow-[inset_2px_0_0_hsl(var(--primary))]" : "text-sidebar-muted hover:bg-sidebar-active/60 hover:text-sidebar-fg",
                      )
                    }
                  >
                    <n.icon className="h-[17px] w-[17px] shrink-0" />
                    <span>{n.label}</span>
                    {tid && me.user.extension && (n.badge==="missed" || n.badge==="voicemail") &&
                      <PhoneCount tid={tid} type={n.badge}/> }
                    {n.badge === "team" && <TeamBadge /> }
                    {n.badge === "ai" && <AiLiveBadge tid={tid} />}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="border-t border-white/5 p-3">
        <Menu>
          <MenuTrigger className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-sidebar-active/70">
            {/* The name holds the visible text (WCAG 2.5.3 label in name); the compact rail hides the text, not this. */}
            <span className="sr-only">Account menu: </span>
            <span className="relative flex shrink-0">
              <Avatar name={me.user.display_name} size={30} />
              <MyPresenceDot />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-white">{me.user.display_name}</div>
              <div className="truncate text-[11.5px] text-sidebar-muted">{view==="user" && me.user.extension ? "Ext "+me.user.extension : me.user.roles.map((r) => ROLE_LABEL[r]).join(", ")}</div>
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
            {LOCALES.filter((l) => l.id !== locale()).map((l) => <MenuItem key={l.id} icon={<Languages />} onSelect={() => setLocale(l.id)}><span lang={l.id}>{l.name}</span></MenuItem>)}
            <MenuSeparator />
            <SignOutItem />
          </MenuContent>
        </Menu>
      </div>
    </div>
  );

  return (
    <PhoneProvider key={me.user.id} me={me} tid={tid}>
    <CollabProvider me={me} tid={tid}>
    <ScreenProvider tid={tid} userId={me.user.id}>
    <OpenChatListener tid={tid} />
    <div className={cn("zc-shell flex h-dvh overflow-hidden", compact && "zc-compact")} data-workspace={view}>
      <aside className="zc-sidebar hidden w-[244px] shrink-0 lg:block">{sidebar}</aside>
      {mobileNav && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-950/50" onClick={() => setMobileNav(false)} />
          <aside className="absolute inset-y-0 left-0 w-[264px] animate-slide-up">{sidebar}</aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="zc-bar flex h-16 shrink-0 items-center gap-3 border-b border-border bg-card/80 px-4 backdrop-blur lg:px-6">
          <button className="rounded-md p-1.5 text-muted-fg hover:bg-muted lg:hidden" onClick={() => setMobileNav(true)} aria-label="Open navigation">
            {mobileNav ? <X className="h-5 w-5" /> : <MenuIcon className="h-5 w-5" />}
          </button>
          <button className="hidden rounded-lg p-2 text-muted-fg hover:bg-muted lg:block" aria-label={compact ? "Expand navigation" : "Collapse navigation"} onClick={() => {try{localStorage.setItem("zc.compact",compact?"0":"1")}catch{/* optional preference */}setCompact(!compact)}}>
            {compact ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}
          </button>
          <div className="hidden min-w-0 items-center gap-2 text-[13px] text-muted-fg sm:flex">
            <span className="hidden truncate xl:block">{view === "admin" ? "Admin settings" : current?.group ?? "Workspace"}</span>
            <ChevronRight className="hidden shrink-0 xl:block" size={14}/>
            <span className="truncate font-semibold text-fg">{current?.label ?? tenant?.name ?? "Account"}</span>
          </div>
          {/* A made-up demo company (migration 066, deploy/demo): labelled on every page, also on phones. */}
          {tenant?.demo && <span className="shrink-0"><DemoDataPill /></span>}
          <div className="studio-tools ml-auto flex items-center gap-2">
            {canAsk && !full && <button className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-primary/20 bg-primary/10 px-2.5 py-2 text-xs font-semibold text-primary hover:bg-primary/15" aria-label="Ask AI" aria-expanded={dock} onClick={()=>setDock(!dock)}><Sparkles size={16}/><span className="hidden sm:inline">Ask AI</span></button>}
            <button
              onClick={() => setPaletteOpen(true)}
              className="hidden h-9 w-72 items-center gap-2 rounded-lg border border-border bg-subtle px-3 text-[13px] text-muted-fg transition-colors hover:border-input md:flex"
            >
              <Search className="h-4 w-4" />
              {view === "admin" ? "Search settings" : "Search people, numbers or pages"}
              <span className="ml-auto flex gap-1"><Kbd>{navigator.platform.includes("Mac") ? "âŒ˜" : "Ctrl"}</Kbd><Kbd>K</Kbd></span>
            </button>
            <button onClick={() => setPaletteOpen(true)} className="rounded-md p-2 text-muted-fg hover:bg-muted md:hidden" aria-label="Search">
              <Search className="h-4 w-4" />
            </button>
            <ScreenRecordingButton />
            <PhoneDock tid={tid} />
            <StatusButton name={me.user.display_name} />
            <Tip label="Toggle theme" side="bottom">
              <button onClick={toggle} className="rounded-lg p-2 text-muted-fg hover:bg-muted hover:text-fg" aria-label="Toggle theme">
                <Sun className="hidden h-[18px] w-[18px] dark:block" />
                <Moon className="h-[18px] w-[18px] dark:hidden" />
              </button>
            </Tip>
          </div>
        </header>
        <div className="flex min-h-0 flex-1">
        <main className="zc-main min-w-0 min-h-0 flex-1 overflow-y-auto scroll-thin" hidden={full}>
          <Suspense fallback={<div className="flex h-64 items-center justify-center text-muted-fg"><span className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" /></div>}>
            {full?null:pilotDesk && tid ? <PilotDesk tid={tid} extension={me.user.extension} name={me.user.display_name}/> : denied ? <div className="p-8" role="status"><h1 className="text-xl font-semibold">{supervisorOnly?"Supervisor access required":"Settings access required"}</h1><p className="mt-2 text-muted-fg">Your role does not include this page. Choose another section from the menu.</p></div> : <Outlet />}
          </Suspense>
        </main>
        {canAsk&&tid&&(full||dock||visited)&&<div hidden={!full&&!dock} className={full?"zc-main min-w-0 min-h-0 flex-1 overflow-y-auto scroll-thin":"aa-dock"}><Suspense fallback={<div className="p-4">Opening assistantâ€¦</div>}><AssistantDock nav={nav} key={tid+me.user.id} tid={tid} company={tenant?.name??"Company"} page={section} docked={!full} onClose={()=>setDock(false)} onOpen={()=>setDock(window.innerWidth>=1180)}/></Suspense></div>}
        </div>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} me={me} tid={view === "user" ? tid : undefined} nav={sideNav} />
      <IncomingCallPopup />

      {tid && <><MeetingRinger tid={tid}/><WorkspaceMeeting key={tid}/></>}
    </div>
    </ScreenProvider>
    </CollabProvider>
    </PhoneProvider>
  );
}

/** Unread team chat messages next to the nav item (red when someone @mentioned you). */
function PhoneCount({tid,type}:{tid:string;type:"missed"|"voicemail"}) {
  const calls = useCallSummary(tid, type==="missed");
  const vm = useQuery({
    queryKey: ["voicemail",tid],
    queryFn: () => api<{new:number}>("/tenants/"+tid+"/me/voicemail"),
    enabled: type==="voicemail", retry:false, refetchInterval:30000,
  });
  const count = type==="missed" ? calls.data?.missed_new : vm.data?.new;
  return count ? <span className="ml-auto rounded-full bg-primary px-2 text-xs font-semibold text-white" aria-label={count+" new"}>{count}</span> : null;
}

function TeamBadge() {
  const c = useCollab();
  if (!c?.enabled || c.unread === 0) return null;
  return (
    <span className={cn("ml-auto min-w-[20px] rounded-full px-1.5 text-center text-[11px] font-semibold leading-[18px]", c.mentions > 0 ? "bg-danger text-white" : "bg-primary text-primary-fg")}>
      {c.unread > 99 ? "99+" : c.unread}
    </span>
  );
}

/** "N live" beside AI agents: AI calls in progress now (hidden when the voice agent does not answer). */
function AiLiveBadge({ tid }: { tid: string | undefined }) {
  const q = useAiAgentsLive(tid);
  const n = q.data?.live;
  if (n === null || n === undefined) return null;
  return (
    <span data-testid="ai-live-count" className="ml-auto whitespace-nowrap rounded-full bg-ai/20 px-1.5 text-[11px] font-semibold leading-[18px] text-white">
      {n} live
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
        <span className="block truncate text-[11.5px] text-sidebar-muted">{(publicPilot?"DS pilot":current?.sip_domain) ?? (isPlatform(me) ? `${me.tenants.length} tenants` : "")}</span>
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

const Meeting = lazy(()=>import("@/pages/MeetingPage").then(m=>({default:m.MeetingPage})));
function WorkspaceMeeting(){
  const [room,setRoom]=useState<string|null>(null);
  useEffect(()=>{
    function launch(e:Event) {
      const code=(e as CustomEvent<string>).detail;
      setRoom(current=>current||code);
    }
    window.addEventListener("zc:meeting",launch);
    return ()=>window.removeEventListener("zc:meeting",launch);
  },[]);
  if(!room)return null;
  return <Dialog.Root open>
    <Dialog.Portal>
      <Dialog.Content data-workspace-meeting="" aria-describedby={undefined} className="fixed inset-0 z-[70] overflow-auto bg-slate-950 text-white" onEscapeKeyDown={e=>e.preventDefault()}>
        <Dialog.Title className="sr-only">Video meeting</Dialog.Title>
        <Suspense fallback={<button type="button" className="m-5" onClick={()=>setRoom(null)}>Back to workspace</button>}>
          <Meeting roomCode={room} onClose={()=>setRoom(null)}/>
        </Suspense>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
