import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { api, errorText, post } from "@/lib/api";

/** API shapes (server/src/routes/meetings.ts). */
export type MeetingRole = "host" | "cohost" | "attendee" | "guest";
export type LobbyRule = "nobody" | "guests" | "everyone";
export type Recurrence = "daily" | "weekdays" | "weekly" | "monthly";

export interface Invitee { id: string; user_id: string | null; email: string | null; name: string; role: "cohost" | "attendee"; response: string; extension: string | null }

export interface Meeting {
  id: string;
  code: string;
  code_display: string;
  join_url: string;
  title: string;
  description: string | null;
  kind: "instant" | "scheduled" | "call";
  organizer: { user_id: string; name: string | null } | null;
  starts_at: string | null;
  next_start: string | null;
  duration_minutes: number;
  time_zone: string | null;
  recurrence: Recurrence | null;
  recurrence_until: string | null;
  lobby: LobbyRule;
  allow_guests: boolean;
  mute_on_entry: boolean;
  camera_off_on_entry: boolean;
  chat_enabled: boolean;
  attendees_can_share: boolean;
  locked: boolean;
  status: "scheduled" | "live" | "ended" | "cancelled";
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  my_role?: MeetingRole;
  passcode?: string | null;
  invitee_count?: number;
  attended?: number;
  response?: string | null;
  invitees?: Invitee[];
  attendance?: Array<{ identity: string; user_id: string | null; name: string; guest: boolean; joined_at: string; seconds: number; present: boolean }>;
}

export interface PublicMeeting {
  code: string; code_display: string; title: string; organizer_name: string | null; company: string | null; starts_at: string | null;
  duration_minutes: number; status: Meeting["status"]; needs_passcode: boolean; allow_guests: boolean; locked: boolean; lobby: LobbyRule;
  installed: boolean; member: { tenant_id: string; tenant_slug: string | null; meeting_id: string } | null;
}

export type JoinResult =
  | { status: "admitted"; url: string; token: string; identity: string; role: MeetingRole; meeting: Meeting; ticket?: string }
  | { status: "waiting"; ticket: string; lobby_id?: string; meeting?: Meeting }
  | { status: "denied" }
  | { status: "ended" };

export const meetingsKey = (tid: string) => ["meetings", tid] as const;

export function useMeetings(tid: string, scope: "upcoming" | "past", enabled = true) {
  return useQuery({
    queryKey: [...meetingsKey(tid), scope],
    queryFn: () => api<{ items: Meeting[] }>(`/tenants/${tid}/meetings?scope=${scope}&limit=100`),
    enabled,
    refetchInterval: scope === "upcoming" ? 30_000 : false,
  });
}

export function useMeetingsInstalled() {
  return useQuery({ queryKey: ["meetings-config"], queryFn: () => api<{ installed: boolean }>("/meetings/config"), staleTime: 300_000, retry: false });
}

export const joinPath = (code: string) => `/m/${code}`;

/**
 * Opens a meeting in its own browser tab, so the phone in this tab keeps running (as Teams and Zoom
 * open their own meeting window). The tab is opened before any await, or browsers block it.
 */
export function openMeetingTab(): (code: string | null) => void {
  const w = window.open("about:blank", "_blank");
  return (code) => {
    if (!code) {
      w?.close();
      return;
    }
    if (w && !w.closed) w.location.href = joinPath(code);
    else window.location.href = joinPath(code);
  };
}

/** "Meet now" (optionally with people, who get a ringing invitation) and "Video call" from a person. */
export function useMeetNow(tid: string) {
  const qc = useQueryClient();
  return useCallback(
    async (opts: { userIds?: string[]; title?: string } = {}) => {
      const go = openMeetingTab();
      try {
        const m = await post<Meeting>(`/tenants/${tid}/meetings`, {
          kind: "instant",
          ...(opts.title ? { title: opts.title } : {}),
          invitees: (opts.userIds ?? []).map((user_id) => ({ user_id })),
          ring: !!opts.userIds?.length,
        });
        void qc.invalidateQueries({ queryKey: meetingsKey(tid) });
        go(m.code);
        return m;
      } catch (e) {
        go(null);
        toast.error(errorText(e));
        return null;
      }
    },
    [tid, qc],
  );
}

/** abc-defg-hij, or a pasted link: the 10 letters, or null. */
export function parseCode(s: string): string | null {
  const m = /\/m\/([a-z-]{10,14})/i.exec(s);
  const c = (m ? m[1]! : s).toLowerCase().replace(/[^a-z]/g, "");
  return c.length === 10 ? c : null;
}

export const RECURRENCE_LABEL: Record<Recurrence, string> = { daily: "Every day", weekdays: "Every weekday", weekly: "Every week", monthly: "Every month" };
export const LOBBY_LABEL: Record<LobbyRule, string> = {
  nobody: "Everyone joins straight away",
  guests: "Guests wait in the lobby",
  everyone: "Everyone waits until a host lets them in",
};

export function inviteText(m: Meeting): string {
  const when = m.next_start ?? m.starts_at;
  return [
    `${m.organizer?.name ?? "Someone"} is inviting you to a meeting: ${m.title}`,
    when ? `When: ${new Date(when).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}${m.recurrence ? ` (${RECURRENCE_LABEL[m.recurrence].toLowerCase()})` : ""}` : "",
    "",
    `Join: ${m.join_url}`,
    `Meeting code: ${m.code_display}`,
    m.passcode && m.passcode !== "required" ? `Passcode: ${m.passcode}` : "",
  ].filter((l, i) => l || i === 2).join("\n");
}
