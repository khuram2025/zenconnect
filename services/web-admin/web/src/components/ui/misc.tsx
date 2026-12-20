import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { useState, type HTMLAttributes, type ReactNode, type TdHTMLAttributes, type ThHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

// -700 shades keep white initials at 4.5:1 or better (WCAG AA) on every tone.
const AVATAR_TONES = ["bg-indigo-700", "bg-sky-700", "bg-emerald-700", "bg-amber-700", "bg-rose-700", "bg-violet-700", "bg-teal-700", "bg-fuchsia-700"];

export function initials(name: string) {
  // Words that start with a letter or digit, so "Carol (Support)" gives "CS". Words that are
  // only digits (an extension, as in "Alice (1001)") are skipped unless nothing else is left.
  const words = name.trim().split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+/u, "")).filter(Boolean);
  const named = words.filter((w) => !/^\p{N}+\P{L}*$/u.test(w));
  const parts = named.length ? named : words;
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1]![0] : "")).toUpperCase() || "?";
}

export function Avatar({ name, size = 32, className }: { name: string; size?: number; className?: string }) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white", AVATAR_TONES[h % AVATAR_TONES.length], className)}
      style={{ width: size, height: size, fontSize: Math.max(10, size * 0.38) }}
      aria-hidden
    >
      {initials(name)}
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-md bg-muted", className)} />;
}

export function EmptyState({ icon, title, description, action, className }: { icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-14 text-center", className)}>
      {icon && <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-muted-fg [&>svg]:h-5 [&>svg]:w-5">{icon}</div>}
      <p className="text-[14px] font-semibold">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted-fg">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, description, actions, eyebrow }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <div className="zc-pagehead mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1 text-[12px] font-medium text-muted-fg">{eyebrow}</div>}
        <h1 className="text-[22px] font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-[13.5px] text-muted-fg">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn("inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-subtle px-1 font-sans text-[11px] font-medium text-muted-fg", className)}>{children}</kbd>;
}

export function Table({ className, ...p }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="overflow-x-auto scroll-thin">
      <table className={cn("w-full border-collapse text-left text-[13px]", className)} {...p} />
    </div>
  );
}
export const Th = ({ className, ...p }: ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn("whitespace-nowrap border-b border-border bg-subtle px-4 py-2.5 text-[11.5px] font-medium uppercase tracking-wide text-muted-fg first:pl-5 last:pr-5", className)} {...p} />
);
export const Td = ({ className, ...p }: TdHTMLAttributes<HTMLTableCellElement>) => (
  <td className={cn("border-b border-border px-4 py-3 align-middle first:pl-5 last:pr-5 [tr:last-child_&]:border-b-0", className)} {...p} />
);

export function CopyField({ label, value, mono = true, secret }: { label: string; value: string; mono?: boolean; secret?: boolean }) {
  const [done, setDone] = useState(false);
  const [show, setShow] = useState(false);
  const hidden = secret && !show;
  return (
    <div>
      <div className="mb-1 text-[12px] font-medium text-muted-fg">{label}</div>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2">
        <span className={cn("min-w-0 flex-1 truncate text-[13.5px]", mono && "font-mono", secret && "font-semibold tracking-wide")} aria-label={hidden ? `${label} (hidden)` : undefined}>
          {hidden ? "•".repeat(Math.min(value.length, 20)) : value}
        </span>
        {secret && (
          <button
            type="button"
            className="rounded-md p-1 text-muted-fg hover:bg-muted hover:text-fg"
            aria-label={show ? `Hide ${label}` : `Show ${label}`}
            aria-pressed={show}
            onClick={() => setShow((v) => !v)}
          >
            {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        )}
        <button
          type="button"
          className="rounded-md p-1 text-muted-fg hover:bg-muted hover:text-fg"
          aria-label={`Copy ${label}`}
          onClick={async () => {
            await navigator.clipboard?.writeText(value).catch(() => {});
            setDone(true);
            setTimeout(() => setDone(false), 1400);
          }}
        >
          {done ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );
}

export function Stat({ label, value, sub, icon, tone }: { label: string; value: ReactNode; sub?: ReactNode; icon?: ReactNode; tone?: "primary" | "success" | "warning" | "danger" | "info" }) {
  const toneCls = { primary: "bg-primary/10 text-primary", success: "bg-success/10 text-success", warning: "bg-warning/10 text-warning", danger: "bg-danger/10 text-danger", info: "bg-info/10 text-info" }[tone ?? "primary"];
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-card">
      <div className="flex items-center justify-between">
        <span className="text-[12.5px] font-medium text-muted-fg">{label}</span>
        {icon && <span className={cn("flex h-7 w-7 items-center justify-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", toneCls)}>{icon}</span>}
      </div>
      <div className="mt-2 text-[26px] font-semibold leading-none tracking-tight tabular">{value}</div>
      {sub && <div className="mt-1.5 text-[12px] text-muted-fg">{sub}</div>}
    </div>
  );
}
