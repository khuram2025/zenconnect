import { Command } from "cmdk";
import * as D from "@radix-ui/react-dialog";
import { useNavigate } from "react-router-dom";
import { Building2, CornerDownLeft, LogOut, Moon, Search } from "lucide-react";
import type { Me } from "@/lib/types";
import type { NavItem } from "./nav";
import { Kbd } from "@/components/ui/misc";
import { useSignOut, tenantPath } from "@/lib/session";
import { useTheme } from "@/lib/theme";

const item = "flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-[13.5px] text-fg data-[selected=true]:bg-muted";

export function CommandPalette({ open, onOpenChange, me, nav }: { open: boolean; onOpenChange: (v: boolean) => void; me: Me; nav: NavItem[] }) {
  const navigate = useNavigate();
  const signOut = useSignOut();
  const { toggle } = useTheme();
  const go = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-slate-950/40 backdrop-blur-[2px] animate-fade-in" />
        <D.Content className="fixed left-1/2 top-[14vh] z-50 w-[calc(100vw-32px)] max-w-xl -translate-x-1/2 overflow-hidden rounded-2xl border border-border bg-card shadow-pop animate-slide-up">
          <D.Title className="sr-only">Command palette</D.Title>
          <D.Description className="sr-only">Search pages, tenants and actions</D.Description>
          <Command loop>
            <div className="flex items-center gap-2.5 border-b border-border px-4">
              <Search className="h-4 w-4 text-muted-fg" />
              <Command.Input autoFocus placeholder="Search pages, tenants and actions…" className="h-12 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-fg" />
              <Kbd>Esc</Kbd>
            </div>
            <Command.List className="max-h-[360px] overflow-y-auto p-2 scroll-thin">
              <Command.Empty className="px-3 py-8 text-center text-[13px] text-muted-fg">Nothing found.</Command.Empty>
              <Command.Group heading="Go to" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11.5px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-fg">
                {nav.map((n) => (
                  <Command.Item key={n.to} value={`${n.label} ${n.group} ${n.hint ?? ""}`} onSelect={() => go(() => navigate(n.to))} className={item}>
                    <n.icon className="h-4 w-4 text-muted-fg" />
                    {n.label}
                    {n.shortcut && <span className="ml-auto flex gap-1">{n.shortcut.split(" ").map((k) => <Kbd key={k}>{k}</Kbd>)}</span>}
                  </Command.Item>
                ))}
              </Command.Group>
              {me.tenants.length > 1 && (
                <Command.Group heading="Tenants" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11.5px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-fg">
                  {me.tenants.map((t) => (
                    <Command.Item key={t.id} value={`tenant ${t.name} ${t.slug} ${t.sip_domain ?? ""}`} onSelect={() => go(() => navigate(tenantPath(t, `overview`)))} className={item}>
                      <Building2 className="h-4 w-4 text-muted-fg" />
                      {t.name}
                      <span className="ml-auto font-mono text-[12px] text-muted-fg">{t.sip_domain}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading="Actions" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11.5px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-fg">
                <Command.Item value="toggle dark mode theme" onSelect={() => go(toggle)} className={item}>
                  <Moon className="h-4 w-4 text-muted-fg" /> Toggle dark mode
                </Command.Item>
                <Command.Item value="sign out log out" onSelect={() => go(signOut)} className={item}>
                  <LogOut className="h-4 w-4 text-muted-fg" /> Sign out
                </Command.Item>
              </Command.Group>
            </Command.List>
            <div className="flex items-center gap-3 border-t border-border bg-subtle px-4 py-2 text-[11.5px] text-muted-fg">
              <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> move</span>
              <span className="flex items-center gap-1"><Kbd><CornerDownLeft className="h-3 w-3" /></Kbd> open</span>
            </div>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
