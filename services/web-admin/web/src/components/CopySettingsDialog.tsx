import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Search } from "lucide-react";
import { errorText, post } from "@/lib/api";
import type { Extension } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";

/** Sections of routes/extension-settings.ts COPY_SECTIONS. */
const SECTIONS = [
  { id: "call_handling", label: "Call handling", hint: "Ring time, call waiting and forwarding per status" },
  { id: "voicemail", label: "Voicemail options", hint: "On or off, e-mail mode, play caller number" },
  { id: "office_hours", label: "Office hours", hint: "Hours to follow, status outside them, outbound block" },
  { id: "options", label: "Options", hint: "Apps, external calls, missed-call e-mail, directory" },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

/**
 * Copy this extension's settings to other extensions. Status, voicemail PIN and greetings are
 * personal and are never copied. All chosen extensions are saved, or none if one cannot take them.
 */
export function CopySettingsDialog({ tid, fromId, fromLabel, extensions, open, onClose }: {
  tid: string;
  fromId: string;
  fromLabel: string;
  extensions: Extension[];
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [sections, setSections] = useState<Set<SectionId>>(new Set(["call_handling", "voicemail"]));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return extensions
      .filter((e) => e.id !== fromId)
      .filter((e) => !s || e.extension.includes(s) || (e.user_name ?? e.display_name ?? "").toLowerCase().includes(s))
      .sort((a, b) => a.extension.localeCompare(b.extension, undefined, { numeric: true }));
  }, [extensions, fromId, q]);

  const toggle = <T,>(set: Set<T>, v: T) => {
    const n = new Set(set);
    if (n.has(v)) n.delete(v); else n.add(v);
    return n;
  };
  const allShown = list.length > 0 && list.every((e) => picked.has(e.id));

  function close() {
    setPicked(new Set()); setQ(""); setProblem(null);
    onClose();
  }

  async function copy() {
    setBusy(true);
    setProblem(null);
    try {
      const r = await post<{ copied: unknown[] }>(`/tenants/${tid}/extensions/${fromId}/settings/copy`, { to: [...picked], sections: [...sections] });
      for (const id of picked) qc.invalidateQueries({ queryKey: ["ext-settings", tid, id] });
      toast.success(`Copied to ${r.copied.length} extension${r.copied.length === 1 ? "" : "s"}`);
      close();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && close()}
      title={`Copy settings from ${fromLabel}`}
      description="Status, voicemail PIN and greetings stay personal and are not copied. If one extension can't take the settings, nothing is changed."
      wide
      footer={
        <>
          <Button variant="secondary" onClick={close}>Cancel</Button>
          <Button loading={busy} disabled={!picked.size || !sections.size} onClick={copy}>
            Copy to {picked.size || ""} extension{picked.size === 1 ? "" : "s"}
          </Button>
        </>
      }
    >
      <div className="grid gap-5 md:grid-cols-[1fr_1.2fr]">
        <div className="space-y-3">
          <p className="text-[12.5px] font-medium uppercase tracking-wide text-muted-fg">What to copy</p>
          {SECTIONS.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 hover:bg-muted/50">
              <Switch checked={sections.has(s.id)} onCheckedChange={() => setSections((x) => toggle(x, s.id))} />
              <span>
                <span className="block text-sm font-medium">{s.label}</span>
                <span className="block text-[12.5px] text-muted-fg">{s.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-[12.5px] font-medium uppercase tracking-wide text-muted-fg">Copy to</p>
            <button type="button" className="text-[12.5px] text-primary hover:underline" disabled={!list.length}
              onClick={() => setPicked((p) => { const n = new Set(p); for (const e of list) allShown ? n.delete(e.id) : n.add(e.id); return n; })}>
              {allShown ? "Clear shown" : "Select shown"}
            </button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input className="pl-9" placeholder="Search extension or name" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="max-h-72 overflow-auto rounded-lg border border-border">
            {list.length === 0 && <p className="p-4 text-sm text-muted-fg">No other extensions.</p>}
            {list.map((e) => (
              <label key={e.id} className={cn("flex cursor-pointer items-center gap-3 border-b border-border px-3 py-2 last:border-0 hover:bg-muted/50", picked.has(e.id) && "bg-primary/5")}>
                <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.has(e.id)} onChange={() => setPicked((p) => toggle(p, e.id))} />
                <span className="w-14 font-mono text-sm tabular-nums">{e.extension}</span>
                <span className="truncate text-sm">{e.user_name ?? e.display_name ?? ""}</span>
              </label>
            ))}
          </div>
          {problem && <p className="text-[13px] text-danger">{problem}</p>}
        </div>
      </div>
    </Dialog>
  );
}
