import { isPhoneApp, phoneWorker } from "./phone-app";
import { Conference } from "./phone-conference";
import { answeredElsewhere, isLive, isRinging, MAX_CALLS, nextInFront, readSaved, ringMode, waitingCalls, type SavedCall, type SavedPhone } from "./phone-calls";
import { rebuild, reconnect, replacesOf, sipCallId, snapshot } from "./phone-resume";
import { publicPilot, pilotPrefix } from "./pilot";
import { saudiDial, dialDigits } from "./saudi-dial";
import { useCallback, useEffect, useRef, useState } from "react";
import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import type { RTCSessionEvent } from "jssip/lib/UA";
import { api, PlainError, post } from "@/lib/api";
import { estimateMos, gradeOf, parseIdentity, type Grade } from "./sip-utils";
import { hostHandlesAlerts } from "./host-bridge";
import { audioPrefs, isTestDevice, micConstraints, micIssue, micProblem, routeOutput, type MicIssue } from "./audio";

/**
 * Browser softphone (WebRTC over SIP WebSocket) for the signed-in user's own extension.
 * The server hands out the extension's HA1 for this one user; JsSIP answers digest
 * challenges with it, so the plain SIP password never reaches the browser.
 *
 * One instance runs for the whole console (PhoneProvider), so calls ring on any page.
 *
 * It holds several calls at once (up to MAX_CALLS): one is in front (`call`), the others are on hold or
 * waiting (`calls`, `waiting`). Answering, dialling or resuming one puts the others on hold. Calls can be
 * joined in a conference this browser mixes (phone-conference.ts), handed over with an attended transfer,
 * or parked by the phone system. Answered calls survive a page refresh (phone-resume.ts).
 * Call history is the phone system's (lib/call-history.ts), the same on every device.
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
  /** Joined with other calls in a conference on this phone. */
  inConference?: boolean;
  /** Placed to ask someone before handing them this other call (attended transfer). */
  consultOf?: string | null;
  /** Being picked up again after a page refresh. */
  resuming?: boolean;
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

export type CallResult = "answered" | "missed" | "answered_elsewhere" | "declined" | "no_answer" | "busy" | "failed";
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

/** One call as the phone runs it (what React shows of it is a PhoneCall). */
interface Line {
  s: RTCSession;
  audio: HTMLAudioElement;
  /** My camera track while it is on (stopped when turned off or the call ends), and a shared screen. */
  cam: MediaStreamTrack | null;
  screen: MediaStreamTrack | null;
  /** The network plays its own ringback or announcement. */
  earlyMedia: boolean;
  wantsVideo: boolean;
  declined: boolean;
  /** Why an answered call could not be picked up after a page refresh. */
  lost: string | null;
  readVideo(): void;
  finish(cause?: string): void;
  onEnd: Array<() => void>;
}

const NO_MEDIA: CallMedia = { local: null, remote: null };
const WAITING_KEY = "zc.phone.waiting";
/** sessionStorage: this tab only, read once by the page that replaces this one. */
const SAVED_KEY = "zc.phone.calls";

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

/** Another call while you talk: two soft beeps every 4 s. */
const WAITING: Cadence = { freqs: [440], on: [0, 0.18], period: 4, level: 0.04 };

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
      } catch { return Promise.reject(new PlainError("Audio unavailable")); }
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

function newAudio(): HTMLAudioElement {
  const el = document.createElement("audio");
  el.autoplay = true;
  return el;
}

