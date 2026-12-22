import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, errorText } from "@/lib/api";
import { svc, useServiceAvailable } from "@/lib/svc";
import { ScreenRecorder, screenMime, type RecorderStatus, type ScreenAnswer } from "@/lib/screen-recorder";

/** Screen recording of the signed-in person (services/recordings, docs/adr/0169-screen-recording.md). */
export type ScreenDecision = "accepted" | "declined" | "withdrawn";
export type ScreenMe =
  | { covered: false }
  | { covered: true; answer: "none" | ScreenDecision; notice: string; notice_hash: string; max_height: number; fps: number };

interface ScreenContext {
  me: Extract<ScreenMe, { covered: true }> | null;
  /** False when this browser can't record a screen (a phone, an old browser). */
  supported: boolean;
  sharing: boolean;
  status: RecorderStatus;
  answer: (d: ScreenDecision) => Promise<void>;
  share: () => Promise<void>;
  stopSharing: () => void;
  /** Stops recording at once; call the result when the pause has reached the service. */
  hold: () => () => void;
}

const IDLE: RecorderStatus = { recording: false, callId: null, reason: null, waiting: 0 };
const Ctx = createContext<ScreenContext | null>(null);
export const useScreen = () => useContext(Ctx);

/** A timer from a worker: browsers slow down the timers of a page in the background, and agents work in other windows. */
function steadyTimer(ms: number, fn: () => void): () => void {
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${ms})`], { type: "text/javascript" }));
    const w = new Worker(url);
    w.onmessage = fn;
    return () => { w.terminate(); URL.revokeObjectURL(url); };
  } catch {
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }
}

async function send(tid: string, p: { id: string; callId: string; from: Date; to: Date; mime: string; blob: Blob }) {
  const q = new URLSearchParams({ id: p.id, from: p.from.toISOString(), to: p.to.toISOString() });
  const r = await fetch(`/api/v1/svc/recordings/tenants/${tid}/calls/${p.callId}/screen?${q}`, {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": p.mime, "X-Requested-With": "zenconnect" }, body: p.blob,
  });
  if (r.ok) return "done" as const;
  return r.status >= 500 || r.status === 429 || r.status === 401 ? "retry" as const : "drop" as const;
}

export function ScreenProvider({ tid, userId, children }: { tid: string | undefined; userId: string; children: ReactNode }) {
  const up = useServiceAvailable("recordings");
  const qc = useQueryClient();
  const key = useMemo(() => ["screen-me", tid, userId], [tid, userId]);
  const q = useQuery({
    queryKey: key,
    enabled: up && !!tid,
    retry: false,
    refetchInterval: 60_000,
    queryFn: () => svc<ScreenMe>("recordings", `tenants/${tid}/screen-policy/me`),
  });
  const me = q.data?.covered ? q.data : null;
  const supported = useMemo(() => screenMime() !== null, []);
  const [status, setStatus] = useState(IDLE);
  const [sharing, setSharing] = useState(false);
  const rec = useRef<ScreenRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);

  useEffect(() => {
    if (!tid) return;
    const r = new ScreenRecorder({
      now: () => performance.now(),
      id: () => crypto.randomUUID(),
      current: async () => (await svc<{ call_id: string | null }>("recordings", `tenants/${tid}/screen-call`)).call_id,
      state: (callId) => svc<ScreenAnswer>("recordings", `tenants/${tid}/calls/${callId}/screen`),
      upload: (p) => send(tid, p),
      recorder: (track) => new MediaRecorder(new MediaStream([track]), {
        mimeType: screenMime()!, videoBitsPerSecond: (track.getSettings().height ?? 720) > 800 ? 900_000 : 600_000,
      }),
    }, setStatus);
    rec.current = r;
    const stop = steadyTimer(500, () => r.tick());
    return () => {
      stop();
      r.discard();
      rec.current = null;
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
      setSharing(false);
      setStatus(IDLE);
    };
  }, [tid, userId]);

  const end = useCallback((discard: boolean) => {
    if (discard) rec.current?.discard();
    else rec.current?.detach();
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    setSharing(false);
  }, []);

  // No longer covered, or the notice changed: stop until there is a new yes.
  const agreed = me?.answer === "accepted";
  useEffect(() => { if (q.isSuccess && !agreed) end(true); }, [q.isSuccess, agreed, end]);

  const share = useCallback(async () => {
    if (!me || stream.current) return;
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "monitor", frameRate: { max: me.fps }, height: { max: me.max_height } }, audio: false,
        // Chrome: put whole screens first and leave out this tab.
        ...({ monitorTypeSurfaces: "include", surfaceSwitching: "exclude", selfBrowserSurface: "exclude" } as object),
      });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "NotAllowedError")) toast.error("Your browser could not share the screen.");
      return;
    }
    const track = s.getVideoTracks()[0];
    if (!track) return;
    const surface = track.getSettings().displaySurface;
    if (surface && surface !== "monitor") {
      s.getTracks().forEach((t) => t.stop());
      toast.error("Choose your entire screen, not a window or a tab.");
      return;
    }
    track.addEventListener("ended", () => { if (stream.current === s) end(false); });
    stream.current = s;
    rec.current?.attach(track);
    setSharing(true);
  }, [me, end]);

  const answer = useCallback(async (decision: ScreenDecision) => {
    if (!me || !tid) return;
    if (decision !== "accepted") end(true); // first here, then on the server
    try {
      qc.setQueryData(key, await svc<ScreenMe>("recordings", `tenants/${tid}/screen-policy/me`, { method: "POST", body: { decision, notice_hash: me.notice_hash } }));
    } catch (e) {
      void qc.invalidateQueries({ queryKey: key });
      toast.error(e instanceof ApiError && e.code === "notice_changed" ? "The notice has changed. Read it again before you answer." : errorText(e));
      throw e;
    }
  }, [me, tid, end, qc, key]);

  const hold = useCallback(() => rec.current?.hold() ?? (() => undefined), []);
  const value = useMemo<ScreenContext>(() => ({ me, supported, sharing, status, answer, share, stopSharing: () => end(false), hold }),
    [me, supported, sharing, status, answer, share, end, hold]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
