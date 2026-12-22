/**
 * The first draft of a supervisor's feedback (ADR 0060): put together from the moments they picked, in the words the
 * AI suggested for each. The supervisor reads and changes it; nothing is sent until they press Send. Quotes are not
 * copied into the text: the agent sees them next to it, for as long as the call is kept.
 */
export interface DraftMoment { kind: string; title: string; detail: string | null; suggestion: string | null }

const sentence = (s: string) => { const t = s.trim(); return !t ? "" : /[.!?؟]$/.test(t) ? t : `${t}.`; };
const line = (m: DraftMoment) => {
  const what = sentence(m.suggestion ?? "") || sentence(m.detail ?? "");
  return `- ${m.title.trim().replace(/[.:]$/, "")}${what ? `: ${what}` : ""}`;
};

export function draftFeedback(agentName: string | null, moments: DraftMoment[]): string {
  if (moments.length === 0) return "";
  const good = moments.filter((m) => m.kind === "praise");
  const next = moments.filter((m) => m.kind !== "praise");
  const first = agentName?.trim().split(/\s+/)[0];
  return [
    first ? `Hi ${first},` : "Hi,",
    good.length > 0 && ["This went well:", ...good.map(line)].join("\n"),
    next.length > 0 && [good.length > 0 ? "Something to try next time:" : "Here is something to try next time:", ...next.map(line)].join("\n"),
    "Tell me if you see it differently.",
  ].filter(Boolean).join("\n\n");
}
