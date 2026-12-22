import { Languages } from "lucide-react";
import { cn } from "@/lib/cn";
import { locale, LOCALES, setLocale } from "@/i18n";

/** Picks the console's language for this browser. Each language is written in its own words, so anyone can find theirs. */
export function LanguageChoice({ className }: { className?: string }) {
  const now = locale();
  return (
    <div role="group" aria-label="Language" className={cn("inline-flex items-center gap-1 rounded-lg border border-border bg-subtle p-1", className)}>
      <Languages className="mx-1.5 h-4 w-4 text-muted-fg" aria-hidden />
      {LOCALES.map((l) => (
        <button
          key={l.id} type="button" lang={l.id} aria-pressed={l.id === now} data-testid={`language-${l.id}`}
          onClick={() => l.id !== now && setLocale(l.id)}
          className={cn("rounded-md px-3 py-1.5 text-[13px] font-medium", l.id === now ? "bg-card text-fg shadow-card" : "text-muted-fg hover:text-fg")}
        >
          {l.name}
        </button>
      ))}
    </div>
  );
}
