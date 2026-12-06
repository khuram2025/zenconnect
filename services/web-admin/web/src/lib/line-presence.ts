import type { ExtensionState, Presence } from "./collab";

/**
 * Presence of an extension nobody signs in with (a reception desk phone), from its line:
 * on a call / ringing / on hold, else phone online (available) or offline.
 */
export function linePresence(ext: string, line: ExtensionState | null | undefined, registrationsKnown: boolean): Presence {
  const registered = line?.registered ?? (registrationsKnown ? false : null);
  const base: Presence = {
    user_id: "", extension: ext, availability: "offline", activity: null, label: "Offline", status: "auto", status_until: null,
    message: null, message_emoji: null, message_until: null, agent_state: null, agent_reason: null, clients: [],
    on_call_since: null, phone_online: registered, since: line?.since ?? new Date(0).toISOString(), last_seen_at: null,
  };
  switch (line?.state) {
    case "on_call":
      return { ...base, availability: "busy", activity: "on_call", label: "On a call", on_call_since: line.since };
    case "on_hold":
      return { ...base, availability: "busy", activity: "on_hold", label: "On hold", on_call_since: line.since };
    case "ringing":
      return { ...base, availability: "available", activity: "ringing", label: "Ringing" };
  }
  if (registered) return { ...base, availability: "available", label: "Phone online" };
  if (registered === null) return { ...base, label: "Phone status unknown" };
  return { ...base, label: "Phone offline" };
}
