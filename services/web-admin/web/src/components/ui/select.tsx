import * as S from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Select({ value, onValueChange, options, placeholder, className, id, disabled, label }: {
  value: string;
  onValueChange: (v: string) => void;
  options: Array<{ value: string; label: ReactNode }>;
  placeholder?: string;
  className?: string;
  id?: string;
  disabled?: boolean;
  /** Name for screen readers where no <label> points at the field. */
  label?: string;
}) {
  return (
    <S.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <S.Trigger id={id} aria-label={label} className={cn("flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-[13.5px] shadow-sm focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-60", className)}>
        <S.Value placeholder={<span className="text-muted-fg">{placeholder}</span>} />
        <S.Icon><ChevronDown className="h-4 w-4 text-muted-fg" /></S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content position="popper" sideOffset={6} className="z-[60] max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-xl border border-border bg-card shadow-pop animate-slide-up">
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item key={o.value} value={o.value} className="relative flex cursor-pointer select-none items-center rounded-lg py-1.5 pl-8 pr-3 text-[13px] outline-none data-[highlighted]:bg-muted">
                <S.ItemIndicator className="absolute left-2.5"><Check className="h-3.5 w-3.5 text-primary" /></S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
