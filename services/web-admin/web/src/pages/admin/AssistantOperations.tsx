import { useState, Suspense, lazy } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { Trunk } from "@/lib/lines";
import { api } from "@/lib/api";
import { svc } from "@/lib/svc";
import { tenantPath } from "@/lib/session";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ChevronRight, Cable, Workflow, Search } from "lucide-react";
const Connection = lazy(async () => {
  const { TrunkDialog, useDialing } = await import("./TrunksPage");
  return {
    default: function ConnectionForm({
      tid,
      trunk,
      onClose,
    }: {
      tid: string;
      trunk?: Trunk;
      onClose: () => void;
    }) {
      const dialing = useDialing(tid);
      return <TrunkDialog tid={tid} dialing={dialing.data} trunk={trunk} onClose={onClose} />;
    },
  };
});
export type Destination = { to: string; label: string; group?: string };
export default function AssistantOperations({
  tid,
  nav,
  close,
  onOpen,
  send,
  initial,
}: {
  tid: string;
  nav: Destination[];
  close: () => void;
  onOpen?: () => void;
  send: (m: string) => void;
  initial: string;
}) {
  const [search, set] = useState(initial);
  const [editing, edit] = useState<Trunk | null>();
  const trunks = useQuery({
    queryKey: ["trunks", tid],
    queryFn: () => api<{ items: Trunk[] }>("/tenants/" + tid + "/trunks"),
  });
  const flows = useQuery({
    queryKey: ["ivr", tid, "flows"],
    queryFn: () =>
      svc<{ items: { id: string; name: string; latest_version: number; published_version?: number }[] }>(
        "ivr-studio",
        "tenants/" + tid + "/ivr/flows?limit=200",
      ),
  });
  const matches = (s: string) => s.toLowerCase().includes(search.trim().toLowerCase());
  const go = () => {
    close();
    onOpen?.();
  };
  const ask = (m: string) => {
    close();
    send(m);
  };
  const link =
    "flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-left text-sm hover:bg-muted";
  if (editing !== undefined)
    return (
      <Suspense fallback={<div role="status">Opening carrier settings…</div>}>
        <Connection tid={tid} trunk={editing ?? undefined} onClose={close} />
      </Suspense>
    );
  const items = nav.filter(
    (n) => !n.to.startsWith("/platform") && n.label !== "Admin assistant" && matches(n.label + " " + n.group),
  );
  return (
    <Dialog
      open
      wide
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title="Manage company"
      description="Run a check in chat, edit a SIP connection or open the full tools beside your conversation."
    >
      <div className="flex items-center gap-2">
        <Search size={18} />
        <Input
          aria-label="Search company controls"
          autoFocus
          value={search}
          onChange={(e) => set(e.target.value)}
          placeholder="Find a tool, IVR or carrier"
        />
      </div>
      <section className="mt-5 space-y-2">
        <div className="flex items-center gap-2">
          <Cable size={17} />
          <strong>SIP trunks</strong>
          <Button className="ml-auto" size="sm" variant="secondary" onClick={() => edit(null)}>
            Add SIP trunk
          </Button>
        </div>
        <p className="text-xs text-muted-fg">
          Enter carrier credentials only in the secure form. New connections start disabled.
        </p>
        {trunks.isError && <p role="alert">Unable to load trunks.</p>}
        {trunks.data?.items
          .filter((t) => matches("SIP trunk " + t.name))
          .map((t) => (
            <button className={link + " w-full"} key={t.id} onClick={() => edit(t)}>
              <span>
                {t.name} · {t.enabled ? "Enabled" : "Disabled"}
              </span>
              <b>Edit connection</b>
            </button>
          ))}
      </section>
      <section className="mt-6 space-y-2">
        <div className="flex items-center gap-2">
          <Workflow size={17} />
          <strong>IVR studio</strong>
          <Link className="ml-auto text-sm text-primary" onClick={go} to={tenantPath(tid, "ivr")}>
            All flows →
          </Link>
        </div>
        {flows.isError && <p role="alert">Unable to load IVRs.</p>}
        {flows.data?.items
          .filter((t) => matches("IVR " + t.name))
          .map((t) => (
            <div key={t.id} className="flex flex-wrap items-center gap-2 border-b border-border py-2 text-sm">
              <span className="mr-auto">
                {t.name} · v{t.latest_version}
              </span>
              <Button variant="secondary" size="sm" onClick={() => ask("Show IVR " + t.name + " steps")}>
                Steps
              </Button>
              <Button variant="secondary" size="sm" onClick={() => ask("Test IVR " + t.name)}>
                Run tests
              </Button>
              <Link
                onClick={go}
                className="px-2 font-medium text-primary"
                to={tenantPath(tid, "ivr/" + t.id)}
              >
                Edit flow →
              </Link>
            </div>
          ))}
      </section>
      {[...new Set(items.map((n) => n.group))].map((group) => (
        <section className="mt-6" key={group ?? "other"}>
          <h3 className="mb-2 font-semibold">{group ?? "Other tools"}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {items
              .filter((n) => n.group === group)
              .map((n) => (
                <Link key={n.to + n.label} className={link} onClick={go} to={n.to}>
                  {n.label}
                  <ChevronRight size={14} />
                </Link>
              ))}
          </div>
        </section>
      ))}
    </Dialog>
  );
}
