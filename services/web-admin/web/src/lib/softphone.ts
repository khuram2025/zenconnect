import { isPhoneApp, phoneWorker } from "./phone-app";
import { publicPilot, pilotPrefix } from "./pilot";
import { saudiDial, dialDigits } from "./saudi-dial";
import { useCallback, useEffect, useRef, useState } from "react";
import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import type { RTCSessionEvent } from "jssip/lib/UA";
import { api } from "@/lib/api";
import { estimateMos, gradeOf, parseIdentity, type Grade } from "./sip-utils";
import { hostHandlesAlerts } from "./host-bridge";
import { audioPrefs, isTestDevice, micConstraints, micIssue, micProblem, routeOutput, type MicIssue } from "./audio";

/**
 * Browser softphone (WebRTC over SIP WebSocket) for the signed-in user's own extension.
 * The server hands out the extension's HA1 for this one user; JsSIP answers digest
 * challenges with it, so the plain SIP password never reaches the browser.
 *
 * One instance runs for the whole console (PhoneProvider), so calls ring on any page.
 * Recent and missed calls are kept in this browser only (localStorage, per extension).
 */

export type PhoneStatus = "off" | "connecting" | "ready" | "failed";

export interface PhoneCall {
  id: string;
  direction: "incoming" | "outgoing";
  peer: string;
  peerName: string | null;
  state: "ringing" | "dialing" | "talking";
  startedAt: number;
  answeredAt: number | null;
  muted: boolean;
  held: boolean;
  /** JsSIP updates local hold before the re-INVITE completes. */
  holdPending?: "holding" | "resuming";
  answering?: boolean;
  remoteHeld?: boolean;
  ringingRemote?: boolean;
  /** The microphone this call sends (its label), and whether it is test media rather than a real device. */
  mic: { label: string; test: boolean } | null;
  /** The caller offered video (incoming), or I placed a video call (outgoing). */
  videoOffered: boolean;
  /** Video flowing on this call: my camera (or screen), and the other side's. */
  video: { local: boolean; remote: boolean; screen: boolean };
}

/** Live video streams of the current call, for the video window. */
export interface CallMedia {
  local: MediaStream | null;
  remote: MediaStream | null;
}

const CAMERA_PREF = "zc.meet.media";
/** The camera chosen on the meeting prejoin screen, if any, at up to 720p. */
function cameraConstraints(): MediaTrackConstraints {
  let camId: string | undefined;
  try {
    camId = (JSON.parse(localStorage.getItem(CAMERA_PREF) ?? "{}") as { camId?: string }).camId;
  } catch {
    /* none saved */
  }
  return { ...(camId ? { deviceId: { ideal: camId } } : {}), width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
}

const hasVideo = (sdp: string | undefined) => !!sdp && /^m=video [1-9]/m.test(sdp);

function videoTransceiver(pc: RTCPeerConnection): RTCRtpTransceiver | undefined {
  return pc.getTransceivers().find((t) => t.currentDirection !== "stopped" && t.direction !== "stopped" && (t.receiver.track?.kind === "video" || t.sender.track?.kind === "video"));
}

export interface CallQuality {
  received?: number;
  sent?: number;
  micLevel?: number;
  remoteLevel?: number;
  relay?: boolean;
  codec: string | null;
  jitterMs: number | null;
  lossPct: number | null;
  rttMs: number | null;
  mos: number | null;
  grade: Grade | null;
}

export type CallResult = "answered" | "missed" | "declined" | "no_answer" | "busy" | "failed";
export interface CallLogEntry {
  id: string;
  direction: "incoming" | "outgoing";
  peer: string;
  peerName: string | null;
  at: number;
  seconds: number;
  result: CallResult;
  reason?: string;
  /** Set when the call failed because the microphone could not be opened. */
  micIssue?: MicIssue;
}

interface SipLogin { internal?: Array<{extension:string;name:string}>; ice_servers?: RTCIceServer[]; extension: string; sip_domain: string; ha1: string; display_name: string; wss_url: string | null }

const PREF_KEY = isPhoneApp ? "zc.app.enabled" : "zc.softphone.enabled";
const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private mode or full */
    }
  },
};

// ---------------------------------------------------------------------------------------------
// Tones (WebAudio, no audio files)
// ---------------------------------------------------------------------------------------------

type Cadence = { freqs: number[]; on: number[]; period: number; level: number };
/** Incoming ring: two-tone burst every 3 s. */
const RING: Cadence = { freqs: [440, 480], on: [0, 1.2], period: 3, level: 0.06 };
/** Ringback while the other side rings: 425 Hz, 1 s on, 4 s off (ITU-T E.180, common outside North America). */
const RINGBACK: Cadence = { freqs: [425], on: [0, 1], period: 5, level: 0.035 };

