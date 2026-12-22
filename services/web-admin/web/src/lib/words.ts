import { t, td } from "@/i18n";

/** Codes that screens show as they are ("inbound", "failed"), as words for the reader. */
const WORDS: Record<string, string> = {
  inbound: t("inbound"), outbound: t("outbound"), internal: t("internal"), incoming: t("incoming"), outgoing: t("outgoing"),
  answered: t("answered"), missed: t("missed"), abandoned: t("abandoned"), busy: t("busy"), "no answer": t("no answer"), no_answer: t("no answer"),
  voicemail: t("voicemail"), cancelled: t("cancelled"), failed: t("failed"), connecting: t("connecting"), ready: t("ready"), off: t("off"),
  accepted: t("accepted"), verified: t("verified"), queued: t("queued"), sending: t("sending"), pending: t("pending"), done: t("done"), dialing: t("dialing"), blocked: t("blocked"),
  up: t("up"), down: t("down"), degraded: t("degraded"), unknown: t("unknown"), critical: t("critical"), warning: t("warning"), info: t("info"),
  microphone: t("microphone"), camera: t("camera"), notifications: t("notifications"),
  calls: t("calls"), conversations: t("conversations"),
};
export const word = (code: string | null | undefined): string => (code ? WORDS[code] ?? td(code) : "");
