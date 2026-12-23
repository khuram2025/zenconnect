import { ApiError, errorText } from "./api";

const REFUSED: Record<string, string> = {
  dnc: "it is on a do-not-call list", no_consent: "there is no consent on record", outside_hours: "it is outside calling hours there",
  holiday: "it is a public holiday there", daily_cap: "the daily attempt limit is reached",
};
// Why the dialer couldn't ring the agent's own phone (the contact goes back to the list).
const AGENT_SIDE: Record<string, string> = {
  unregistered: "Your phone isn't connected. Turn on the browser phone or register your desk phone, then try again",
  unknown_extension: "The phone system doesn't know your extension yet",
  busy: "Your phone is busy", rejected: "Your phone declined the call",
  capacity: "The phone system is at capacity. Try again in a moment", timeout: "The phone system didn't answer in time",
};

/** Why calling or skipping a previewed contact failed, and whether the agent keeps the contact to try again. */
export function previewFailure(e: unknown): { message: string; keep: boolean } {
  if (!(e instanceof ApiError)) return { message: errorText(e), keep: true };
  // Nothing was dialled and the contact is still reserved for this agent.
  if (e.status === 409 && e.code === "lines_busy") return { message: "All lines for campaign calls are in use. Try again in a moment.", keep: true };
  const keep = e.status !== 409 && e.status !== 422;
  if (e.code === "compliance") return { message: `This number can't be called now: ${REFUSED[e.detail ?? ""] ?? e.detail ?? "compliance rules"}.`, keep };
  const side = /^bad request: (\w+)$/.exec(e.detail ?? "")?.[1];
  if (side && AGENT_SIDE[side]) return { message: `${AGENT_SIDE[side]}. The contact went back to the list.`, keep };
  return { message: errorText(e), keep };
}