export function useSoftphone(tid: string, available: boolean) {
  const [enabled, setEnabledState] = useState(() => String(store.get<unknown>(PREF_KEY, 1)) !== "0");
  const [status, setStatus] = useState<PhoneStatus>("off");
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<SipLogin | null>(null);
  const [calls, setCalls] = useState<PhoneCall[]>([]);
  const [front, setFrontState] = useState<string | null>(null);
  const [qualities, setQualities] = useState<Record<string, CallQuality>>({});
  const [medias, setMedias] = useState<Record<string, CallMedia>>({});
  const [lastEnded, setLastEnded] = useState<CallLogEntry | null>(null);
  const [callWaiting, setCallWaitingState] = useState(() => store.get<boolean>(WAITING_KEY, true) !== false);
  const waitingOn = useRef(callWaiting);
  const [playBlocked, setPlayBlocked] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ua = useRef<JsSIP.UA | null>(null);
  const lines = useRef(new Map<string, Line>());
  // The truth between renders: JsSIP events arrive faster than React commits.
  const callsNow = useRef<PhoneCall[]>([]);
  const frontNow = useRef<string | null>(null);
  const conference = useRef<Conference | null>(null);
  /** A conference put on hold: resuming any of its calls joins them again. */
  const heldConference = useRef<string[]>([]);
  const spareAudio = useRef<HTMLAudioElement[]>([]);
  const ring = useRef(tone(RING));
  const waitTone = useRef(tone(WAITING));
  const ringback = useRef(tone(RINGBACK));
  const playing = useRef({ ring: false, waiting: false, ringback: false });

  // One audio element per call; the first is made with the page, so a phone browser has it ready.
  if (!spareAudio.current.length && !lines.current.size && typeof document !== "undefined") spareAudio.current.push(newAudio());

  const lineOf = (id: string | null | undefined) => (id ? lines.current.get(id) ?? null : null);
  const callOf = (id: string | null | undefined) => (id ? callsNow.current.find((c) => c.id === id) ?? null : null);

  /** Rings, beeps and ringback follow from the calls there are. */
  const sound = useCallback(() => {
    const list = callsNow.current;
    const mode = ringMode(list);
    const want = { ring: mode === "ring", waiting: mode === "waiting", ringback: list.some((c) => c.state === "dialing" && !lines.current.get(c.id)?.earlyMedia) };
    // Stop only what plays: stopping also closes the sound a click has unlocked for the next ring.
    for (const [k, t] of [["ring", ring], ["waiting", waitTone], ["ringback", ringback]] as const) {
      if (want[k] === playing.current[k]) continue;
      if (want[k]) t.current.start(); else t.current.stop();
      playing.current[k] = want[k];
    }
  }, []);
  const setFront = useCallback((id: string | null) => {
    frontNow.current = id;
    setFrontState(id);
  }, []);
  const change = useCallback((fn: (list: PhoneCall[]) => PhoneCall[]) => {
    const next = fn(callsNow.current);
    if (next === callsNow.current) return;
    callsNow.current = next;
    if (!next.some((c) => c.id === frontNow.current)) setFront(nextInFront(next));
    setCalls(next);
    sound();
  }, [setFront, sound]);
  const patchCall = useCallback((id: string, p: Partial<PhoneCall>) => {
    change((l) => (l.some((c) => c.id === id) ? l.map((c) => (c.id === id ? { ...c, ...p } : c)) : l));
  }, [change]);

  const resumeAudio = useCallback((useDefault = false) => {
    for (const { audio: el } of lines.current.values()) {
      if (!el.srcObject) continue;
      if (useDefault) void routeOutput(el, null);
      void el.play().then(() => setPlayBlocked(false)).catch(() => {
        if (el.srcObject && el.paused) setPlayBlocked(true);
      });
    }
  }, []);
  useEffect(() => {
    // Prime the same context we will ring on. Mobile browsers require a user gesture.
    const prime = () => { if (available && enabled && !ringMode(callsNow.current)) void ring.current.unlock().catch(() => {}); };
    document.addEventListener("pointerup",prime);
    document.addEventListener("keydown",prime);
    return () => {
      document.removeEventListener("pointerup",prime);
      document.removeEventListener("keydown",prime);
      ring.current.stop();
    };
  },[available,enabled]);

  // Earlier versions kept a call log in this browser. The phone system's history replaced it.
  useEffect(() => {
    if (!login) return;
    try {
      const key = `zc.calls.${tid}.${login.extension}`;
      localStorage.removeItem(key);
      localStorage.removeItem(`${key}.seen`);
    } catch { /* private mode */ }
  }, [login, tid]);

  // ---- conference and hold -------------------------------------------------------------------

  /** Takes calls out of the conference (all of them without an id). It ends when one call is left. */
  const leaveConference = useCallback(async (id?: string) => {
    const conf = conference.current;
    if (!conf) return;
    const left = id ? conf.members.filter((m) => m !== id) : [];
    if (left.length >= 2 && id) {
      patchCall(id, { inConference: false });
      await conf.remove(id);
      return;
    }
    conference.current = null;
    const members = conf.members;
    const muted = members.some((m) => callsNow.current.find((c) => c.id === m)?.muted);
    change((l) => l.map((c) => (c.inConference ? { ...c, inConference: false } : c)));
    await conf.close();
    // My mute was on the shared microphone; carry it over to the calls that go on.
    for (const m of members) {
      const s = lines.current.get(m)?.s;
      if (muted && s && !s.isEnded() && !s.isMuted().audio) s.mute({ audio: true });
    }
  }, [change, patchCall]);

  /** Holds or resumes one call and waits until the phone system has done it. */
  const setHold = useCallback(async (id: string, on: boolean) => {
    const line = lines.current.get(id);
    if (!line?.s.isEstablished() || line.s.isOnHold().local === on) return;
    patchCall(id, { holdPending: on ? "holding" : "resuming" });
    try {
      // JsSIP refuses a second re-INVITE while one is in flight (the call was only just answered, or resumed).
      for (let i = 0; !(line.s as unknown as { isReadyToReOffer(): boolean }).isReadyToReOffer(); i++) {
        if (i >= 50 || line.s.isEnded()) throw new PlainError("The call is busy. Try again in a moment.");
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(resolve, 8000);
        const done = () => { window.clearTimeout(timer); resolve(); };
        line.onEnd.push(done);
        const accepted = on ? line.s.hold({}, done) : line.s.unhold({}, done);
        if (!accepted) { window.clearTimeout(timer); reject(new PlainError("The call is busy. Try again in a moment.")); }
      });
    } finally {
      patchCall(id, { holdPending: undefined });
    }
  }, [patchCall]);

  /** Puts every other call on hold before one comes to the front. */
  const holdOthers = useCallback(async (keep: string | null) => {
    const conf = conference.current;
    if (conf && !(keep && conf.members.includes(keep))) {
      heldConference.current = conf.members;
      await leaveConference();
    }
    const others = callsNow.current.filter((c) => c.id !== keep && c.state === "talking" && !c.held && !c.inConference);
    await Promise.all(others.map((c) => setHold(c.id, true)));
  }, [leaveConference, setHold]);

  const terminate = useCallback((s: RTCSession | null | undefined, decline = false) => {
    if (!s) return;
    try {
      if (!s.isEnded()) s.terminate(decline ? { status_code: 603, reason_phrase: "Decline" } : undefined);
    } catch {
      // The transport may have closed while the user pressed End.
      s.connection?.close();
    } finally {
      lines.current.get(s.id)?.finish();
    }
  }, []);

  const attach = useCallback(
    (s: RTCSession, direction: PhoneCall["direction"], o: { dialled?: string; name?: string; video?: boolean; consultOf?: string | null; saved?: SavedCall } = {}) => {
      if (s.isEnded()) return;
      const id = s.id;
      const videoOffered = !!o.video;
      const audio = spareAudio.current.pop() ?? newAudio();
      let finished = false;
      const patch = (p: Partial<PhoneCall>) => { if (!finished) patchCall(id, p); };
      setPlayBlocked(false);
      // The public pilot has a single TURN endpoint. Once a relay is ready,
      // other offline interfaces must not hold up an audio INVITE or answer.
      if (publicPilot && !videoOffered) {
        s.on("icecandidate", ({ candidate, ready }) => {
          if (candidate.type === "relay" || / typ relay(?: |$)/.test(candidate.candidate)) {
            window.setTimeout(() => {
              if (!finished && !s.isEnded()) ready();
            }, 80);
          }
        });
      }
      let peer = o.saved?.peer ?? o.dialled ?? s.remote_identity?.uri?.user ?? "unknown";
      let peerName = o.saved ? o.saved.peerName : o.name || s.remote_identity?.display_name || null;
      const startedAt = o.saved?.startedAt ?? Date.now();
      let answeredAt: number | null = o.saved?.answeredAt ?? null;
      let statsTimer: ReturnType<typeof setInterval> | null = null;
      // getUserMedia's own error says whether the microphone is missing, blocked or busy.
      let micError: string | null = null;
      s.on("getusermediafailed", (e: unknown) => {
        micError = (e as { name?: string } | null)?.name ?? "Error";
      });
      const readMic = () => {
        const t = s.connection?.getSenders().find((x) => x.track?.kind === "audio")?.track;
        if (t) patch({ mic: { label: t.label || "Microphone", test: isTestDevice(t.label) } });
      };

      // Which way video flows, from the negotiated direction and whether the remote track has frames.
      let lastRemote: MediaStreamTrack | null = null;
      const readVideo = () => {
        const pc = s.connection;
        if (!pc || finished) return;
        const t = videoTransceiver(pc);
        const dir = t?.currentDirection ?? null;
        const rt = t?.receiver.track ?? null;
        const remote = !!rt && rt.readyState === "live" && !rt.muted && (dir === "sendrecv" || dir === "recvonly");
        const lt = t?.sender.track ?? null;
        const local = !!lt && lt.readyState === "live" && (dir === "sendrecv" || dir === "sendonly" || t?.direction === "sendrecv");
        const screen = !!lt && lt === line.screen;
        if (rt && rt !== lastRemote) {
          lastRemote = rt;
          rt.addEventListener("mute", readVideo);
          rt.addEventListener("unmute", readVideo);
          rt.addEventListener("ended", readVideo);
        }
        setMedias((all) => {
          const m = all[id] ?? NO_MEDIA;
          const nextRemote = remote && rt ? (m.remote?.getVideoTracks()[0] === rt ? m.remote : new MediaStream([rt])) : null;
          const nextLocal = local && lt ? (m.local?.getVideoTracks()[0] === lt ? m.local : new MediaStream([lt])) : null;
          return nextRemote === m.remote && nextLocal === m.local ? all : { ...all, [id]: { remote: nextRemote, local: nextLocal } };
        });
        const now = callsNow.current.find((c) => c.id === id);
        if (now && (now.video.local !== local || now.video.remote !== remote || now.video.screen !== screen)) patch({ video: { local, remote, screen } });
      };
      const playRemote = () => {
        const pc = s.connection;
        if (!pc || finished) return;
        const track = pc.getReceivers().find(r => r.track?.kind === "audio" && r.track.readyState === "live")?.track;
        if (track) {
          const prior = audio.srcObject as MediaStream | null;
          if (prior?.getAudioTracks()[0] !== track) {
            audio.srcObject = new MediaStream([track]);
            void routeOutput(audio, audioPrefs().output);
            track.addEventListener("unmute", () => { if (!finished) resumeAudio(); });
          }
          resumeAudio();
        }
        readVideo();
      };

      const end = (cause?: string, reason?: string) => {
        if (finished) return;
        finished = true;
        if (statsTimer) clearInterval(statsTimer);
        audio.srcObject = null;
        audio.muted = false;
        spareAudio.current.push(audio);
        line.cam?.stop();
        line.screen?.stop();
        if (conference.current?.members.includes(id)) void leaveConference(id);
        heldConference.current = heldConference.current.filter((x) => x !== id);
        s.connection?.getSenders().forEach((x) => x.track?.stop());
        lines.current.delete(id);
        const before = callsNow.current.find((c) => c.id === id);
        setMedias(({ [id]: _, ...rest }) => rest);
        setQualities(({ [id]: _, ...rest }) => rest);
        // Asked a colleague first and they are gone: back to the caller who waits.
        if (before?.consultOf && frontNow.current === id && callsNow.current.some((c) => c.id === before.consultOf)) setFront(before.consultOf);
        change((l) => l.filter((c) => c.id !== id));
        if (!lines.current.size) setPlayBlocked(false);
        line.onEnd.forEach((f) => f());
        const seconds = answeredAt ? Math.round((Date.now() - answeredAt) / 1000) : 0;
        let result: CallResult;
        let why: string | undefined;
        if (line.lost) { result = "failed"; why = line.lost; }
        else if (answeredAt) result = "answered";
        else if (direction === "incoming") result = line.declined ? "declined" : answeredElsewhere(reason) ? "answered_elsewhere" : "missed";
        else ({ result, reason: why } = failText(cause));
        let mic: MicIssue | undefined;
        if (micError && !answeredAt) {
          result = "failed";
          if (videoOffered && (direction==="outgoing" || line.wantsVideo)) {
            why = "Couldn’t start video. Check camera and microphone access or try an audio call.";
          } else {
            mic = micIssue(micError);
            why = micProblem(mic);
          }
        }
        setLastEnded({ id, direction, peer, peerName, at: startedAt, seconds, result, reason: why, ...(mic ? { micIssue: mic } : {}) });
      };
      const line: Line = { s, audio, cam: null, screen: null, earlyMedia: false, wantsVideo: false, declined: false, lost: null, readVideo, finish: end, onEnd: [] };
      lines.current.set(id, line);

      const first = !callsNow.current.length;
      const shown: PhoneCall = {
        id, direction, peer, peerName, state: answeredAt ? "talking" : direction === "incoming" ? "ringing" : "dialing", startedAt, answeredAt,
        muted: !!o.saved?.muted, held: !!o.saved?.held, mic: null, videoOffered, video: { local: false, remote: false, screen: false },
        consultOf: o.saved?.consultOf ?? o.consultOf ?? null, ...(o.saved ? { resuming: true } : {}),
      };
      // Someone who calls while you talk waits beside the call in front of you.
      if (first || direction === "outgoing") setFront(id);
      change((l) => [...l, shown]);

      // A native host (desktop app) shows its own alert and ring window instead.
      if (direction === "incoming" && !o.saved && typeof document !== "undefined" && document.hidden && !hostHandlesAlerts() && "Notification" in window && Notification.permission === "granted") {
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
          const n = new Notification("Incoming call", { body: peerName ? `${peerName} (${peer})` : peer, tag: `zc-call-${id}`, requireInteraction: true });
          n.onclick = () => { window.focus(); n.close(); };
          s.on("ended", () => n.close());
          s.on("failed", () => n.close());
          s.on("confirmed", () => n.close());
          }
        } catch {
          /* notifications unavailable */
        }
      }

      const watch = (pc: RTCPeerConnection) => {
        pc.addEventListener("track", playRemote);
        pc.addEventListener("signalingstatechange", () => pc.signalingState === "stable" && setTimeout(readVideo, 0));
      };
      // Outbound JsSIP creates the peer before UA.call returns.
      if (s.connection) watch(s.connection);
      else s.on("peerconnection", ({ peerconnection }) => watch(peerconnection));
      // Early media (183 with SDP): the network plays its own ringback or announcement.
      s.on("progress", (e: { originator: string; response?: { status_code?: number; body?: string } }) => {
        if (finished || answeredAt) return;
        if (e.originator === "remote" && e.response?.status_code === 180) patch({ ringingRemote: true });
        if (e.originator === "remote" && e.response?.body) {
          line.earlyMedia = true;
          sound();
          playRemote();
        }
      });
      const startStats = () => {
        const prev = { lost: 0, received: 0 };
        statsTimer ??= setInterval(() => {
          const pc = s.connection;
          if (pc) readQuality(pc, prev).then(q => { if (!finished) setQualities((all) => ({ ...all, [id]: q })); }).catch(() => {});
        }, 750);
      };
      s.on("accepted", () => { if (!finished) playRemote(); });
      s.on("confirmed", () => {
        if (finished || answeredAt) return;
        playRemote();
        answeredAt = Date.now();
        patch({ state: "talking", answeredAt, answering: false });
        readMic();
        const vt = s.connection && videoTransceiver(s.connection);
        if (vt?.sender.track?.kind === "video") line.cam = vt.sender.track;
        readVideo();
        startStats();
        // Resumed another call while this one was still being dialled: it waits on hold.
        if (frontNow.current !== id && callsNow.current.some((c) => c.id === frontNow.current && isLive(c))) void setHold(id, true).catch(() => {});
      });
      const updateHold = () => {
        const { local, remote } = s.isOnHold();
        // Only the call in front is heard: no hold music from the others.
        audio.muted = local;
        patch({ held: local, remoteHeld: remote });
      };
      s.on("hold", updateHold);
      s.on("unhold", updateHold);
      s.on("muted", () => patch({ muted: true }));
      s.on("unmuted", () => patch({ muted: false }));
      // After a transfer the phone system names the new party in an in-dialog UPDATE or
      // re-INVITE (P-Asserted-Identity or Remote-Party-ID); show it and log it.
      const onIdentity = (e: { request?: { getHeader(name: string): string | undefined } }) => {
        const who = parseIdentity(e.request?.getHeader("P-Asserted-Identity") ?? e.request?.getHeader("Remote-Party-ID"));
        if (!who || (who.peer === peer && who.peerName === peerName)) return;
        peer = who.peer;
        peerName = who.peerName;
        patch({ peer, peerName });
      };
      s.on("update", onIdentity as never);
      s.on("reinvite", onIdentity as never);
      s.on("ended", () => end());
      s.on("failed", (e: { cause?: string; originator?: string; message?: unknown }) => {
        const cause = e.originator === "local" && e.cause === JsSIP.C.causes.CANCELED ? JsSIP.C.causes.CANCELED : e.cause;
        const reason = (e.message as { getHeader?(n: string): string | undefined } | null | undefined)?.getHeader?.("Reason");
        // JsSIP emits "failed" just before "getusermediafailed", which carries the error name: wait for it.
        if (cause === JsSIP.C.causes.USER_DENIED_MEDIA_ACCESS) setTimeout(() => end(cause), 0);
        else end(cause, reason);
      });
      if (o.saved) {
        audio.muted = o.saved.held;
        return () => { patch({ resuming: false }); playRemote(); readMic(); startStats(); };
      }
      return undefined;
    },
    [change, leaveConference, patchCall, resumeAudio, setFront, setHold, sound],
  );

  /** Joins calls so everybody hears everybody. Calls on hold are resumed first. */
  const joinCalls = useCallback(async (ids: string[]) => {
    const list = ids.filter((id) => callsNow.current.some((c) => c.id === id && c.state === "talking"));
    if (list.length < 2) throw new PlainError("Two answered calls are needed for a conference.");
    for (const id of list) await setHold(id, false);
    const conf = conference.current ?? new Conference();
    const muted = list.some((id) => callsNow.current.find((c) => c.id === id)?.muted && id === frontNow.current);
    conf.setMuted(muted);
    try {
      for (const id of list) {
        const s = lines.current.get(id)?.s;
        if (!s || s.isEnded() || conf.members.includes(id)) continue;
        await conf.add(id, s.connection);
        // From here my mute is the conference's microphone: JsSIP's would silence the others too.
        if (s.isMuted().audio) s.unmute({ audio: true });
      }
      if (conf.members.length < 2) throw new PlainError("One of the calls has ended.");
    } catch (e) {
      conference.current = null;
      await conf.close();
      change((l) => l.map((c) => (c.inConference ? { ...c, inConference: false } : c)));
      throw e;
    }
    conference.current = conf;
    heldConference.current = [];
    change((l) => l.map((c) => (conf.members.includes(c.id) ? { ...c, inConference: true, muted, consultOf: null } : c)));
  }, [change, setHold]);

  /** Tells the phone system about calls this page leaves behind for its successor, or has picked up again. */
  const announce = useCallback((action: "leaving" | "back", ids: string[]) =>
    post(`/tenants/${tid}/agent/phone-calls`, { action, sip_call_ids: ids, at: Date.now() }, { keepalive: true }), [tid]);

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
      const busy = callsNow.current.length;
      if (busy >= MAX_CALLS || (busy && !waitingOn.current)) {
        // No room, or call waiting is off: the caller gets busy and the call shows as missed.
        const s = e.session;
        setLastEnded({ id: s.id, direction: "incoming", peer: s.remote_identity?.uri?.user ?? "unknown", peerName: s.remote_identity?.display_name || null, at: Date.now(), seconds: 0, result: "missed", reason: "You were on another call" });
        s.terminate({ status_code: 486, reason_phrase: "Busy Here" });
        return;
      }
      attach(e.session, "incoming", { video: hasVideo((e.request as unknown as { body?: string } | undefined)?.body) });
    });

    // Calls this tab left behind a moment ago: pick them up once the connection is there.
    let saved: SavedPhone | null = null;
    try {
      saved = readSaved(sessionStorage.getItem(SAVED_KEY), login.extension, login.sip_domain, Date.now());
      sessionStorage.removeItem(SAVED_KEY);
    } catch { /* no storage */ }
    const pickUp = async (kept: SavedPhone) => {
      const back = kept.calls.flatMap((c) => {
        try {
          const s = rebuild(u, c);
          return [{ c, s, ready: attach(s, c.direction, { saved: c, video: c.videoLine }) }];
        } catch {
          return [];
        }
      });
      if (!back.length) return;
      if (kept.front && back.some((x) => x.c.id === kept.front)) setFront(kept.front);
      await Promise.all(back.map(async ({ c, s, ready }) => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
          await reconnect(s, stream, { iceServers: turn.current, iceTransportPolicy: publicPilot && turn.current.length ? "relay" : "all" }, c.videoLine);
          ready?.();
        } catch {
          const line = lines.current.get(c.id);
          if (line) line.lost = `The call with ${c.peerName ?? c.peer} ended when the page was refreshed.`;
          terminate(s);
        }
      }));
      const alive = back.filter((x) => !x.s.isEnded());
      if (alive.length) void announce("back", alive.map((x) => x.c.call_id)).catch(() => {});
      const conf = alive.filter((x) => x.c.inConference).map((x) => x.c.id);
      if (conf.length > 1) await joinCalls(conf).catch(() => {});
    };
    if (saved) {
      const kept = saved;
      u.once("connected", () => void pickUp(kept));
    }

    let leftCalls = false;
    const leave = (e: PageTransitionEvent) => {
      if (ua.current !== u) return;
      const keep: SavedCall[] = [];
      for (const c of callsNow.current) {
        const s = lines.current.get(c.id)?.s;
        const dialog = s && c.state === "talking" && !c.resuming ? snapshot(s) : null;
        if (!s || !dialog || !c.answeredAt) { terminate(s); continue; }
        keep.push({
          ...dialog, id: c.id, direction: c.direction, peer: c.peer, peerName: c.peerName, startedAt: c.startedAt, answeredAt: c.answeredAt, held: s.isOnHold().local,
          muted: c.muted, inConference: !!c.inConference, consultOf: c.consultOf ?? null, videoLine: !!videoTransceiver(s.connection),
        });
      }
      if (keep.length) {
        try {
          const state: SavedPhone = { v: 1, extension: login.extension, domain: login.sip_domain, savedAt: Date.now(), front: frontNow.current, calls: keep };
          sessionStorage.setItem(SAVED_KEY, JSON.stringify(state));
          leftCalls = true;
          // Closing the tab looks the same as a refresh, so the phone system ends the calls if nobody comes back.
          void announce("leaving", keep.map((c) => c.call_id)).catch(() => {});
          u.unregister();
          return;
        } catch {
          for (const c of keep) terminate(lines.current.get(c.id)?.s);
        }
      }
      if (e.persisted) u.unregister();
      else u.stop();
    };
    const restore = (e: PageTransitionEvent) => {
      if (!e.persisted || ua.current !== u) return;
      // Back from the browser's page cache with calls saved: load the page again, which picks them up.
      if (leftCalls) location.reload();
      else u.register();
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    u.start();
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", restore);
      for (const l of [...lines.current.values()]) terminate(l.s);
      u.stop();
      ua.current = null;
      sound();
      setStatus("off");
    };
  }, [login, announce, attach, joinCalls, setFront, sound, terminate]);

  const mediaOptions = (video = false) => ({
    mediaConstraints: { audio: micConstraints(), video: video ? cameraConstraints() : false },
    pcConfig: { iceServers: turn.current, iceTransportPolicy: (publicPilot && turn.current.length ? "relay" : "all") as RTCIceTransportPolicy },
    rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: video },
  });

  /** Sends a re-INVITE with the connection's current tracks (JsSIP builds the offer). */
  function renegotiate(s: RTCSession): Promise<void> {
    return new Promise((resolve, reject) => {
      const ok = s.renegotiate({ rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: true } } as never, () => resolve());
      if (!ok) reject(new PlainError("The call is busy changing media. Try again in a moment."));
    });
  }

  /** Puts a video track on the call (or takes it off with null), adding a video line if there is none. */
  async function sendVideo(line: Line, track: MediaStreamTrack | null) {
    const s = line.s;
    const pc = s.connection;
    if (!pc || !s.isEstablished()) throw new PlainError("No call in progress");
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
    line.readVideo();
  }

  /** Asks the phone system to connect this call to someone else (SIP REFER); it then ends here. */
  function refer(line: Line, target: string, options: object = {}): Promise<void> {
    if (!line.s.isEstablished()) return Promise.reject(new PlainError("The call has ended."));
    return new Promise((resolve, reject) => {
      let accepted = false;
      const timer = window.setTimeout(() => reject(new PlainError("The phone system did not answer. The call is still here.")), 25_000);
      const settle = (f: () => void) => () => { window.clearTimeout(timer); f(); };
      const refused = settle(() => reject(new PlainError("The transfer was refused")));
      const done = settle(resolve);
      // The phone system may hang up our side before (or instead of) reporting that the transfer went through.
      line.onEnd.push(() => (accepted ? done() : refused()));
      line.s.refer(target, {
        ...options,
        eventHandlers: { requestSucceeded: () => { accepted = true; }, accepted: () => { done(); terminate(line.s); }, failed: refused, requestFailed: refused },
      } as never);
    });
  }

  function place(target: string, name: string | undefined, video: boolean, consultOf: string | null, parked = false) {
    if (!ua.current || status !== "ready" || !login) throw new PlainError("The browser phone is not connected");
    if (callsNow.current.length >= MAX_CALLS) throw new PlainError(`This phone holds up to ${MAX_CALLS} calls. End one first.`);
    if (callsNow.current.some((c) => c.state === "dialing")) throw new PlainError("Wait until the call you are placing is answered.");
    const outside = publicPilot && !parked ? saudiDial(target, pilotPrefix) : null;
    const clean = outside ?? dialDigits(target);
    if (clean === login.extension) throw new PlainError("That is your own extension.");
    if (publicPilot && !parked) {
      if (video) throw new PlainError("Use Meet for video. This line supports voice calls.");
      if (!outside && !(login.extension==="1002" && clean==="8099") && !login.internal?.some(x=>x.extension===clean))
        throw new PlainError("Enter a colleague’s extension or a Saudi mobile or landline number.");
    }
    void holdOthers(null).catch(() => {});
    const s = ua.current.call(`sip:${clean}@${login.sip_domain}`, mediaOptions(video));
    attach(s, "outgoing", { dialled: clean, name, video, consultOf });
  }

  function answerCall(id: string, opts: { video?: boolean } = {}) {
    const line = lineOf(id);
    const c = callOf(id);
    if (!line || !c || !isRinging(c) || !line.s.isInProgress()) return;
    line.wantsVideo = !!opts.video;
    void holdOthers(id).catch(() => {});
    line.s.answer(mediaOptions(!!opts.video));
    setFront(id);
    patchCall(id, { answering: true });
  }
  function declineCall(id: string) {
    const line = lineOf(id);
    const c = callOf(id);
    if (!line || !c || !isRinging(c) || !line.s.isInProgress()) return;
    line.declined = true;
    terminate(line.s, true);
  }
  async function resumeCall(id: string) {
    const c = callOf(id);
    if (!c || c.state !== "talking") return;
    const together = heldConference.current.includes(id) ? heldConference.current : [];
    setFront(id);
    await holdOthers(id);
    if (together.length > 1) await joinCalls(together);
    else await setHold(id, false);
  }
  async function holdCall(id: string) {
    const conf = conference.current;
    if (conf?.members.includes(id)) {
      // Holding a conference holds everyone in it.
      heldConference.current = conf.members;
      await leaveConference();
      await Promise.all(heldConference.current.map((m) => setHold(m, true)));
    } else await setHold(id, true);
  }

  const call = calls.find((c) => c.id === front) ?? null;
  const waiting = waitingCalls(calls, front);

  return {
    enabled,
    status,
    error,
    extension: login?.extension ?? null,
    internal: login?.internal ?? [],
    /** The call in front, and every call this phone has (oldest first). */
    call,
    calls,
    /** Callers waiting while another call is in front. */
    waiting,
    /** There is room for one more call, and nothing is being dialled. */
    canAdd: enabled && status === "ready" && calls.length < MAX_CALLS && !calls.some((c) => c.state === "dialing"),
    callWaiting,
    setCallWaiting(on: boolean) {
      store.set(WAITING_KEY, on);
      waitingOn.current = on;
      setCallWaitingState(on);
    },
    quality: (front && qualities[front]) || null,
    playBlocked,
    resumeAudio,
    async unregisterPhone(){
      const current=ua.current;
      if (!current?.isRegistered() || lines.current.size) return;
      // Let the REGISTER with zero expiry reach the switch before leaving the page.
      await new Promise<void>(resolve=>{
        const timer=window.setTimeout(resolve,1800);
        current.once("unregistered",()=>{clearTimeout(timer);resolve();});
        current.unregister();
      });
    },
    unlockRinger: () => ring.current.unlock(),
    testRinger() {
      if(lines.current.size) return;
      const preview=tone(RING);
      preview.start();
      window.setTimeout(()=>preview.stop(),1400);
    },
    lastEnded,
    setEnabled: (on: boolean) => {
      store.set(PREF_KEY, on ? 1 : 0);
      setEnabledState(on);
    },
    retry: () => setAttempt((n) => n + 1),
    media: (front && medias[front]) || NO_MEDIA,
    resumeOffer(attempt:string) {
      if (!ua.current || status !== "ready" || !login || lines.current.size >= MAX_CALLS || !/^[0-9a-f-]{36}$/.test(attempt))
        throw new PlainError("This phone is not ready to answer.");
      void holdOthers(null).catch(() => {});
      const s=ua.current.call(`sip:*981*${attempt}@${login.sip_domain}`,mediaOptions(false));
      attach(s,"outgoing",{dialled:"Incoming call",name:"ZenConnect"});
    },
    /** Places a call. Calls in progress go on hold. */
    dial(target: string, name?: string, opts: { video?: boolean } = {}) {
      place(target, name, !!opts.video, null);
    },
    /** Attended transfer, first step: the caller waits on hold while I ask this person. */
    consult(target: string, name?: string) {
      const from = callOf(front);
      if (!from || from.state !== "talking") throw new PlainError("There is no call to transfer.");
      place(target, name, false, from.id);
    },
    /** Attended transfer, last step: connects the two calls to each other and leaves. */
    async completeTransfer(fromId: string, toId: string) {
      const from = lineOf(fromId);
      const to = lineOf(toId);
      const asked = callOf(toId);
      if (!from || !to || !asked || !login) throw new PlainError("One of the calls has ended.");
      if (conference.current) await leaveConference();
      if (asked.state === "dialing") {
        // Not answered yet: the caller goes to that number and hears it ring.
        terminate(to.s);
        await refer(from, `sip:${asked.peer}@${login.sip_domain}`);
        return;
      }
      await refer(from, `sip:${asked.peer}@${login.sip_domain}`, { replaces: replacesOf(to.s) });
      // The phone system hangs up this side too; make sure it is gone.
      window.setTimeout(() => { if (!to.s.isEnded()) terminate(to.s); }, 3000);
    },
    /** Blind transfer. Resolves when the phone system accepts it; the call then ends here. */
    async transfer(target: string): Promise<void> {
      const line = lineOf(front);
      if (!line || !login) throw new PlainError("No call to transfer");
      if (conference.current?.members.includes(line.s.id)) await leaveConference(line.s.id);
      await refer(line, `sip:${target.replace(/[\s()-]/g, "")}@${login.sip_domain}`);
    },
    /** Joins all answered calls in a conference. */
    merge: () => joinCalls(callsNow.current.filter((c) => c.state === "talking").map((c) => c.id)),
    /** Ends the conference; the call in front goes on and the others wait on hold. */
    async split() {
      const keep = frontNow.current;
      await leaveConference();
      heldConference.current = [];
      await holdOthers(keep);
    },
    /** Parks the call in front: the caller hears music, and anyone can pick them up with the code. */
    async park(): Promise<{ slot: string; code: string }> {
      const line = lineOf(front);
      const id = line && sipCallId(line.s);
      if (!line || !id) throw new PlainError("No call to park");
      if (conference.current?.members.includes(line.s.id)) await leaveConference(line.s.id);
      const c = callOf(line.s.id);
      return post<{ slot: string; code: string }>(`/tenants/${tid}/agent/park`, { sip_call_id: id, peer: c?.peer, peer_name: c?.peerName ?? null });
    },
    /** Picks up a parked call by its code. */
    pickUpParked: (code: string, name?: string) => place(code, name, false, null, true),
    /** Shows another call without changing which one is heard. */
    showCall: (id: string) => { if (callOf(id)) setFront(id); },
    answerCall,
    declineCall,
    hangupCall: (id: string) => terminate(lineOf(id)?.s),
    resumeCall,
    /** Answers; with video it also turns my camera on (the caller's video shows either way). */
    answer(opts: { video?: boolean } = {}) {
      if (front) answerCall(front, opts);
    },
    /** Turns my camera on or off mid-call (a re-INVITE adds the video line the first time). */
    async setCamera(on: boolean) {
      const line = lineOf(front);
      if (on) {
        const stream = await navigator.mediaDevices.getUserMedia({ video: cameraConstraints() });
        const track = stream.getVideoTracks()[0]!;
        if (!line || line.s.isEnded()) { track.stop(); return; }
        track.contentHint = "motion";
        try {
          await sendVideo(line, track);
        } catch (e) {
          track.stop();
          throw e;
        }
        line.cam?.stop();
        line.cam = track;
        line.screen?.stop();
        line.screen = null;
      } else if (line) {
        await sendVideo(line, null);
        line.cam?.stop();
        line.cam = null;
        line.screen?.stop();
        line.screen = null;
      }
    },
    /** Shares a screen or window instead of the camera; stopping it goes back to the camera if it was on. */
    async shareScreen(on: boolean) {
      const line = lineOf(front);
      const camera = () => (line?.cam?.readyState === "live" ? line.cam : null);
      if (on) {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
        const track = stream.getVideoTracks()[0]!;
        if (!line || line.s.isEnded()) { track.stop(); return; }
        track.contentHint = "detail";
        line.screen = track;
        try { await sendVideo(line, track); }
        catch(e) {
          track.stop();
          if (line.screen===track) line.screen=null;
          throw e;
        }
        track.addEventListener("ended", () => {
          if (line.screen !== track) return;
          line.screen = null;
          void sendVideo(line, camera()).catch(() => {});
        });
      } else if (line) {
        const t = line.screen;
        line.screen = null;
        t?.stop();
        await sendVideo(line, camera());
      }
    },
    decline() {
      if (front) declineCall(front);
    },
    /** Ends the call in front. In a conference that ends it for everybody. */
    hangup() {
      const members = conference.current?.members ?? [];
      for (const id of front && members.includes(front) ? members : [front]) terminate(lineOf(id)?.s);
    },
    toggleMute() {
      const c = callOf(front);
      const s = lineOf(front)?.s;
      if (!c || !s) return;
      if (c.inConference && conference.current) {
        const muted = !c.muted;
        conference.current.setMuted(muted);
        change((l) => l.map((x) => (x.inConference ? { ...x, muted } : x)));
      } else if (s.isMuted().audio) s.unmute({ audio: true });
      else s.mute({ audio: true });
    },
    toggleHold() {
      const c = callOf(front);
      if (!c || c.holdPending || c.state !== "talking") return;
      void (c.held ? resumeCall(c.id) : holdCall(c.id)).catch(() => {});
    },
    dtmf(tone: string) {
      const s = lineOf(front)?.s;
      if (s?.isEstablished()) s.sendDTMF(tone, { transportType: "RFC2833" } as never);
    },
  };
}

export type Softphone = ReturnType<typeof useSoftphone> & SharedHistory;
/** The phone system's call history, added by whoever shows this phone (PhoneProvider, the phone app). */
export interface SharedHistory {
  /** Missed calls I have not looked at yet, on any device. */
  missed: number;
  markMissedSeen(): void;
}
