import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useCollab } from "@/lib/collab";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, del, errorText, post } from "@/lib/api";
import { displayZone, startOfDay } from "@/lib/zone";

const put = <T,>(path: string, body: unknown) => api<T>(path, { method: "PUT", body });
import type { Softphone } from "@/lib/softphone";

// Shapes of routes/call-history.ts.

export type CallStatus = "answered" | "missed" | "answered_elsewhere" | "no_answer" | "busy" | "failed";
export type CallType = "all" | "missed" | "incoming" | "outgoing";

export interface HistoryItem {
  id: string;
  call_id: string;
  started_at: string;
  answered_at: string | null;
  ended_at: string;
  duration_seconds: number;
  talk_seconds: number;
  direction: "incoming" | "outgoing";
  scope: "internal" | "external";
  status: CallStatus;
  party: { number: string | null; name: string | null; extension: string | null; user_id: string | null };
  via: string | null;
  answered_by: string | null;
  hangup_cause: string | null;
  recorded: boolean;
}

export interface HistoryFilters {
  type: CallType;
  scope: "all" | "internal" | "external";
  q: string;
  from: string | null;
  to: string | null;
  with: string | null;
  min_seconds: number;
  recorded: boolean;
}

export interface CallSummary {
  extension: string;
  missed_new: number;
  seen_at: string | null;
  last_missed_at: string | null;
  today: { total: number; missed: number; incoming: number; outgoing: number; talk_seconds: number };
}

export interface PhonePrefs {
  people?: { view?: "grid" | "list"; sort?: "name" | "extension" | "status"; show_offline?: boolean; show_phone_only?: boolean; group?: string };
  calls?: { default_type?: CallType; group_by_day?: boolean; show_internal?: boolean; show_external?: boolean };
}

export interface Favorite { kind: "extension" | "number"; value: string; label: string | null; name: string | null; user_id: string | null; created_at: string }

export const STATUS_LABEL: Record<CallStatus, string> = {
  answered: "Answered",
  missed: "Missed",
  answered_elsewhere: "Answered by a colleague",
  no_answer: "No answer",
  busy: "Busy",
  failed: "Failed",
};

/** Plain words for the PBX hangup causes people actually meet. */
export function causeText(c: string | null): string | null {
  if (!c) return null;
  const m: Record<string, string> = {
    NORMAL_CLEARING: "Hung up normally",
    ORIGINATOR_CANCEL: "Caller hung up before an answer",
    NO_ANSWER: "Nobody answered",
    NO_USER_RESPONSE: "The phone did not respond",
    USER_BUSY: "Line busy",
    CALL_REJECTED: "Declined",
    UNALLOCATED_NUMBER: "Number does not exist",
    NO_ROUTE_DESTINATION: "No route to the number",
    NORMAL_TEMPORARY_FAILURE: "Temporary network failure",
    RECOVERY_ON_TIMER_EXPIRE: "The network timed out",
    LOSE_RACE: "Answered somewhere else",
    ALLOTTED_TIMEOUT: "Ring time ran out",
    SUBSCRIBER_ABSENT: "The phone is offline",
    INCOMPATIBLE_DESTINATION: "Codecs did not match",
  };
  return m[c] ?? c.toLowerCase().replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
}

export const historyKey = (tid: string, ...rest: unknown[]) => ["my-calls", tid, ...rest];

function query(f: Partial<HistoryFilters>, cursor?: string | null, limit = 50) {
  const p = new URLSearchParams();
  if (f.type && f.type !== "all") p.set("type", f.type);
  if (f.scope && f.scope !== "all") p.set("scope", f.scope);
  if (f.q?.trim()) p.set("q", f.q.trim());
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  if (f.with) p.set("with", f.with);
  if (f.min_seconds) p.set("min_seconds", String(f.min_seconds));
  if (f.recorded) p.set("recorded", "1");
  if (cursor) p.set("cursor", cursor);
  p.set("limit", String(limit));
  return p.toString();
}

