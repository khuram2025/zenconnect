/** An iCalendar (RFC 5545) invitation for a meeting, for Outlook, Google Calendar and Apple Calendar. */
export interface IcsInput {
  uid: string;
  title: string;
  description: string | null;
  url: string;
  code: string;
  passcode: string | null;
  start: Date;
  minutes: number;
  recurrence: string | null;
  until: string | null;
  organizer: string;
  attendees: Array<{ name: string; email: string | null }>;
  cancelled: boolean;
  sequence: number;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1");

/** Folds lines longer than 75 octets (RFC 5545 3.1). */
function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const RRULE: Record<string, string> = {
  daily: "FREQ=DAILY",
  weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  weekly: "FREQ=WEEKLY",
  monthly: "FREQ=MONTHLY",
};

export function meetingIcs(m: IcsInput): string {
  const end = new Date(m.start.getTime() + m.minutes * 60_000);
  const text = [
    m.description ?? "",
    "",
    `Join the meeting: ${m.url}`,
    `Meeting code: ${m.code}`,
    m.passcode ? `Passcode: ${m.passcode}` : "",
  ].filter((l, i) => l || i === 1).join("\n").trim();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ZenConnect//Meetings//EN",
    "CALSCALE:GREGORIAN",
    `METHOD:${m.cancelled ? "CANCEL" : "PUBLISH"}`,
    "BEGIN:VEVENT",
    `UID:${m.uid}`,
    `SEQUENCE:${Math.max(0, m.sequence)}`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(m.start)}`,
    `DTEND:${stamp(end)}`,
    m.recurrence && RRULE[m.recurrence] ? `RRULE:${RRULE[m.recurrence]}${m.until ? `;UNTIL=${m.until.replace(/-/g, "")}T235959Z` : ""}` : "",
    `SUMMARY:${esc(m.title)}`,
    `DESCRIPTION:${esc(text)}`,
    `LOCATION:${esc(m.url)}`,
    `URL:${m.url}`,
    `ORGANIZER;CN=${esc(m.organizer)}:mailto:noreply@zenconnect.invalid`,
    ...m.attendees.filter((a) => a.email).map((a) => `ATTENDEE;CN=${esc(a.name)};ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:${a.email}`),
    `STATUS:${m.cancelled ? "CANCELLED" : "CONFIRMED"}`,
    "BEGIN:VALARM",
    "TRIGGER:-PT10M",
    "ACTION:DISPLAY",
    `DESCRIPTION:${esc(m.title)}`,
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter(Boolean);
  return lines.map(fold).join("\r\n") + "\r\n";
}
