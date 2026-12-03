import { useCallback, useEffect, useRef, useState } from "react";
import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import type { RTCSessionEvent } from "jssip/lib/UA";
import { api } from "@/lib/api";

/**
 * Browser softphone (WebRTC over SIP WebSocket) for the signed-in agent's own extension.
 * The server hands out the extension's HA1 for this one user; JsSIP answers digest
 * challenges with it, so the plain SIP password never reaches the browser. Nothing is stored.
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
}

interface SipLogin { extension: string; sip_domain: string; ha1: string; display_name: string; wss_url: string | null }

const PREF_KEY = "zc.softphone.enabled";
const readPref = () => {
  try {
    return localStorage.getItem(PREF_KEY) !== "0";
  } catch {
    return true;
  }
};
const writePref = (on: boolean) => {
  try {
    localStorage.setItem(PREF_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
};

/** A soft two-tone ring while a call is offered, made with WebAudio (no audio files). */
function ringer() {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const burst = () => {
    if (!ctx) return;
    const t = ctx.currentTime;
    for (const [f, start] of [[440, 0], [480, 0]] as const) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + start);
      g.gain.exponentialRampToValueAtTime(0.06, t + start + 0.05);
      g.gain.setValueAtTime(0.06, t + 1.2);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
      o.connect(g).connect(ctx.destination);
      o.start(t + start);
      o.stop(t + 1.45);
    }
  };
  return {
    start() {
      if (timer) return;
      try {
        ctx = new AudioContext();
        burst();
        timer = setInterval(burst, 3000);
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

export function useSoftphone(tid: string, available: boolean) {
  const [enabled, setEnabled] = useState(readPref);
  const [status, setStatus] = useState<PhoneStatus>("off");
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<SipLogin | null>(null);
  const [call, setCall] = useState<PhoneCall | null>(null);
  const ua = useRef<JsSIP.UA | null>(null);
  const session = useRef<RTCSession | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const ring = useRef(ringer());
  const [attempt, setAttempt] = useState(0);

  if (!audio.current && typeof document !== "undefined") {
    audio.current = document.createElement("audio");
    audio.current.autoplay = true;
  }

  const patch = useCallback((p: Partial<PhoneCall>) => setCall((c) => (c ? { ...c, ...p } : c)), []);

  const attach = useCallback(
    (s: RTCSession, direction: PhoneCall["direction"]) => {
      session.current = s;
      const peer = s.remote_identity?.uri?.user ?? "unknown";
      setCall({ id: s.id, direction, peer, peerName: s.remote_identity?.display_name || null, state: direction === "incoming" ? "ringing" : "dialing", startedAt: Date.now(), answeredAt: null, muted: false, held: false });
      if (direction === "incoming") ring.current.start();
      const playRemote = () => {
        const pc = s.connection;
        if (!pc || !audio.current) return;
        const stream = new MediaStream();
        pc.getReceivers().forEach((r) => r.track && stream.addTrack(r.track));
        audio.current.srcObject = stream;
        audio.current.play().catch(() => {});
      };
      s.on("peerconnection", (e: { peerconnection: RTCPeerConnection }) => e.peerconnection.addEventListener("track", playRemote));
      s.on("confirmed", () => {
        ring.current.stop();
        playRemote();
        patch({ state: "talking", answeredAt: Date.now() });
      });
      s.on("accepted", () => {
        ring.current.stop();
        playRemote();
      });
      s.on("hold", () => patch({ held: true }));
      s.on("unhold", () => patch({ held: false }));
      s.on("muted", () => patch({ muted: true }));
      s.on("unmuted", () => patch({ muted: false }));
      const end = () => {
        ring.current.stop();
        if (session.current === s) session.current = null;
        if (audio.current) audio.current.srcObject = null;
        setCall((c) => (c?.id === s.id ? null : c));
      };
      s.on("ended", end);
      s.on("failed", end);
    },
    [patch],
  );

  // Fetch the SIP login for the agent's own extension.
  useEffect(() => {
    if (!available || !enabled) {
      setLogin(null);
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
        user_agent: "ZenConnect-Console",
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
      setStatus("ready");
      setError(null);
    });
    u.on("unregistered", () => setStatus((s) => (s === "ready" ? "connecting" : s)));
    u.on("registrationFailed", (e: { cause?: string }) => {
      setStatus("failed");
      setError(e.cause === "Authentication Error" ? "The phone system did not accept your extension's login." : `Could not register (${e.cause ?? "unknown"}).`);
    });
    u.on("connected", () => setError(null));
    u.on("disconnected", () => {
      // JsSIP keeps retrying; show why we are not ready meanwhile.
      setStatus("failed");
      setError(`Can't reach the phone system (${url}). Retrying…`);
    });
    u.on("newRTCSession", (e: RTCSessionEvent) => {
      if (e.originator !== "remote") return;
      if (session.current) {
        // One call at a time in the browser; a second caller gets busy.
        e.session.terminate({ status_code: 486, reason_phrase: "Busy Here" });
        return;
      }
      attach(e.session, "incoming");
    });
    u.start();
    return () => {
      ring.current.stop();
      session.current?.terminate();
      session.current = null;
      u.stop();
      ua.current = null;
      setCall(null);
      setStatus("off");
    };
  }, [login, attach]);

  const mediaOptions = { mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] as RTCIceServer[] }, rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false } };

  return {
    enabled,
    status,
    error,
    extension: login?.extension ?? null,
    call,
    setEnabled: (on: boolean) => {
      writePref(on);
      setEnabled(on);
    },
    retry: () => setAttempt((n) => n + 1),
    dial(target: string) {
      if (!ua.current || status !== "ready" || !login) throw new Error("The browser phone is not connected");
      if (session.current) throw new Error("Finish the current call first");
      const s = ua.current.call(`sip:${target}@${login.sip_domain}`, mediaOptions);
      attach(s, "outgoing");
      patch({ peer: target });
    },
    answer() {
      ring.current.stop();
      session.current?.answer(mediaOptions);
    },
    hangup() {
      ring.current.stop();
      session.current?.terminate();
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
      if (s.isOnHold().local) s.unhold();
      else s.hold();
    },
    dtmf(tone: string) {
      const s = session.current;
      if (s?.isEstablished()) s.sendDTMF(tone, { transportType: "RFC2833" } as never);
    },
  };
}

export type Softphone = ReturnType<typeof useSoftphone>;
