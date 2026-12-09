import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import * as D from "@radix-ui/react-dialog";
import { NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import { ArrowLeft, Building2, Check, ChevronDown, ChevronsUpDown, Keyboard, LogOut, Menu as MenuIcon, Moon, Search, Settings, Sun, UserCog, X } from "lucide-react";
import { Logo } from "@/components/Logo";
import { Avatar, Kbd } from "@/components/ui/misc";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { Dialog } from "@/components/ui/dialog";
import { CommandPalette } from "./CommandPalette";
import { IncomingCallPopup, PhoneDock } from "@/components/phone/PhoneDock";
import { MeetingRinger } from "@/components/meet/MeetingRinger";
import { VideoCallWindow } from "@/components/phone/VideoCall";
import { PhoneProvider } from "@/lib/phone";
import { CollabProvider, useCollab, usePresence } from "@/lib/collab";
import { PresenceDot, StatusButton } from "@/components/collab/presence";
import { cn } from "@/lib/cn";
import { isAppliance, isPlatform, useSignOut, tenantPath, findTenant } from "@/lib/session";
import { canAdmin, isAdminPath, useViewMode, userHome } from "@/lib/view";
import { useTheme } from "@/lib/theme";
import { ROLE_LABEL, type Me } from "@/lib/types";
import { currentItem, grouped, navFor, sidebarFor, type NavItem } from "./nav";

export type { NavItem } from "./nav";
export { navFor } from "./nav";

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
  const sideNav = useMemo(() => sidebarFor(nav, view), [nav, view]);
  const groups = useMemo(() => grouped(sideNav), [sideNav]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const [collapsed, toggleGroup] = useCollapsedGroups(me.user.id);
  const loc = useLocation();
  const navigate = useNavigate();
  const { toggle } = useTheme();
  const current = currentItem(nav, loc.pathname);
  const mainRef = useRef<HTMLElement>(null);
  const [announce, setAnnounce] = useState("");
  const firstPage = useRef(true);
  const openNavRef = useRef<HTMLButtonElement>(null);
  /** Set when a page was picked in the mobile menu, so focus goes to the page, not back to the menu button. */
  const pickedInMenu = useRef(false);

  useEffect(() => {
    if (mobileNav) pickedInMenu.current = true;
    setMobileNav(false);
  }, [loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  // Every page gets its own browser tab title (WCAG 2.4.2), and screen readers hear which page opened.
  // After a page change from the menu, focus moves to the page itself so keyboard users start there.
  useEffect(() => {
    const page = current?.label ?? (loc.pathname === "/account" ? "Account" : null);
    document.title = [page, tenant?.name, "ZenConnect"].filter(Boolean).join(" · ");
    if (firstPage.current) {
      firstPage.current = false;
      return;
    }
    setAnnounce(page ? `${page} page` : "Page changed");
    const a = document.activeElement;
    if (!a || a === document.body || a.closest("[data-nav-root]")) mainRef.current?.focus({ preventScroll: true });
  }, [loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opening an admin page (a link, a bookmark, search) shows the admin menu with it. This runs
  // only when the page changes, so "Exit admin settings" is not undone before it navigates.
  useEffect(() => {
    if (admin && isAdminPath(loc.pathname)) setView("admin");
  }, [loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  const switchView = (to: "user" | "admin") => {
    if (to === "admin") navigate(tid ? tenantPath(tid, "overview") : isAppliance(me) ? "/platform/admins" : "/platform/tenants");
    else if (tid) navigate(userHome(me, tid));
    setView(to);
  };

  // ⌘K / Ctrl+K palette, "?" for the shortcut list, and "G then X" navigation shortcuts.
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable || el.getAttribute("role") === "combobox";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?") {
        e.preventDefault();
        setKeysOpen(true);
        return;
      }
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

  const roleText = me.user.roles.map((r) => ROLE_LABEL[r]).join(", ");
  const sidebar = (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-fg" data-nav-root>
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
      <nav className="flex-1 space-y-3 overflow-y-auto px-3 py-3 scroll-thin" aria-label="Main">
        {groups.map(({ group, items }) => {
          const id = `nav-${group.toLowerCase().replace(/[^a-z]+/g, "-")}`;
          // The group of the page being shown always stays open, so the current page is never hidden.
          const hasCurrent = items.some((n) => n === current);
          const open = hasCurrent || !collapsed.has(group);
          return (
            <div key={group}>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={id}
                disabled={hasCurrent}
                onClick={() => toggleGroup(group)}
                className="group flex w-full items-center gap-1 rounded-md px-2.5 py-1 text-left text-[11px] font-medium uppercase tracking-[0.08em] text-sidebar-muted/80 hover:text-sidebar-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:text-sidebar-muted/80"
              >
                <span className="flex-1">{group}</span>
                {!hasCurrent && <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", !open && "-rotate-90")} aria-hidden />}
              </button>
              <ul id={id} hidden={!open} className="mt-1 space-y-0.5">
                {items.map((n) => (
                  <li key={n.to}>
                    <NavLink
                      to={n.to}
                      title={n.hint}
                      className={({ isActive }) =>
                        cn(
                          "group flex items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-[13.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          isActive ? "bg-sidebar-active text-white shadow-[inset_2px_0_0_hsl(var(--primary))]" : "text-sidebar-muted hover:bg-sidebar-active/60 hover:text-sidebar-fg",
                        )
                      }
                    >
                      <n.icon className="h-[17px] w-[17px] shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{n.label}</span>
                      {n.badge === "team" && <TeamBadge />}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </nav>
      <div className="border-t border-white/5 p-3">
        <Menu>
          <MenuTrigger className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-sidebar-active/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="relative flex shrink-0">
              <Avatar name={me.user.display_name} size={30} />
              <MyPresenceDot />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-white">{me.user.display_name}</div>
              <div className="truncate text-[11.5px] text-sidebar-muted" data-testid="role-label">{roleText}</div>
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
            <MenuItem icon={<Keyboard />} onSelect={() => setKeysOpen(true)}>Keyboard shortcuts</MenuItem>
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
    <a
      href="#main"
      onClick={(e) => {
        e.preventDefault();
        mainRef.current?.focus();
      }}
      className="sr-only z-[60] rounded-lg bg-primary px-4 py-2 text-[13px] font-semibold text-primary-fg focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
    >
      Skip to main content
    </a>
    <div className="flex h-screen overflow-hidden">
      <aside className="hidden w-[248px] shrink-0 lg:block" aria-label="Sidebar">{sidebar}</aside>
      <D.Root open={mobileNav} onOpenChange={setMobileNav}>
        <D.Portal>
          <D.Overlay className="fixed inset-0 z-40 bg-slate-950/50 lg:hidden" />
          <D.Content
            className="fixed inset-y-0 left-0 z-40 w-[280px] max-w-[85vw] animate-slide-up focus:outline-none lg:hidden"
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              // The menu button sits outside the dialog, so return focus by hand: to the page that was
              // picked, or to the button when the menu was dismissed.
              e.preventDefault();
              (pickedInMenu.current ? mainRef.current : openNavRef.current)?.focus();
              pickedInMenu.current = false;
            }}
          >
            <D.Title className="sr-only">Navigation</D.Title>
            {sidebar}
            <D.Close className="absolute right-2 top-3 rounded-md p-2 text-sidebar-muted hover:bg-sidebar-active hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="Close navigation">
              <X className="h-5 w-5" />
            </D.Close>
          </D.Content>
        </D.Portal>
      </D.Root>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-card/80 px-3 backdrop-blur sm:px-4 lg:px-6">
          <button ref={openNavRef} className="rounded-md p-2 text-muted-fg hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden" onClick={() => setMobileNav(true)} aria-label="Open navigation" aria-expanded={mobileNav} data-testid="open-nav">
            <MenuIcon className="h-5 w-5" />
          </button>
          <nav aria-label="Breadcrumb" className="min-w-0 truncate text-[13px] text-muted-fg" data-testid="breadcrumb">
            <ol className="flex min-w-0 items-center gap-1.5">
              <li className="hidden truncate sm:block">
                {tenant ? <span className="font-medium text-fg">{tenant.name}</span> : <span className="font-medium text-fg">{isAppliance(me) ? "System" : "Platform"}</span>}
              </li>
              {current && (
                <>
                  <li aria-hidden className="hidden text-muted-fg/60 sm:block">/</li>
                  <li className="hidden truncate md:block">{current.group}</li>
                  <li aria-hidden className="hidden text-muted-fg/60 md:block">/</li>
                  <li className="truncate font-medium text-fg" aria-current="page">{current.label}</li>
                </>
              )}
            </ol>
          </nav>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
            <button
              onClick={() => setPaletteOpen(true)}
              className="hidden h-9 w-64 items-center gap-2 rounded-lg border border-border bg-subtle px-3 text-[13px] text-muted-fg transition-colors hover:border-input focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:flex"
            >
              <Search className="h-4 w-4" />
              Search or jump to…
              <span className="ml-auto flex gap-1"><Kbd>⌘</Kbd><Kbd>K</Kbd></span>
            </button>
            <button onClick={() => setPaletteOpen(true)} className="rounded-md p-2 text-muted-fg hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:hidden" aria-label="Search or jump to a page">
              <Search className="h-4 w-4" />
            </button>
            <StatusButton name={me.user.display_name} />
            <PhoneDock tid={tid} />
            <Tip label="Toggle theme" side="bottom">
              <button onClick={toggle} className="hidden rounded-lg p-2 text-muted-fg hover:bg-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:block" aria-label="Toggle theme">
                <Sun className="hidden h-[18px] w-[18px] dark:block" />
                <Moon className="h-[18px] w-[18px] dark:hidden" />
              </button>
            </Tip>
          </div>
        </header>
        <main id="main" ref={mainRef} tabIndex={-1} aria-label={current?.label ?? "Page"} className="min-h-0 flex-1 overflow-y-auto scroll-thin focus:outline-none">
          <Suspense fallback={<div className="flex h-64 items-center justify-center text-muted-fg" role="status"><span className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" /><span className="sr-only">Loading page</span></div>}>
            <Outlet />
          </Suspense>
        </main>
        <div className="sr-only" role="status" aria-live="polite" data-testid="route-announcer">{announce}</div>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} me={me} nav={nav} />
      <ShortcutsDialog open={keysOpen} onOpenChange={setKeysOpen} nav={nav} />
      <IncomingCallPopup />
      <VideoCallWindow tid={tid} />
      {tid && <MeetingRinger tid={tid} />}
    </div>
    </CollabProvider>
    </PhoneProvider>
  );
}

/** Sidebar groups a person folded away, remembered per account in this browser. */
function useCollapsedGroups(userId: string): [Set<string>, (g: string) => void] {
  const key = `zc.nav.collapsed.${userId}`;
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (g: string) =>
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        /* storage blocked: folding still works on this page */
      }
      return next;
    });
  return [set, toggle];
}

/** "?" lists every keyboard shortcut the person can use, with what each page is for. */
function ShortcutsDialog({ open, onOpenChange, nav }: { open: boolean; onOpenChange: (v: boolean) => void; nav: NavItem[] }) {
  const withKeys = nav.filter((n) => n.shortcut);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Keyboard shortcuts" description="Press G, then the letter, to jump to a page. Shortcuts are off while you type in a field." wide>
      <dl className="grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-2">
        <div className="flex items-center justify-between gap-3 py-1"><dt>Search or jump to a page</dt><dd className="flex gap-1"><Kbd>Ctrl</Kbd><Kbd>K</Kbd></dd></div>
        <div className="flex items-center justify-between gap-3 py-1"><dt>This list</dt><dd><Kbd>?</Kbd></dd></div>
        {withKeys.map((n) => (
          <div key={n.to} className="flex items-center justify-between gap-3 py-1">
            <dt className="min-w-0 truncate">{n.label}</dt>
            <dd className="flex shrink-0 gap-1">{n.shortcut!.split(" ").map((k) => <Kbd key={k}>{k}</Kbd>)}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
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
