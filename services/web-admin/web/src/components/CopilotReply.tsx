import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { BookOpen, Check, Copy, MessageSquareText, RefreshCw, ThumbsDown, ThumbsUp } from "lucide-react";
import { svc } from "@/lib/svc";
import { ApiError, errorText } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
import type { DetectedChip, Suggestion } from "@server/live/projection";

/**
 * The copilot's suggested reply on the agent desktop (build plan P2-09): the newest reply in the customer's language
 * with the English line beneath, the knowledge articles it came from, Use reply (copies it and tells conv-intel),
 * Rephrase (another wording) and useful / not useful, plus the "Detected so far" chips of the call.
 */

const LANG_NAME: Record<string, string> = { en: "English", ar: "Arabic", fr: "French", ur: "Urdu", hi: "Hindi" };
const langName = (l?: string) => (l ? LANG_NAME[l] ?? l.toUpperCase() : "");

/** conv-intel's stored suggestion (rephrase answer) as a live-stream suggestion. */
interface StoredSuggestion {
  id: string; kind: string; source?: string; title: string; text: string; created_at?: string;
  language?: string; english?: string; rephrase_of?: string; citations?: Array<{ article_id: string; title: string }>;
}
export const fromStored = (g: StoredSuggestion): Suggestion => ({
  id: g.id, at: Date.parse(g.created_at ?? "") || Date.now(), kind: g.kind, title: g.title, text: g.text,
  source: g.source, language: g.language, english: g.english || undefined, rephrase_of: g.rephrase_of || undefined,
  citations: g.citations?.length ? g.citations : undefined,
});

/** A P2-09 reply: kind reply with the customer's language (older model replies have none and stay in the tips list). */
export const isLanguageReply = (s: Suggestion) => s.kind === "reply" && !!s.language;

/** Loads the call's chips (and its live translation state, P2-10) from conv-intel once; the live stream keeps the
 * chips current. translation: "on", "no_model" (only the offline model), "off" (company switch) or "" (not yet). */
export function useDetected(tid: string, callId: string | undefined, enabled: boolean) {
  const [chips, setChips] = useState<DetectedChip[]>([]);
  const [translation, setTranslation] = useState("");
  useEffect(() => {
    setChips([]);
    setTranslation("");
    if (!callId || !enabled) return;
    let gone = false;
    const load = () => svc<{ chips: DetectedChip[]; translation?: string }>("conv-intel", `tenants/${tid}/conversations/${callId}/detected`)
      .then((d) => {
        if (gone) return;
        if (Array.isArray(d.chips)) setChips((now) => (now.length ? now : d.chips));
        setTranslation(d.translation ?? "");
        return d.translation ?? "";
      })
      .catch(() => "");
    // The state is known once the first line was tried: ask again a few times while it is still unknown.
    let tries = 0;
    const again = async () => { if ((await load()) === "" && !gone && ++tries < 6) timer = setTimeout(again, 5000); };
    let timer = setTimeout(again, 0);
    return () => { gone = true; clearTimeout(timer); };
  }, [tid, callId, enabled]);
  return [chips, setChips, translation] as const;
}

const chipTone = (c: DetectedChip): "neutral" | "info" | "warning" | "danger" | "success" =>
  c.kind === "wants_person" ? "warning"
    : c.kind === "sentiment" ? (c.value === "negative" ? "danger" : c.value === "positive" ? "success" : "neutral")
    : c.kind === "language" ? "info" : "neutral";

export function DetectedChips({ chips }: { chips: DetectedChip[] }) {
  if (!chips.length) return null;
  return (
    <div data-testid="detected-chips">
      <p className="text-[11.5px] font-medium uppercase tracking-wide text-muted-fg">Detected so far</p>
      <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Detected so far">
        {chips.map((c) => (
          <li key={`${c.kind}:${c.value}`}><Badge tone={chipTone(c)} data-kind={c.kind}>{c.label}: <bdi>{c.value}</bdi></Badge></li>
        ))}
      </ul>
    </div>
  );
}

