import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Segmented control (deck: "Today | 7 days | 30 days", "All | Voice | Chat"). A radio group:
 * one tab stop, arrow keys move and select, Home/End jump. Use for 2-5 mutually exclusive views
 * of the same content; use tabs when the panels differ.
 */
export interface Segment<T extends string> { value: T; label: ReactNode; title?: string }

export function SegmentedControl<T extends string>({ value, onChange, options, label, size = "md", className }: {
  value: T; onChange: (v: T) => void; options: Array<Segment<T>>; label: string; size?: "sm" | "md"; className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  const move = (to: number) => {
    const n = (to + options.length) % options.length;
    onChange(options[n]!.value);
    refs.current[n]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={cn("inline-flex rounded-lg bg-muted p-0.5", className)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); move(idx + 1); }
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); move(idx - 1); }
        else if (e.key === "Home") { e.preventDefault(); move(0); }
        else if (e.key === "End") { e.preventDefault(); move(options.length - 1); }
      }}>
      {options.map((o, i) => {
        const on = i === idx;
        return (
          <button key={o.value} ref={(el) => { refs.current[i] = el; }} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1}
            title={o.title} onClick={() => onChange(o.value)}
            className={cn("whitespace-nowrap rounded-md font-medium transition-colors",
              size === "sm" ? "px-2 py-0.5 text-[11.5px]" : "px-2.5 py-1 text-[12px]",
              on ? "bg-card text-fg shadow-[var(--shadow-segment)]" : "text-muted-fg hover:text-fg")}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
