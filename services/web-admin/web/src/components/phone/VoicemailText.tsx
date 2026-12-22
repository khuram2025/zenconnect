/** Voicemail to text (migration 156), as /me/voicemail returns it. */
export interface Transcript { status: "pending" | "done" | "no_speech" | "failed"; text: string | null; language: string | null }

const NOTE = {
  pending: "Turning this message into text…",
  no_speech: "No speech was recognised in this message.",
  failed: "This message could not be turned into text.",
};

/** The message in words; one line of it in a list with `short`. Nothing when the company has not switched it on. */
export function VoicemailText({ transcript: t, short }: { transcript?: Transcript | null; short?: boolean }) {
  if (!t || (short && t.status !== "done")) return null;
  if (t.status !== "done") return <p className="text-[12.5px] text-muted-fg">{NOTE[t.status]}</p>;
  // The caller's own words: in their language's direction, whatever the console language is.
  if (short) return <span className="block truncate text-[12px] text-muted-fg" dir="auto" lang={t.language ?? undefined}>{t.text}</span>;
  return (
    <div>
      <p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed" dir="auto" lang={t.language ?? undefined} data-testid="vm-text">{t.text}</p>
      <p className="mt-1 text-[12px] text-muted-fg">Written by software from the recording. It can contain mistakes.</p>
    </div>
  );
}
