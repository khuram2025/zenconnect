import { useEffect, useRef, useState } from "react";
import { TenantLive } from "@server/live/projection";
import type { Envelope } from "@server/events/types";

export type { LiveAgent, LiveCall, QueueStat, Alert, Segment, Suggestion, AgentState } from "@server/live/projection";

type Snapshot = ReturnType<TenantLive["snapshot"]> & { simulated: boolean };

/**
 * Subscribes to the tenant's live stream (SSE: a snapshot, then events) and keeps a
 * client-side copy of the server's projection, using the very same reducer.
 * Re-renders at most ~5 times a second.
 */
export function useLive(tid: string) {
  const ref = useRef<TenantLive | null>(null);
  const [version, setVersion] = useState(0);
  const [status, setStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [simulated, setSimulated] = useState(false);
  const [lag, setLag] = useState<number | null>(null);
  /** When this browser last heard from the server (snapshot or event), for freshness labels. */
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const listeners = useRef(new Set<(e: Envelope) => void>());

  useEffect(() => {
    let pending = false;
    const bump = () => {
      if (pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        setVersion((v) => v + 1);
      }, 200);
    };
    const es = new EventSource(`/api/v1/tenants/${tid}/live/stream`, { withCredentials: true });
    es.addEventListener("snapshot", (m) => {
      const s = JSON.parse((m as MessageEvent).data) as Snapshot;
      ref.current = TenantLive.fromSnapshot(s);
      setSimulated(s.simulated);
      setStatus("live");
      setUpdatedAt(Date.now());
      bump();
    });
    es.onmessage = (m) => {
      const env = JSON.parse(m.data) as Envelope;
      ref.current?.apply(env);
      setLag(Math.max(0, Date.now() - Date.parse(env.time)));
      setUpdatedAt(Date.now());
      listeners.current.forEach((fn) => fn(env));
      bump();
    };
    es.onerror = () => setStatus("reconnecting");
    es.onopen = () => setStatus((s) => (s === "reconnecting" ? "live" : s));
    return () => es.close();
  }, [tid]);

  return {
    live: ref.current,
    version,
    status,
    simulated,
    lag,
    updatedAt,
    onEvent: (fn: (e: Envelope) => void) => {
      listeners.current.add(fn);
      return () => listeners.current.delete(fn);
    },
  };
}

/** Re-renders every second, for running timers. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
