import * as T from "@radix-ui/react-tooltip";
import type { ReactNode } from "react";

export const TooltipProvider = T.Provider;
export function Tip({ label, children, side = "top" }: { label: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <T.Root delayDuration={250}>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content side={side} sideOffset={6} className="z-[70] rounded-md bg-slate-900 px-2 py-1 text-[12px] font-medium text-white shadow-pop animate-fade-in dark:bg-slate-700">
          {label}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}
