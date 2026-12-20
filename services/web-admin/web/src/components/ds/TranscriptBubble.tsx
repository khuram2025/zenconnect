import { Bot, Languages } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * One turn in a live or saved transcript (deck: bilingual call with the AI agent). Customer turns
 * sit left, agent and AI turns right. Arabic (or any right-to-left language) is set right-to-left
 * in its own font; a translation, when present, sits under the original in the reader's language.
 */
export type Speaker = "customer" | "agent" | "ai" | "system";
const RTL = new Set(["ar", "he", "fa", "ur"]);

export function TranscriptBubble({ speaker, who, text, lang = "en", translation, time, children, className }: {
  speaker: Speaker; who?: string; text: string; lang?: string; translation?: string; time?: string; children?: ReactNode; className?: string;
}) {
  const rtl = RTL.has(lang.split("-")[0]!);
  if (speaker === "system") {
    return <div className={cn("self-center text-center text-[11px] text-muted-fg", className)}>{text}</div>;
  }
  const mine = speaker !== "customer";
  return (
    <div className={cn("flex max-w-[86%] flex-col gap-0.5", mine ? "items-end self-end" : "items-start self-start", className)}>
      <div className="flex items-center gap-1.5 px-1 text-[10.5px] font-semibold text-muted-fg">
        {speaker === "ai" && <Bot className="h-3 w-3 text-ai" aria-hidden />}
        <span>{who ?? (speaker === "customer" ? "Customer" : speaker === "ai" ? "AI agent" : "Agent")}</span>
        {time && <span className="font-normal tabular">{time}</span>}
      </div>
      <div className={cn("rounded-2xl px-3 py-2 text-[12.5px] leading-relaxed",
        speaker === "customer" && "rounded-bl-md bg-muted text-fg",
        speaker === "agent" && "rounded-br-md bg-primary/10 text-fg",
        speaker === "ai" && "rounded-br-md bg-ai/10 text-fg")}>
        <p lang={lang} dir={rtl ? "rtl" : "ltr"} className={cn(rtl && "lang-ar text-right text-[13.5px]")}>{text}</p>
        {translation && (
          <p className="mt-1 flex items-start gap-1 border-t border-fg/10 pt-1 text-[11.5px] text-fg" lang="en" dir="ltr">
            <Languages className="mt-0.5 h-3 w-3 shrink-0 text-muted-fg" aria-hidden /><span><span className="sr-only">Translation: </span>{translation}</span>
          </p>
        )}
        {children}
      </div>
    </div>
  );
}
