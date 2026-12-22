import { t } from "@/i18n";
import { displayZone } from "@/lib/zone";

export function duration(totalSeconds: number) {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function shortDuration(totalSeconds: number) {
  const s = Math.max(0, Math.round(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const zoned = (o: Intl.DateTimeFormatOptions) => ({ ...o, timeZone: displayZone() });

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
export function relative(iso: string | number | null) {
  if (!iso) return "Never";
  const at = typeof iso === "number" ? iso : Date.parse(iso);
  const diff = (at - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return t("just now");
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  return rtf.format(Math.round(diff / 86400), "day");
}

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", zoned({ day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }));

export const time = (t: number | string) => new Date(t).toLocaleTimeString("en-GB", zoned({ hour: "2-digit", minute: "2-digit", second: "2-digit" }));

export function phone(n: string | null | undefined) {
  if (!n) return "Unknown";
  const m = /^\+(\d{1,3})(\d{2,3})(\d{3})(\d{3,4})$/.exec(n);
  return m ? `+${m[1]} ${m[2]} ${m[3]} ${m[4]}` : n;
}
