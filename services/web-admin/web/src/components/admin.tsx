import type { ReactNode } from "react";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/misc";

/** Field error from a problem+json response, for <Field error=...>. */
export const fe = (e: unknown, f: string) => (e instanceof ApiError ? e.fieldError(f) : undefined);

export function ConfirmDelete({ open, title, description, onCancel, onConfirm, busy, action = "Delete" }: {
  open: boolean; title: string; description: string; onCancel: () => void; onConfirm: () => void; busy: boolean; action?: string;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onCancel()}
      title={title}
      description={description}
      footer={<><Button variant="secondary" onClick={onCancel}>Cancel</Button><Button variant="danger" loading={busy} onClick={onConfirm}>{action}</Button></>}
    />
  );
}

export function TableCard({ loading, empty, children, toolbar }: { loading: boolean; empty: ReactNode; children: ReactNode; toolbar?: ReactNode }) {
  return (
    <Card>
      {toolbar && <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">{toolbar}</div>}
      {loading ? <div className="space-y-2 p-5">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div> : empty ?? children}
    </Card>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (t: T) => void; tabs: Array<{ id: T; label: ReactNode }> }) {
  return (
    <div className="mb-4 inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-muted p-1" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button" role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={cn("inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-[13px] font-medium transition-colors", value === t.id ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