function tone(c: Cadence) {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const burst = () => {
    if (!ctx) return;
    const t = ctx.currentTime;
    for (const f of c.freqs) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(c.level, t + 0.04);
      g.gain.setValueAtTime(c.level, t + c.on[1]! - 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, t + c.on[1]!);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + c.on[1]! + 0.02);
    }
  };
  return {
    unlock() {
      try {
        if (!ctx || ctx.state === "closed") ctx = new AudioContext();
        return ctx.resume();
      } catch { return Promise.reject(new Error("Audio unavailable")); }
    },
    start() {
      if (timer) return;
      try {
        if (!ctx || ctx.state === "closed") ctx = new AudioContext();
        void ctx.resume().catch(() => {});
        burst();
        timer = setInterval(burst, c.period * 1000);
      } catch {
        /* no audio */
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      ctx?.close().catch(() => {});
      ctx = null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Call quality from WebRTC stats
// ---------------------------------------------------------------------------------------------


export { estimateMos, gradeOf, parseIdentity } from "./sip-utils";

const CODEC_NAME: Record<string, string> = { opus: "Opus", pcma: "G.711 A-law", pcmu: "G.711 µ-law", g722: "G.722", g729: "G.729" };

async function readQuality(pc: RTCPeerConnection, prev: { lost: number; received: number }): Promise<CallQuality> {
  const stats = await pc.getStats();
  let codec: string | null = null;
  let jitter: number | null = null;
  let rtt: number | null = null;
  let lost = prev.lost;
  let received = prev.received;
  let sent = 0, micLevel: number | undefined, remoteLevel: number | undefined, relay = false;
  const codecs = new Map<string, string>();
  stats.forEach((s: Record<string, unknown>) => {
    if (s.type === "codec" && typeof s.mimeType === "string") codecs.set(s.id as string, s.mimeType);
  });
  stats.forEach((s: Record<string, unknown>) => {
    if (s.type === "inbound-rtp" && s.kind === "audio") {
      if (typeof s.audioLevel === "number") remoteLevel = s.audioLevel;
      jitter = typeof s.jitter === "number" ? s.jitter * 1000 : jitter;
      lost = Number(s.packetsLost ?? 0);
      received = Number(s.packetsReceived ?? 0);
      const mime = codecs.get(s.codecId as string);
      if (mime) codec = mime.split("/")[1] ?? null;
    }
    if (s.type === "media-source" && s.kind === "audio" && typeof s.audioLevel === "number") micLevel = s.audioLevel;
    if (s.type === "outbound-rtp" && s.kind === "audio") sent = Number(s.packetsSent ?? 0);
    if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") relay = stats.get(s.localCandidateId as string)?.candidateType === "relay";
    if (s.type === "remote-inbound-rtp" && s.kind === "audio" && typeof s.roundTripTime === "number") rtt = s.roundTripTime * 1000;
    if (s.type === "candidate-pair" && (s.nominated || s.state === "succeeded") && rtt === null && typeof s.currentRoundTripTime === "number") rtt = s.currentRoundTripTime * 1000;
  });
  const dLost = Math.max(0, lost - prev.lost);
  const dRecv = Math.max(0, received - prev.received);
  prev.lost = lost;
  prev.received = received;
  const lossPct = dLost + dRecv > 0 ? (dLost / (dLost + dRecv)) * 100 : dRecv === 0 && received === 0 ? null : 0;
  const mos = jitter !== null && lossPct !== null ? estimateMos(rtt ?? 40, jitter, lossPct) : null;
  return {
    sent, received, micLevel, remoteLevel, relay,
    codec: codec ? CODEC_NAME[String(codec).toLowerCase()] ?? codec : null,
    jitterMs: jitter !== null ? Math.round(jitter) : null,
    lossPct: lossPct !== null ? Math.round(lossPct * 10) / 10 : null,
    rttMs: rtt !== null ? Math.round(rtt) : null,
    mos,
    grade: mos !== null ? gradeOf(mos) : null,
  };
}

/** What a failed outgoing call means for the person dialling. */
function failText(cause: string | undefined): { result: CallResult; reason: string } {
  switch (cause) {
    case JsSIP.C.causes.BUSY: return { result: "busy", reason: "Busy" };
    case JsSIP.C.causes.NO_ANSWER: case JsSIP.C.causes.UNAVAILABLE: return { result: "no_answer", reason: "No answer" };
    case JsSIP.C.causes.REJECTED: return { result: "declined", reason: "Declined" };
    case JsSIP.C.causes.NOT_FOUND: return { result: "failed", reason: "Number not found" };
    case JsSIP.C.causes.ADDRESS_INCOMPLETE: return { result: "failed", reason: "Incomplete number" };
    case JsSIP.C.causes.USER_DENIED_MEDIA_ACCESS: return { result: "failed", reason: micProblem(null) };
    case JsSIP.C.causes.CANCELED: return { result: "no_answer", reason: "Cancelled" };
    default: return { result: "failed", reason: cause ?? "Call failed" };
  }
}

// ---------------------------------------------------------------------------------------------

export function useSoftphone(tid: string, available: boolean) {
  const [enabled, setEnabledState] = useState(() => String(store.get<unknown>(PREF_KEY, 1)) !== "0");
  const [status, setStatus] = useState<PhoneStatus>("off");
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<SipLogin | null>(null);
  const [call, setCall] = useState<PhoneCall | null>(null);
  const [quality, setQuality] = useState<CallQuality | null>(null);
  const [log, setLog] = useState<CallLogEntry[]>([]);
  const [seenAt, setSeenAt] = useState(0);
  const [lastEnded, setLastEnded] = useState<CallLogEntry | null>(null);
  const [media, setMedia] = useState<CallMedia>({ local: null, remote: null });
  /** My camera track while it is on (stopped when turned off or the call ends), and a shared screen. */
  const camTrack = useRef<MediaStreamTrack | null>(null);
  const screenTrack = useRef<MediaStreamTrack | null>(null);
  const ua = useRef<JsSIP.UA | null>(null);
  const requestedVideo = useRef<string | null>(null);
  const session = useRef<RTCSession | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playBlocked, setPlayBlocked] = useState(false);
  const resumeAudio = useCallback((useDefault = false) => {
    const el = audio.current;
    if (!el?.srcObject) return;
    if (useDefault) void routeOutput(el, null);
    void el.play().then(() => setPlayBlocked(false)).catch(() => {
      if (el.srcObject && el.paused) setPlayBlocked(true);
    });
  }, []);
  const ring = useRef(tone(RING));
  const ringback = useRef(tone(RINGBACK));
  useEffect(() => {
    // Prime the same context we will ring on. Mobile browsers require a user gesture.
    const prime = () => { if (available && enabled) void ring.current.unlock().catch(() => {}); };
    document.addEventListener("pointerup",prime);
    document.addEventListener("keydown",prime);
    return () => {
      document.removeEventListener("pointerup",prime);
      document.removeEventListener("keydown",prime);
      ring.current.stop();
    };
  },[available,enabled]);
  const [attempt, setAttempt] = useState(0);
  const logKey = login && !isPhoneApp ? `zc.calls.${tid}.${login.extension}` : null;

  if (!audio.current && typeof document !== "undefined") {
    audio.current = document.createElement("audio");
    audio.current.autoplay = true;
  }

  useEffect(() => {
    if (!logKey) return;
    setLog(store.get<CallLogEntry[]>(logKey, []));
    setSeenAt(store.get<number>(`${logKey}.seen`, 0));
  }, [logKey]);

  const addLog = useCallback((e: CallLogEntry) => {
    setLastEnded(e);
    setLog((l) => {
      const next = [e, ...l.filter((x) => x.id !== e.id)].slice(0, 100);
      if (logKey) store.set(logKey, next);
      return next;
    });
  }, [logKey]);

  const finish = useRef<((cause?: string) => void) | null>(null);
  const terminate = useCallback((s: RTCSession | null, decline = false) => {
    if (!s || s !== session.current) return;
    try {
      if (!s.isEnded()) s.terminate(decline ? { status_code: 603, reason_phrase: "Decline" } : undefined);
    } catch {
      // The transport may have closed while the user pressed End.
      s.connection?.close();
    } finally {
      if (session.current === s) finish.current?.();
    }
  }, []);

  const attach = useCallback(
    (s: RTCSession, direction: PhoneCall["direction"], dialled?: string, dialledName?: string, videoOffered = false) => {
      if (s.isEnded()) return;
      session.current = s;
      let finished = false;
      const current = () => !finished && session.current === s;
      const patch = (p: Partial<PhoneCall>) => {
        if (current()) setCall(c => c?.id === s.id ? { ...c, ...p } : c);
      };
      setPlayBlocked(false);
      // The public pilot has a single TURN endpoint. Once a relay is ready,
      // other offline interfaces must not hold up an audio INVITE or answer.
      if (publicPilot && !videoOffered) {
        s.on("icecandidate", ({ candidate, ready }) => {
          if (candidate.type === "relay" || / typ relay(?: |$)/.test(candidate.candidate)) {
            window.setTimeout(() => {
              if (session.current === s && !s.isEnded()) ready();
            }, 80);
          }
        });
      }
      let peer = dialled ?? s.remote_identity?.uri?.user ?? "unknown";
      let peerName = dialledName || s.remote_identity?.display_name || null;
      const startedAt = Date.now();
      let answeredAt: number | null = null;
      let declinedByMe = false;
      let statsTimer: ReturnType<typeof setInterval> | null = null;
      setQuality(null);
      setCall({ id: s.id, direction, peer, peerName, state: direction === "incoming" ? "ringing" : "dialing", startedAt, answeredAt: null, muted: false, held: false, mic: null, videoOffered, video: { local: false, remote: false, screen: false } });
      setMedia({ local: null, remote: null });
      // getUserMedia's own error says whether the microphone is missing, blocked or busy.
      let micError: string | null = null;
      s.on("getusermediafailed", (e: unknown) => {
        micError = (e as { name?: string } | null)?.name ?? "Error";
      });
      const readMic = () => {
        const t = s.connection?.getSenders().find((x) => x.track?.kind === "audio")?.track;
        if (t) patch({ mic: { label: t.label || "Microphone", test: isTestDevice(t.label) } });
      };

      if (direction === "incoming") {
        ring.current.start();
        // A native host (desktop app) shows its own alert and ring window instead.
        if (typeof document !== "undefined" && document.hidden && !hostHandlesAlerts() && "Notification" in window && Notification.permission === "granted") {
          try {
            if (isPhoneApp && "serviceWorker" in navigator) {
              let ended=false;
              const tag="zc-incoming";
              const dismiss = () => {
                ended=true;
                void navigator.serviceWorker.getRegistration().then(reg=>reg?.getNotifications({tag}))
                  .then(list=>list?.forEach(n=>n.close())).catch(()=>{});
              };
              for (const event of ["ended", "failed", "confirmed"] as const) s.on(event,dismiss);
              void phoneWorker().then(()=>navigator.serviceWorker.ready).then(async reg=>{
                if (ended || !document.hidden || (await reg.getNotifications({tag})).length) return;
                await reg.showNotification("Incoming call", {body:"Open ZenConnect to answer",tag,
                  icon:"/phone/app/192.png",requireInteraction:true});
                if(ended) dismiss();
              }).catch(()=>{});
            } else {
            const n = new Notification("Incoming call", { body: peerName ? `${peerName} (${peer})` : peer, tag: "zc-call", requireInteraction: true });
            n.onclick = () => { window.focus(); n.close(); };
            s.on("ended", () => n.close());
            s.on("failed", () => n.close());
            s.on("confirmed", () => n.close());
            }
          } catch {
            /* notifications unavailable */
          }
        }
      } else ringback.current.start();

      // Which way video flows, from the negotiated direction and whether the remote track has frames.
      let lastRemote: MediaStreamTrack | null = null;
      const readVideo = () => {
        const pc = s.connection;
        if (!pc || session.current !== s) return;
        const t = videoTransceiver(pc);
        const dir = t?.currentDirection ?? null;
        const rt = t?.receiver.track ?? null;
        const remote = !!rt && rt.readyState === "live" && !rt.muted && (dir === "sendrecv" || dir === "recvonly");
        const lt = t?.sender.track ?? null;
        const local = !!lt && lt.readyState === "live" && (dir === "sendrecv" || dir === "sendonly" || t?.direction === "sendrecv");
        const screen = !!lt && lt === screenTrack.current;
        if (rt && rt !== lastRemote) {
          lastRemote = rt;
          rt.addEventListener("mute", readVideo);
          rt.addEventListener("unmute", readVideo);
          rt.addEventListener("ended", readVideo);
        }
        setMedia((m) => {
          const nextRemote = remote && rt ? (m.remote?.getVideoTracks()[0] === rt ? m.remote : new MediaStream([rt])) : null;
          const nextLocal = local && lt ? (m.local?.getVideoTracks()[0] === lt ? m.local : new MediaStream([lt])) : null;
          return nextRemote === m.remote && nextLocal === m.local ? m : { remote: nextRemote, local: nextLocal };
        });
        setCall((c) => (c?.id === s.id && (c.video.local !== local || c.video.remote !== remote || c.video.screen !== screen) ? { ...c, video: { local, remote, screen } } : c));
      };
      (s as unknown as { __readVideo: () => void }).__readVideo = readVideo;
      const playRemote = () => {
        const pc = s.connection;
        if (!pc || !audio.current) return;
        const track = pc.getReceivers().find(r => r.track?.kind === "audio" && r.track.readyState === "live")?.track;
        if (track && session.current === s) {
          const prior = audio.current.srcObject as MediaStream | null;
          if (prior?.getAudioTracks()[0] !== track) {
            audio.current.srcObject = new MediaStream([track]);
            void routeOutput(audio.current, audioPrefs().output);
            track.addEventListener("unmute", () => { if (session.current === s) resumeAudio(); });
          }
          resumeAudio();
        }
        readVideo();
      };
      const watch = (pc: RTCPeerConnection) => {
        pc.addEventListener("track", playRemote);
        pc.addEventListener("signalingstatechange", () => pc.signalingState === "stable" && setTimeout(readVideo, 0));
      };
      // Outbound JsSIP creates the peer before UA.call returns.
      if (s.connection) watch(s.connection);
      else s.on("peerconnection", ({ peerconnection }) => watch(peerconnection));
      // Early media (183 with SDP): the network plays its own ringback or announcement.
      s.on("progress", (e: { originator: string; response?: { status_code?: number; body?: string } }) => {
        if (!current() || answeredAt) return;
        if (e.originator === "remote" && e.response?.status_code === 180) patch({ ringingRemote: true });
        if (e.originator === "remote" && e.response?.body) {
          ringback.current.stop();
          playRemote();
        }
      });
      const startStats = () => {
        const prev = { lost: 0, received: 0 };
        statsTimer = setInterval(() => {
          const pc = s.connection;
          if (pc) readQuality(pc, prev).then(q => { if (session.current === s) setQuality(q); }).catch(() => {});
        }, 750);
      };
      s.on("accepted", () => {
        if (!current()) return;
        ring.current.stop();
        ringback.current.stop();
        playRemote();
      });
      s.on("confirmed", () => {
        if (!current() || answeredAt) return;
        ring.current.stop();
        ringback.current.stop();
        playRemote();
        answeredAt = Date.now();
        patch({ state: "talking", answeredAt, answering: false });
        readMic();
        const vt = s.connection && videoTransceiver(s.connection);
        if (vt?.sender.track?.kind === "video") camTrack.current = vt.sender.track;
        readVideo();
        if (!statsTimer) startStats();
      });
      const updateHold = () => {
        const { local, remote } = s.isOnHold();
        patch({ held: local, remoteHeld: remote });
      };
      s.on("hold", updateHold);
      s.on("unhold", updateHold);
      s.on("muted", () => patch({ muted: true }));
      s.on("unmuted", () => patch({ muted: false }));
      // After a transfer the phone system names the new party in an in-dialog UPDATE or
      // re-INVITE (P-Asserted-Identity or Remote-Party-ID); show it and log it.
      const onIdentity = (e: { request?: { getHeader(name: string): string | undefined } }) => {
        const id = parseIdentity(e.request?.getHeader("P-Asserted-Identity") ?? e.request?.getHeader("Remote-Party-ID"));
        if (!id || (id.peer === peer && id.peerName === peerName)) return;
        peer = id.peer;
        peerName = id.peerName;
        patch({ peer, peerName });
      };
      s.on("update", onIdentity as never);
      s.on("reinvite", onIdentity as never);
      const end = (cause?: string) => {
        if (finished) return;
        finished = true;
        if (statsTimer) clearInterval(statsTimer);
        if (session.current === s) {
          ring.current.stop();
          ringback.current.stop();
          if (audio.current) audio.current.srcObject = null;
          finish.current = null;
          session.current = null;
          setQuality(null);
          setPlayBlocked(false);
          camTrack.current?.stop();
          screenTrack.current?.stop();
          camTrack.current = null;
          screenTrack.current = null;
          setMedia({ local: null, remote: null });
        }
        s.connection?.getSenders().forEach((x) => x.track?.stop());
        setCall((c) => (c?.id === s.id ? null : c));
        const seconds = answeredAt ? Math.round((Date.now() - answeredAt) / 1000) : 0;
        let result: CallResult;
        let reason: string | undefined;
        if (answeredAt) result = "answered";
        else if (direction === "incoming") result = declinedByMe ? "declined" : "missed";
        else ({ result, reason } = failText(cause));
        let mic: MicIssue | undefined;
        if (micError && !answeredAt) {
          result = "failed";
          if (videoOffered && (direction==="outgoing" || requestedVideo.current===s.id)) {
            reason = "Couldn’t start video. Check camera and microphone access or try an audio call.";
          } else {
            mic = micIssue(micError);
            reason = micProblem(mic);
          }
        }
        addLog({ id: s.id, direction, peer, peerName, at: startedAt, seconds, result, reason, ...(mic ? { micIssue: mic } : {}) });
      };
      finish.current = end;
      s.on("ended", () => end());
      s.on("failed", (e: { cause?: string; originator?: string }) => {
        const cause = e.originator === "local" && e.cause === JsSIP.C.causes.CANCELED ? JsSIP.C.causes.CANCELED : e.cause;
        // JsSIP emits "failed" just before "getusermediafailed", which carries the error name: wait for it.
        if (cause === JsSIP.C.causes.USER_DENIED_MEDIA_ACCESS) setTimeout(() => end(cause), 0);
        else end(cause);
      });
      (s as unknown as { __decline: () => void }).__decline = () => { declinedByMe = true; };
    },
    [addLog],
  );

  // Fetch the SIP login for the user's own extension.
  useEffect(() => {
    if (!available || !enabled) {
      setLogin(null);
      setStatus("off");
      return;
    }
    let cancelled = false;
    setStatus("connecting");
    setError(null);
    api<SipLogin>(`/tenants/${tid}/agent/sip`)
      .then((l) => !cancelled && setLogin(l))
      .catch((e) => {
        if (cancelled) return;
        setStatus("failed");
        setError(e instanceof Error ? e.message : "Could not load your phone login");
      });
    return () => {
      cancelled = true;
    };
  }, [tid, available, enabled, attempt]);

  // Rotate short-lived TURN credentials without unregistering or ending a call.
  const turn = useRef<RTCIceServer[]>([]);
  useEffect(() => {
    turn.current = login?.ice_servers ?? [];
    if (!login || !turn.current.length) return;
    let disposed = false, pending = false, last = Date.now();
    async function renew() {
      if (disposed || pending || Date.now() - last < 25 * 60_000) return;
      pending = true;
      try {
        const next = await api<SipLogin>("/tenants/" + tid + "/agent/sip");
        if (!disposed && next.extension === login?.extension && next.ice_servers?.length) {
          turn.current = next.ice_servers;
          last = Date.now();
        }
      } catch { /* Retain the previous relay until retry. */ }
      finally { pending = false; }
    }
    const timer = window.setInterval(renew, 60_000);
    window.addEventListener("online", renew);
    document.addEventListener("visibilitychange", renew);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("online", renew);
      document.removeEventListener("visibilitychange", renew);
    };
  }, [tid, login]);

  // Register with the SIP edge.
  useEffect(() => {
    if (!login) return;
    const url = login.wss_url ?? `wss://${location.host}/sip/ws`;
    let u: JsSIP.UA;
    try {
      u = new JsSIP.UA({
        sockets: [new JsSIP.WebSocketInterface(url)],
        uri: `sip:${login.extension}@${login.sip_domain}`,
        authorization_user: login.extension,
        realm: login.sip_domain,
        ha1: login.ha1,
        display_name: login.display_name,
        register: true,
        register_expires: 300,
        session_timers: false,
        user_agent: isPhoneApp ? "ZenConnect-Phone" : "ZenConnect-Console",
        connection_recovery_min_interval: 2,
        connection_recovery_max_interval: 30,
      });
    } catch (e) {
      setStatus("failed");
      setError(e instanceof Error ? e.message : "Phone setup failed");
      return;
    }
    ua.current = u;
    setStatus("connecting");
    u.on("registered", () => {
      if (ua.current !== u) return;
      setStatus("ready");
      setError(null);
    });
    u.on("unregistered", () => ua.current === u && setStatus((s) => (s === "ready" ? "connecting" : s)));
    u.on("registrationFailed", (e: { cause?: string }) => {
      if (ua.current !== u) return;
      setStatus("failed");
      setError(e.cause === "Authentication Error" ? "The phone system did not accept your extension's login." : `Could not register (${e.cause ?? "unknown"}).`);
    });
    u.on("connected", () => ua.current === u && setError(null));
    u.on("disconnected", () => {
      if (ua.current !== u) return;
      // JsSIP keeps retrying; show why we are not ready meanwhile.
      setStatus("failed");
      setError(`Can't reach the phone system (${url}). Retrying…`);
    });
    u.on("newRTCSession", (e: RTCSessionEvent) => {
      if (e.originator !== "remote") return;
      if (ua.current !== u) { e.session.terminate({ status_code: 480 }); return; }
      if (session.current) {
        // One call at a time in the browser; a second caller gets busy and shows as missed.
        const s = e.session;
        addLog({ id: s.id, direction: "incoming", peer: s.remote_identity?.uri?.user ?? "unknown", peerName: s.remote_identity?.display_name || null, at: Date.now(), seconds: 0, result: "missed", reason: "You were on another call" });
        s.terminate({ status_code: 486, reason_phrase: "Busy Here" });
        return;
      }
      attach(e.session, "incoming", undefined, undefined, hasVideo((e.request as unknown as { body?: string } | undefined)?.body));
    });
    const leave = (e: PageTransitionEvent) => {
      if (ua.current !== u) return;
      terminate(session.current);
      if (e.persisted) u.unregister();
      else u.stop();
    };
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted && ua.current === u) u.register();
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    u.start();
    return () => {
      ring.current.stop();
      ringback.current.stop();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", restore);
      terminate(session.current);
      u.stop();
      ua.current = null;
      setCall(null);
      setStatus("off");
    };
  }, [login, attach, addLog, terminate]);

  const mediaOptions = (video = false) => ({
    mediaConstraints: { audio: micConstraints(), video: video ? cameraConstraints() : false },
    pcConfig: { iceServers: turn.current, iceTransportPolicy: (publicPilot && turn.current.length ? "relay" : "all") as RTCIceTransportPolicy },
    rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: video },
  });

  /** Sends a re-INVITE with the connection's current tracks (JsSIP builds the offer). */
  function renegotiate(s: RTCSession): Promise<void> {
    return new Promise((resolve, reject) => {
      const ok = s.renegotiate({ rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: true } } as never, () => resolve());
      if (!ok) reject(new Error("The call is busy changing media. Try again in a moment."));
    });
  }

  /** Puts a video track on the call (or takes it off with null), adding a video line if there is none. */
  async function sendVideo(track: MediaStreamTrack | null) {
    const s = session.current;
    const pc = s?.connection;
    if (!s || !pc || !s.isEstablished()) throw new Error("No call in progress");
    const t = videoTransceiver(pc);
    let needOffer = false;
    if (track) {
      if (t) {
        await t.sender.replaceTrack(track);
        if (t.direction !== "sendrecv") {
          t.direction = "sendrecv";
          needOffer = true;
        }
      } else {
        pc.addTrack(track, new MediaStream([track]));
        needOffer = true;
      }
    } else if (t) {
      await t.sender.replaceTrack(null);
      if (t.direction !== "recvonly") {
        t.direction = "recvonly";
        needOffer = true;
      }
    }
    if (needOffer) await renegotiate(s);
    (s as unknown as { __readVideo?: () => void }).__readVideo?.();
  }

  const missed = log.filter((e) => e.result === "missed" && e.at > seenAt).length;

  return {
    enabled,
    status,
    error,
    extension: login?.extension ?? null,
    internal: login?.internal ?? [],
    call,
    quality,
    playBlocked,
    resumeAudio,
    async unregisterPhone(){
      const current=ua.current;
      if (!current?.isRegistered() || session.current) return;
      // Let the REGISTER with zero expiry reach the switch before leaving the page.
      await new Promise<void>(resolve=>{
        const timer=window.setTimeout(resolve,1800);
        current.once("unregistered",()=>{clearTimeout(timer);resolve();});
        current.unregister();
      });
    },
    unlockRinger: () => ring.current.unlock(),
    testRinger() {
      if(session.current) return;
      const preview=tone(RING);
      preview.start();
      window.setTimeout(()=>preview.stop(),1400);
    },
    log,
    missed,
    lastEnded,
    setEnabled: (on: boolean) => {
      store.set(PREF_KEY, on ? 1 : 0);
      setEnabledState(on);
    },
    retry: () => setAttempt((n) => n + 1),
    markMissedSeen() {
      const now = Date.now();
      setSeenAt(now);
      if (logKey) store.set(`${logKey}.seen`, now);
    },
    clearLog() {
      setLog([]);
      if (logKey) store.set(logKey, []);
    },
    media,
    resumeOffer(attempt:string) {
      if (!ua.current || status !== "ready" || !login || session.current || !/^[0-9a-f-]{36}$/.test(attempt))
        throw new Error("This phone is not ready to answer.");
      const s=ua.current.call(`sip:*981*${attempt}@${login.sip_domain}`,mediaOptions(false));
      attach(s,"outgoing","Incoming call","ZenConnect",false);
    },
    dial(target: string, name?: string, opts: { video?: boolean } = {}) {
      if (!ua.current || status !== "ready" || !login) throw new Error("The browser phone is not connected");
      if (session.current) throw new Error("Finish the current call first");
      const outside = publicPilot ? saudiDial(target, pilotPrefix) : null;
      const clean = outside ?? dialDigits(target);
      if (clean === login.extension) throw new Error("That is your own extension.");
      if (publicPilot) {
        if (opts.video) throw new Error("Use Meet for video. This line supports voice calls.");
        if (!outside && !(login.extension==="1002" && clean==="8099") && !login.internal?.some(x=>x.extension===clean))
          throw new Error("Enter a colleague’s extension or a Saudi mobile or landline number.");
      }
      const s = ua.current.call(`sip:${clean}@${login.sip_domain}`, mediaOptions(!!opts.video));
      attach(s, "outgoing", clean, name, !!opts.video);
    },
    /** Answers; with video it also turns my camera on (the caller's video shows either way). */
    answer(opts: { video?: boolean } = {}) {
      const s = session.current;
      if (!s || s.id !== call?.id || call.direction !== "incoming" || !s.isInProgress()) return;
      ring.current.stop();
      if (call.answering) return;
      requestedVideo.current = opts.video ? s.id : null;
      s.answer(mediaOptions(!!opts.video));
      setCall(c => c?.id === s.id && c.state === "ringing" ? { ...c, answering: true } : c);
    },
    /** Turns my camera on or off mid-call (a re-INVITE adds the video line the first time). */
    async setCamera(on: boolean) {
      if (on) {
        const stream = await navigator.mediaDevices.getUserMedia({ video: cameraConstraints() });
        const track = stream.getVideoTracks()[0]!;
        if (!call || session.current?.id!==call.id) { track.stop(); return; }
        track.contentHint = "motion";
        try {
          await sendVideo(track);
        } catch (e) {
          track.stop();
          throw e;
        }
        camTrack.current?.stop();
        camTrack.current = track;
        screenTrack.current?.stop();
        screenTrack.current = null;
      } else {
        await sendVideo(null);
        camTrack.current?.stop();
        camTrack.current = null;
        screenTrack.current?.stop();
        screenTrack.current = null;
      }
    },
    /** Shares a screen or window instead of the camera; stopping it goes back to the camera if it was on. */
    async shareScreen(on: boolean) {
      if (on) {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
        const track = stream.getVideoTracks()[0]!;
        if (!call || session.current?.id!==call.id) { track.stop(); return; }
        track.contentHint = "detail";
        screenTrack.current = track;
        try { await sendVideo(track); }
        catch(e) {
          track.stop();
          if (screenTrack.current===track) screenTrack.current=null;
          throw e;
        }
        track.addEventListener("ended", () => {
          if (screenTrack.current !== track) return;
          screenTrack.current = null;
          void sendVideo(camTrack.current && camTrack.current.readyState === "live" ? camTrack.current : null).catch(() => {});
        });
      } else {
        const t = screenTrack.current;
        screenTrack.current = null;
        t?.stop();
        await sendVideo(camTrack.current && camTrack.current.readyState === "live" ? camTrack.current : null);
      }
    },
    decline() {
      const s = session.current;
      if (!s || s.id !== call?.id || call.direction !== "incoming" || !s.isInProgress()) return;
      ring.current.stop();
      (s as unknown as { __decline?: () => void }).__decline?.();
      terminate(s, true);
    },
    hangup() {
      if (call?.id === session.current?.id) terminate(session.current);
    },
    toggleMute() {
      const s = session.current;
      if (!s) return;
      if (s.isMuted().audio) s.unmute({ audio: true });
      else s.mute({ audio: true });
    },
    toggleHold() {
      const s = session.current;
      if (!s) return;
      if (!call || call.id !== s.id || call.holdPending || !s.isEstablished()) return;
      const resume = s.isOnHold().local;
      const pending = (holdPending?: PhoneCall["holdPending"]) => {
        setCall(c => c?.id === s.id ? { ...c, holdPending } : c);
      };
      // Wait for the SIP answer before offering the opposite action. JsSIP
      // silently rejects a second re-INVITE while the first one is in flight.
      pending(resume ? "resuming" : "holding");
      const done = () => pending();
      const accepted = resume ? s.unhold({}, done) : s.hold({}, done);
      if (!accepted) done();
    },
    dtmf(tone: string) {
      const s = session.current;
      if (s?.isEstablished()) s.sendDTMF(tone, { transportType: "RFC2833" } as never);
    },
    /** Blind transfer (SIP REFER). Resolves when the phone system accepts it; the call then ends here. */
    transfer(target: string): Promise<void> {
      const s = session.current;
      if (!s || !login) return Promise.reject(new Error("No call to transfer"));
      const clean = target.replace(/[\s()-]/g, "");
      return new Promise((resolve, reject) => {
        s.refer(`sip:${clean}@${login.sip_domain}`, {
          eventHandlers: {
            accepted: () => { resolve(); terminate(s); },
            failed: () => reject(new Error("The transfer was refused")),
            requestFailed: () => reject(new Error("The transfer was refused")),
          },
        } as never);
      });
    },
  };
}

export type Softphone = ReturnType<typeof useSoftphone>;
