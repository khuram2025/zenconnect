import type { Presence } from "@/lib/collab";
import type { AwayReason } from "@server/lib/away";

/**
 * One status in plain words, in English and Arabic, for every screen that shows a person's or an agent's status.
 * The contact center's reason codes ("no_answer") are never shown as they are.
 */
export interface Words { en: string; ar: string }

const REASON: Record<string, Words> = {
  break: { en: "on a break", ar: "في استراحة" },
  lunch: { en: "at lunch", ar: "في استراحة الغداء" },
  prayer: { en: "at prayer", ar: "في الصلاة" },
  meeting: { en: "in a meeting", ar: "في اجتماع" },
  training: { en: "in training", ar: "في تدريب" },
  outbound: { en: "making outgoing calls", ar: "يجري مكالمات صادرة" },
  no_answer: { en: "missed a queue call", ar: "لم يتم الرد على مكالمة من قائمة الانتظار" },
  offline: { en: "phone not connected", ar: "الهاتف غير متصل" },
  unregistered: { en: "phone not connected", ar: "الهاتف غير متصل" },
  recovering: { en: "reconnecting", ar: "جارٍ إعادة الاتصال" },
};
const OTHER: Words = { en: "queue calls paused", ar: "مكالمات قائمة الانتظار متوقفة" };

/** Why an agent is away. A reason this console does not know (or "other") reads as "queue calls paused". */
export const awayReason = (reason: string | null | undefined): Words => REASON[reason ?? ""] ?? OTHER;

/** The reasons a person picks from when they go away, as the choices read. */
export const AWAY_CHOICES: Array<Words & { id: AwayReason }> = [
  { id: "break", en: "Break", ar: "استراحة" }, { id: "lunch", en: "Lunch", ar: "غداء" }, { id: "prayer", en: "Prayer", ar: "صلاة" },
  { id: "meeting", en: "Meeting", ar: "اجتماع" }, { id: "training", en: "Training", ar: "تدريب" },
  { id: "outbound", en: "Making outgoing calls", ar: "مكالمات صادرة" }, { id: "other", en: "Something else", ar: "سبب آخر" },
];

const AWAY: Words = { en: "Away", ar: "بعيد" };
const AGENT: Record<string, Words> = {
  available: { en: "Available", ar: "متاح" },
  ringing: { en: "Ringing", ar: "يرن الهاتف" },
  on_call: { en: "On a call", ar: "في مكالمة" },
  reserved: { en: "Ringing", ar: "يرن الهاتف" },
  busy: { en: "On a call", ar: "في مكالمة" },
  wrap_up: { en: "Wrap-up", ar: "إنهاء ما بعد المكالمة" },
  logged_out: { en: "Logged out", ar: "غير مسجل في قوائم الانتظار" },
  offline: { en: "Offline", ar: "غير متصل" },
};

/** An agent's contact center state. */
export function agentStatus(state: string | null | undefined, reason?: string | null): Words {
  if (state === "away") {
    const why = awayReason(reason);
    return { en: `${AWAY.en}: ${why.en}`, ar: `${AWAY.ar}: ${why.ar}` };
  }
  return AGENT[state ?? ""] ?? { en: "Unknown", ar: "غير معروف" };
}

// The presence service's own labels (services/collab presence.go), in Arabic.
const LABEL_AR: Record<string, string> = {
  Available: "متاح", Busy: "مشغول", "Do not disturb": "عدم الإزعاج", Away: "بعيد", "Be right back": "سأعود قريبًا", Offline: "غير متصل",
  "On a call": "في مكالمة", "On hold": "مكالمة قيد الانتظار", Ringing: "يرن الهاتف", "Wrap-up": "إنهاء ما بعد المكالمة", "Available on phone": "متاح على الهاتف",
  "On a break": "في استراحة", "At lunch": "في استراحة الغداء", "At prayer": "في الصلاة", "In a meeting": "في اجتماع", "In training": "في تدريب",
};
const AVAILABILITY: Record<Presence["availability"], Words> = {
  available: { en: "Available", ar: "متاح" }, busy: { en: "Busy", ar: "مشغول" }, dnd: { en: "Do not disturb", ar: "عدم الإزعاج" },
  away: { en: "Away", ar: "بعيد" }, offline: { en: "Offline", ar: "غير متصل" },
};

/**
 * The status to show for a person, and whether their queue calls are paused (`paused`): the contact center has the
 * agent away. That can be so while they are on a call or picked another status, and it lasts until they go available.
 */
export function presenceStatus(p: Pick<Presence, "label" | "availability" | "agent_state" | "agent_reason">): Words & { paused: boolean } {
  const paused = p.agent_state === "away";
  if (paused && p.availability === "away") return { ...agentStatus("away", p.agent_reason), paused };
  // Never pass on a raw code: "Away: no_answer" from an older or newer presence service.
  const raw = /^Away: (\w+)$/.exec(p.label);
  if (raw && (REASON[raw[1]!] || raw[1]!.includes("_"))) return { ...agentStatus("away", raw[1]), paused };
  return { en: p.label, ar: LABEL_AR[p.label] ?? AVAILABILITY[p.availability].ar, paused };
}
