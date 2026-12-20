import { useState } from "react";
import { Languages } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Segment } from "@server/live/projection";

/**
 * Live translation on the agent desktop (build plan P2-10): each transcript line in the other side's language,
 * beneath the line, and a Translation switch in the transcript header (remembered on this computer).
 */

const KEY = "zc.agent.translation";

export function useShowTranslation() {
  const [show, setShow] = useState(() => { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } });
  const set = (v: boolean) => { setShow(v); try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* private mode */ } };
  return [show, set] as const;
}

/** The header control: a toggle when translations arrive, a note when there is no model to translate with. */
export function TranslationToggle({ state, show, onChange }: { state: string; show: boolean; onChange: (v: boolean) => void }) {
  if (state === "no_model") {
    return (
      <span data-testid="translation-note" className="inline-flex items-center gap-1 text-[11.5px] text-muted-fg">
        <Languages className="h-3.5 w-3.5" aria-hidden />Translation needs an AI model
      </span>
    );
  }
  if (state !== "on") return null;
  return (
    <button type="button" data-testid="translation-toggle" aria-pressed={show} onClick={() => onChange(!show)}
      className={cn("inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium hover:bg-muted",
        show ? "text-primary" : "text-muted-fg")}>
      <Languages className="h-3.5 w-3.5" aria-hidden />Translation {show ? "on" : "off"}
    </button>
  );
}

/** The translation under one transcript line (nothing when there is none or it is hidden). */
export function SegmentTranslation({ seg, show }: { seg: Segment; show: boolean }) {
  if (!show || !seg.translation) return null;
  return (
    <div data-testid="seg-translation" lang={seg.translation_lang || undefined} dir="auto"
      className="mt-1 border-t border-current pt-1 text-[12.5px] italic leading-relaxed [border-top-style:dashed]">
      {seg.translation}
    </div>
  );
}