export function CopilotReply({ tid, callId, reply, live, onNew }: {
  tid: string; callId: string; reply: Suggestion | undefined; live: boolean; onNew: (s: Suggestion) => void;
}) {
  const [used, setUsed] = useState<Record<string, boolean>>({});
  const [useful, setUseful] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<"use" | "rephrase" | null>(null);
  const titleId = useId();
  if (!reply) return null;
  const base = `tenants/${tid}/conversations/${callId}/suggestions/${reply.id}`;
  const rtl = reply.language === "ar" || reply.language === "ur";

  const use = async () => {
    setBusy("use");
    try {
      await navigator.clipboard?.writeText(reply.text).catch(() => {});
      await svc("conv-intel", `${base}/use`, { method: "POST", body: {} });
      setUsed((u) => ({ ...u, [reply.id]: true }));
      toast.success("Reply copied. Say it in your own words.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const rephrase = async () => {
    setBusy("rephrase");
    try {
      onNew(fromStored(await svc<StoredSuggestion>("conv-intel", `${base}/rephrase`, { method: "POST", body: {} })));
    } catch (e) {
      toast.error(e instanceof ApiError && e.code === "no_other_wording" ? "No other wording was found for this reply." : errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const rate = async (v: boolean) => {
    setUseful((u) => ({ ...u, [reply.id]: v }));
    await svc("conv-intel", `${base}/feedback`, { method: "POST", body: { useful: v } }).catch(() => {});
  };

  return (
    <section data-testid="copilot-reply" data-suggestion={reply.id} aria-labelledby={titleId}
      className="rounded-xl border border-primary/30 bg-primary/[0.04] p-3 animate-slide-up">
      <div className="flex items-center gap-2 text-[12.5px] font-semibold">
        <MessageSquareText className="h-4 w-4 text-primary" aria-hidden />
        <h3 id={titleId} className="text-[12.5px] font-semibold">Suggested reply</h3>
        {reply.language && <Badge tone="neutral" data-testid="reply-language">{langName(reply.language)}</Badge>}
        {used[reply.id] && <Badge tone="success"><Check className="h-3 w-3" aria-hidden />Used</Badge>}
      </div>
      <p data-testid="reply-text" dir={rtl ? "rtl" : "auto"} lang={reply.language}
        className={cn("mt-1.5 text-[13.5px] leading-relaxed text-fg", rtl && "text-right")}>{reply.text}</p>
      {reply.english && (
        <p data-testid="reply-english" lang="en" dir="ltr" className="mt-1 border-t border-border pt-1 text-[12px] leading-relaxed text-muted-fg">
          <span className="font-medium">In English: </span>{reply.english}
        </p>
      )}
      {!!reply.citations?.length && (
        <ul className="mt-1.5 space-y-0.5" aria-label="Knowledge matches" data-testid="reply-citations">
          {reply.citations.map((c) => (
            <li key={c.article_id} className="flex items-center gap-1.5 text-[11.5px] text-muted-fg">
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-info" aria-hidden /><span dir="auto">{c.title}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button size="sm" onClick={use} loading={busy === "use"} disabled={!!busy}><Copy className="h-3.5 w-3.5" aria-hidden />Use reply</Button>
        <Button size="sm" variant="secondary" onClick={rephrase} loading={busy === "rephrase"} disabled={!!busy || !live}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />Rephrase
        </Button>
        <span className="ml-auto flex items-center gap-0.5">
          <Button size="iconSm" variant="ghost" aria-label="Useful" aria-pressed={useful[reply.id] === true} onClick={() => rate(true)}
            className={cn(useful[reply.id] === true && "text-success")}><ThumbsUp className="h-4 w-4" aria-hidden /></Button>
          <Button size="iconSm" variant="ghost" aria-label="Not useful" aria-pressed={useful[reply.id] === false} onClick={() => rate(false)}
            className={cn(useful[reply.id] === false && "text-danger")}><ThumbsDown className="h-4 w-4" aria-hidden /></Button>
        </span>
      </div>
    </section>
  );
}