export function useMyCalls(tid: string, f: Partial<HistoryFilters>, enabled = true) {
  return useInfiniteQuery({
    queryKey: historyKey(tid, "list", f),
    queryFn: ({ pageParam }) => api<{ extension: string; items: HistoryItem[]; next_cursor: string | null }>(`/tenants/${tid}/me/calls?${query(f, pageParam)}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled,
    retry: false,
    placeholderData: (prev) => prev,
    // Only while the tab is visible (react-query pauses intervals in the background).
    refetchInterval: 15_000,
  });
}

/** Calls with one number (the detail panel and the person card). */
export function useCallsWith(tid: string, number: string | null | undefined, limit = 20) {
  return useQuery({
    queryKey: historyKey(tid, "with", number, limit),
    queryFn: () => api<{ items: HistoryItem[] }>(`/tenants/${tid}/me/calls?${query({ with: number ?? "" }, null, limit)}`),
    enabled: !!number,
    retry: false,
  });
}

/** The start of today in the console's time zone (lib/zone.ts). */
export const localMidnight = () => startOfDay().toISOString();

export function useCallSummary(tid: string, enabled = true) {
  return useQuery({
    queryKey: historyKey(tid, "summary"),
    queryFn: () => api<CallSummary>(`/tenants/${tid}/me/calls/summary?since=${encodeURIComponent(localMidnight())}`),
    enabled,
    retry: false,
    refetchInterval: 15_000,
  });
}

/**
 * Refreshes history a moment after any call on my extension ends: one on this browser, or one my
 * line had anywhere else (desk phone, other app, a call that rang me and went to voicemail), seen
 * through the live line state collab streams. The PBX writes the CDR at hangup.
 */
export function useRefreshOnCallEnd(tid: string, sp: Pick<Softphone, "lastEnded"> | null, ext: string | null | undefined) {
  const qc = useQueryClient();
  const c = useCollab();
  const last = sp?.lastEnded?.id;
  const first = useRef(true);
  const refresh = useCallback(() => setTimeout(() => void qc.invalidateQueries({ queryKey: historyKey(tid) }), 1500), [qc, tid]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!last) return;
    const t = refresh();
    return () => clearTimeout(t);
  }, [last, refresh]);
  // My line going back to idle after ringing or a call.
  const getLine = useCallback(() => (ext && c ? c.store.extensions.get(ext)?.state ?? null : null), [c, ext]);
  const line = useSyncExternalStore(c?.store.subscribe ?? noopSub, getLine, getLine);
  const prev = useRef(line);
  useEffect(() => {
    const was = prev.current;
    prev.current = line;
    if (was && was !== "idle" && (line === "idle" || line === null)) {
      const t = refresh();
      return () => clearTimeout(t);
    }
  }, [line, refresh]);
}
const noopSub = () => () => {};

export function useMarkSeen(tid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post(`/tenants/${tid}/me/calls/seen`, {}),
    onSuccess: () => qc.setQueryData<CallSummary>(historyKey(tid, "summary"), (old) => (old ? { ...old, missed_new: 0, seen_at: new Date().toISOString() } : old)),
  });
}

export function useHideCall(tid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => del(`/tenants/${tid}/me/calls/${id}`),
    onSuccess: () => { toast.success("Removed from your history"); void qc.invalidateQueries({ queryKey: historyKey(tid) }); },
    onError: (e) => toast.error(errorText(e)),
  });
}

export function useClearHistory(tid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del(`/tenants/${tid}/me/calls`),
    onSuccess: () => { toast.success("Call history cleared"); void qc.invalidateQueries({ queryKey: historyKey(tid) }); },
    onError: (e) => toast.error(errorText(e)),
  });
}

// ---- view choices --------------------------------------------------------------------------------

export function usePhonePrefs(tid: string) {
  const qc = useQueryClient();
  const key = ["phone-prefs", tid];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<{ prefs: PhonePrefs }>(`/tenants/${tid}/me/phone-prefs`).then((r) => r.prefs),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const save = useCallback(
    async (patch: PhonePrefs) => {
      qc.setQueryData<PhonePrefs>(key, (old) => ({
        people: { ...old?.people, ...patch.people },
        calls: { ...old?.calls, ...patch.calls },
      }));
      try {
        await put(`/tenants/${tid}/me/phone-prefs`, patch);
      } catch (e) {
        toast.error(errorText(e));
        void qc.invalidateQueries({ queryKey: key });
      }
    },
    [qc, tid], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return { prefs: q.data ?? {}, loaded: q.isSuccess || q.isError, save };
}

// ---- favourites (lines and outside numbers) ------------------------------------------------------

export function useFavorites(tid: string) {
  const qc = useQueryClient();
  const key = ["phone-favorites", tid];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<{ items: Favorite[] }>(`/tenants/${tid}/me/favorites`).then((r) => r.items),
    retry: false,
    staleTime: 60_000,
  });
  const set = useCallback(
    async (kind: Favorite["kind"], value: string, on: boolean, label?: string | null) => {
      const path = `/tenants/${tid}/me/favorites/${kind}/${encodeURIComponent(value)}`;
      qc.setQueryData<Favorite[]>(key, (old = []) =>
        on
          ? [...old.filter((f) => !(f.kind === kind && f.value === value)), { kind, value, label: label ?? null, name: null, user_id: null, created_at: new Date().toISOString() }]
          : old.filter((f) => !(f.kind === kind && f.value === value)),
      );
      try {
        if (on) await put(path, { label: label ?? null });
        else await del(path);
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
    [qc, tid], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const has = useMemo(() => {
    const s = new Set((q.data ?? []).map((f) => `${f.kind}:${f.value}`));
    return (kind: Favorite["kind"], value: string | null | undefined) => !!value && s.has(`${kind}:${value}`);
  }, [q.data]);
  return { items: q.data ?? [], set, has, isLoading: q.isPending };
}

/** CSV of the loaded history rows (Excel opens it). */
export function historyCsv(items: HistoryItem[]): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ["Started", "Direction", "Type", "Status", "Name", "Number", "Via", "Answered by", "Ring seconds", "Talk seconds", "Recorded"];
  const rows = items.map((i) => [
    new Date(i.started_at).toLocaleString(undefined, { timeZone: displayZone() }), i.direction, i.scope, STATUS_LABEL[i.status], i.party.name ?? "", i.party.number ?? "", i.via ?? "",
    i.answered_by ?? "", Math.max(0, i.duration_seconds - i.talk_seconds), i.talk_seconds, i.recorded ? "yes" : "no",
  ]);
  return [head, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
}
