import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

/** What a queue tells waiting callers with the built-in phrases (migration 155, ADR 0005 section 15). */
export interface QueueAnnounce {
  announce_position: boolean;
  announce_wait: boolean;
  announce_hold_message: boolean;
  announce_interval_seconds: number;
  announce_languages: "caller" | "both";
}

export const announceDefaults = (q?: Partial<QueueAnnounce> | null): QueueAnnounce => ({
  announce_position: q?.announce_position ?? false,
  announce_wait: q?.announce_wait ?? false,
  announce_hold_message: q?.announce_hold_message ?? false,
  announce_interval_seconds: q?.announce_interval_seconds ?? 60,
  announce_languages: q?.announce_languages ?? "caller",
});

const EVERY = [0, 30, 45, 60, 90, 120, 180, 300];
const everyLabel = (s: number) => (s === 0 ? "Once, when the caller joins" : s < 60 || s % 60 ? `Every ${s} seconds` : s === 60 ? "Every minute" : `Every ${s / 60} minutes`);

export function QueueAnnouncements({ value: v, onChange, error }: { value: QueueAnnounce; onChange: (v: QueueAnnounce) => void; error?: string }) {
  const rows: Array<["announce_position" | "announce_wait" | "announce_hold_message", string, string]> = [
    ["announce_position", "Say the caller's place in line", "\"You are number three in line.\""],
    ["announce_wait", "Say the expected wait", "\"Your expected wait is about four minutes.\" Skipped until three calls have finished, and while no agent is working."],
    ["announce_hold_message", "Say a built-in thank-you message", "\"Thank you for waiting. Please stay on the line.\" No recording needed."],
  ];
  const on = v.announce_position || v.announce_wait || v.announce_hold_message;
  const every = [...new Set([...EVERY, v.announce_interval_seconds])].sort((a, b) => a - b);
  return (
    <div className="space-y-3">
      {rows.map(([key, label, hint]) => (
        <label key={key} className="flex items-start justify-between gap-4">
          <span><span className="block text-[13px] font-medium">{label}</span><span className="block text-[12px] text-muted-fg">{hint}</span></span>
          <Switch checked={v[key]} onCheckedChange={(x) => onChange({ ...v, [key]: x })} />
        </label>
      ))}
      {on && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="How often" error={error}>
            <Select value={String(v.announce_interval_seconds)} onValueChange={(x) => onChange({ ...v, announce_interval_seconds: Number(x) })} options={every.map((s) => ({ value: String(s), label: everyLabel(s) }))} />
          </Field>
          <Field label="Language">
            <Select value={v.announce_languages} onValueChange={(x) => onChange({ ...v, announce_languages: x as QueueAnnounce["announce_languages"] })} options={[
              { value: "caller", label: "The caller's language, Arabic or English" },
              { value: "both", label: "Arabic and English, one after the other" },
            ]} />
          </Field>
        </div>
      )}
    </div>
  );
}

/** Further comfort recordings, played in turn after the first one (15 in all). */
export function MoreComfort({ value, onChange, names, error }: { value: string[]; onChange: (v: string[]) => void; names: string[]; error?: string }) {
  const free = names.filter((n) => !value.includes(n));
  return (
    <Field label="More comfort messages, played in turn" error={error}>
      <div className="space-y-2">
        {value.map((name, i) => (
          <div key={`${name}-${i}`} className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Select value={name} onValueChange={(x) => onChange(value.map((y, j) => (j === i ? x : y)))} options={[name, ...free].map((n) => ({ value: n, label: n }))} />
            </div>
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${name}`} onClick={() => onChange(value.filter((_, j) => j !== i))}><X size={16} /></Button>
          </div>
        ))}
        {value.length < 14 && free.length > 0 && (
          <Button type="button" variant="secondary" size="sm" onClick={() => onChange([...value, free[0]!])}><Plus size={14} /> Add a message</Button>
        )}
      </div>
    </Field>
  );
}
