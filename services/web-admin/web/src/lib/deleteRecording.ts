import type { RecordingRow } from "./quality";

export function checkRecording(callId: string, items: RecordingRow[] | null) {
  const active = (items ?? []).filter(r => r.status !== "deleted");
  if (!active.length) return { error: "No stored recording was found. Refresh the list." };
  if (active.length !== 1 || active[0]?.call_id !== callId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(active[0].id)) {
    return { error: "The audio file could not be identified uniquely. Nothing was deleted." };
  }
  const file = active[0];
  if (file.legal_hold !== false) return { error: "A legal hold protects this recording from deletion." };
  if (file.status !== "ready") return { error: "Only a finished, stored recording can be deleted." };
  return { id: file.id };
}
