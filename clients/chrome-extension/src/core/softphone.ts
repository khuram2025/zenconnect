import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import type { RTCSessionEvent } from "jssip/lib/UA";
import { displayName, estimateMos, gradeOf, isTestDevice, micIssue, micProblem, parseIdentity, type MicIssue } from "./sip-utils";
import type { CallLogEntry, CallQuality, CallResult, PhoneCall, PhoneState, Settings, SipLogin } from "./types";
import { IDLE_PHONE } from "./types";

/**
 * The extension's SIP phone (WebRTC over SIP WebSocket) for the signed-in user's own extension.
 * It is the console's browser phone (services/web-admin/web/src/lib/softphone.ts) without React,
 * so it can live in the extension's offscreen document and keep ringing while the popup is closed.
 *
 * The server hands out the extension's HA1 for this one user; JsSIP answers digest challenges
 * with it, so the plain SIP password never reaches the browser.
 */

// ---------------------------------------------------------------------------------------------
// Tones (WebAudio, no audio files)
// ---------------------------------------------------------------------------------------------

type Cadence = { freqs: number[]; on: number[]; period: number; level: number };
/** Incoming ring: two-tone burst every 3 s. */
const RING: Cadence = { freqs: [440, 480], on: [0, 1.2], period: 3, level: 0.08 };
/** Ringback while the other side rings: 425 Hz, 1 s on, 4 s off (ITU-T E.180). */
const RINGBACK: Cadence = { freqs: [425], on: [0, 1], period: 5, level: 0.035 };

export interface Tone { start(sinkId?: string | null): void; stop(): void; readonly playing: boolean }

export function webAudioTone(c: Cadence): Tone {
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
    get playing() {
      return timer !== null;
    },
    start(sinkId) {
      if (timer) return;
      try {
        ctx = new AudioContext();
        const withSink = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
        if (sinkId && withSink.setSinkId) withSink.setSinkId(sinkId).catch(() => {});
        ctx.resume().catch(() => {});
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

const CODEC_NAME: Record<string, string> = { opus: "Opus", pcma: "G.711 A-law", pcmu: "G.711 µ-law", g722: "G.722", g729: "G.729" };

export async function readQuality(pc: RTCPeerConnection, prev: { lost: number; received: number }): Promise<CallQuality & { bytesReceived: number; bytesSent: number }> {
  const stats = await pc.getStats();
  let codec: string | null = null;
  let jitter: number | null = null;
  let rtt: number | null = null;
  let lost = prev.lost;
  let received = prev.received;
  let bytesReceived = 0;
  let bytesSent = 0;
  const codecs = new Map<string, string>();
  stats.forEach((s: Record<string, unknown>) => {
    if (s.type === "codec" && typeof s.mimeType === "string") codecs.set(s.id as string, s.mimeType);
  });
  stats.forEach((s: Record<string, unknown>) => {
    if (s.type === "inbound-rtp" && s.kind === "audio") {
      jitter = typeof s.jitter === "number" ? s.jitter * 1000 : jitter;
      lost = Number(s.packetsLost ?? 0);
      received = Number(s.packetsReceived ?? 0);
      bytesReceived = Number(s.bytesReceived ?? 0);
      const mime = codecs.get(s.codecId as string);
      if (mime) codec = mime.split("/")[1] ?? null;
    }
    if (s.type === "outbound-rtp" && s.kind === "audio") bytesSent = Number(s.bytesSent ?? 0);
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
    codec: codec ? CODEC_NAME[String(codec).toLowerCase()] ?? codec : null,
    jitterMs: jitter !== null ? Math.round(jitter) : null,
    lossPct: lossPct !== null ? Math.round(lossPct * 10) / 10 : null,
    rttMs: rtt !== null ? Math.round(rtt) : null,
    mos,
    grade: mos !== null ? gradeOf(mos) : null,
    bytesReceived,
    bytesSent,
  };
}

/** What a failed outgoing call means for the person dialling. */
export function failText(cause: string | undefined): { result: CallResult; reason: string } {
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

export function cleanTarget(target: string): string {
  return target.replace(/[\s().-]/g, "");
}

// ---------------------------------------------------------------------------------------------

export interface SoftphoneHooks {
  onState(s: PhoneState): void;
  onCallEnded(e: CallLogEntry): void;
  /** For tests and diagnostics: every SIP session the phone handles. */
  onSession?(s: RTCSession): void;
}

export class Softphone {
  private ua: JsSIP.UA | null = null;
  private session: RTCSession | null = null;
  private login: SipLogin | null = null;
  private audio: HTMLAudioElement;
  private ring: Tone;
  private ringback: Tone;
  private settings: Settings;
  private state: PhoneState = { ...IDLE_PHONE };
  /** The active call's RTP byte counters and the DTMF it sent, for diagnostics. */
  media = { bytesReceived: 0, bytesSent: 0 };
  dtmfSent: string[] = [];

  constructor(private hooks: SoftphoneHooks, settings: Settings, tones?: { ring: Tone; ringback: Tone }) {
    this.settings = settings;
    this.audio = document.createElement("audio");
    this.audio.autoplay = true;
    document.body.appendChild(this.audio);
    this.ring = tones?.ring ?? webAudioTone(RING);
    this.ringback = tones?.ringback ?? webAudioTone(RINGBACK);
  }

  get snapshot(): PhoneState {
    return this.state;
  }

  /** What support (and the end-to-end test) needs to see when a call has no audio. */
  diag() {
    const src = this.audio.srcObject as MediaStream | null;
    return {
      ...this.media,
      dtmfSent: [...this.dtmfSent],
      remoteTracks: src ? src.getAudioTracks().filter((t) => t.readyState === "live").length : 0,
      audioPlaying: !!src && !this.audio.paused,
      registered: this.ua?.isRegistered() ?? false,
      localAudioEnabled: this.session?.connection?.getSenders().some((x) => x.track?.kind === "audio" && x.track.enabled) ?? null,
    };
  }

  private set(p: Partial<PhoneState>) {
    this.state = { ...this.state, ...p };
    this.hooks.onState(this.state);
  }

  private patchCall(p: Partial<PhoneCall>) {
    if (this.state.call) this.set({ call: { ...this.state.call, ...p } });
  }

  setSettings(s: Settings) {
    const speakerChanged = s.speakerId !== this.settings.speakerId;
    this.settings = s;
    if (speakerChanged) this.applySpeaker();
  }

  setMic(mic: PhoneState["mic"]) {
    if (mic !== this.state.mic) this.set({ mic, ...(mic === "granted" && this.state.micIssue === "blocked" ? { micIssue: null } : {}) });
  }

  private applySpeaker() {
    const a = this.audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (a.setSinkId) a.setSinkId(this.settings.speakerId ?? "").catch(() => {});
  }

  private mediaOptions() {
    const audio: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    // ideal, not exact: a headset that was unplugged falls back to the default microphone.
    if (this.settings.micId) audio.deviceId = { ideal: this.settings.micId };
    return {
      mediaConstraints: { audio, video: false },
      pcConfig: { iceServers: [] as RTCIceServer[] },
      rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false },
    };
  }

  /** Registers with the SIP edge. Calling it again with a new login restarts the phone. */
  async start(login: SipLogin, socketUrl: string): Promise<void> {
    await this.stop();
    this.login = login;
    let u: JsSIP.UA;
    try {
      u = new JsSIP.UA({
        sockets: [new JsSIP.WebSocketInterface(socketUrl)],
        uri: `sip:${login.extension}@${login.sip_domain}`,
        authorization_user: login.extension,
        realm: login.sip_domain,
        ha1: login.ha1,
        display_name: login.display_name,
        register: true,
        register_expires: 300,
        session_timers: false,
        user_agent: "ZenConnect-Chrome",
        connection_recovery_min_interval: 2,
        connection_recovery_max_interval: 30,
      });
    } catch (e) {
      this.set({ status: "failed", error: e instanceof Error ? e.message : "Phone setup failed", extension: login.extension });
      return;
    }
    this.ua = u;
    this.set({ status: "connecting", error: null, extension: login.extension, call: null, quality: null });
    u.on("registered", () => this.set({ status: "ready", error: null }));
    u.on("unregistered", () => {
      if (this.state.status === "ready") this.set({ status: "connecting" });
    });
    u.on("registrationFailed", (e: { cause?: string }) => {
      this.set({
        status: "failed",
        error: e.cause === "Authentication Error" ? "The phone system did not accept your extension's login." : `Could not register (${e.cause ?? "unknown"}).`,
      });
    });
    u.on("connected", () => {
      if (this.state.status === "failed") this.set({ status: "connecting", error: null });
    });
    u.on("disconnected", () => {
      // JsSIP keeps retrying; show why we are not ready meanwhile.
      this.set({ status: "failed", error: `Can't reach the phone system (${socketUrl}). Retrying…` });
    });
    u.on("newRTCSession", (e: RTCSessionEvent) => {
      if (e.originator !== "remote") return;
      if (this.session) {
        // One call at a time; a second caller gets busy and shows as missed.
        const s = e.session;
        this.hooks.onCallEnded({ id: s.id, direction: "incoming", peer: s.remote_identity?.uri?.user ?? "unknown", peerName: displayName(s.remote_identity?.display_name, s.remote_identity?.uri?.user ?? ""), at: Date.now(), seconds: 0, result: "missed", reason: "You were on another call" });
        s.terminate({ status_code: 486, reason_phrase: "Busy Here" });
        return;
      }
      this.attach(e.session, "incoming");
    });
    u.start();
  }

  /**
   * Drops any call, un-registers (waiting for the server's answer, including its auth challenge,
   * so the registration does not linger and ring a dead contact) and closes the socket.
   */
  async stop(): Promise<void> {
    this.ring.stop();
    this.ringback.stop();
    try {
      this.session?.terminate();
    } catch {
      /* already gone */
    }
    this.session = null;
    const u = this.ua;
    this.ua = null;
    this.login = null;
    this.set({ status: "off", error: null, extension: null, call: null, quality: null });
    if (!u) return;
    if (u.isRegistered()) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        u.once("unregistered", done);
        u.once("registrationFailed", done);
        setTimeout(done, 3000);
        try {
          u.unregister({ all: false });
        } catch {
          done();
        }
      });
    }
    u.removeAllListeners();
    u.stop();
  }

  private attach(s: RTCSession, direction: PhoneCall["direction"], dialled?: string) {
    this.session = s;
    this.hooks.onSession?.(s);
    let peer = dialled ?? s.remote_identity?.uri?.user ?? "unknown";
    let peerName = displayName(s.remote_identity?.display_name, peer);
    const startedAt = Date.now();
    let answeredAt: number | null = null;
    let declinedByMe = false;
    let statsTimer: ReturnType<typeof setInterval> | null = null;
    this.set({ quality: null, call: { id: s.id, direction, peer, peerName, state: direction === "incoming" ? "ringing" : "dialing", startedAt, answeredAt: null, muted: false, held: false, mic: null } });
    // getUserMedia's own error says whether the microphone is missing, blocked or busy.
    let micError: string | null = null;
    s.on("getusermediafailed", (e: unknown) => {
      micError = (e as { name?: string } | null)?.name ?? "Error";
    });
    this.media = { bytesReceived: 0, bytesSent: 0 };
    this.dtmfSent = [];

    if (direction === "incoming") this.ring.start(this.settings.ringerId ?? this.settings.speakerId);
    else this.ringback.start(this.settings.speakerId);

    const playRemote = () => {
      const pc = s.connection;
      if (!pc) return;
      const stream = new MediaStream();
      pc.getReceivers().forEach((r) => r.track && stream.addTrack(r.track));
      this.audio.srcObject = stream;
      this.applySpeaker();
      this.audio.play().catch(() => {});
    };
    s.on("peerconnection", (e: { peerconnection: RTCPeerConnection }) => e.peerconnection.addEventListener("track", playRemote));
    // Early media (183 with SDP): the network plays its own ringback or announcement.
    s.on("progress", (e: { originator: string; response?: { body?: string } }) => {
      if (e.originator === "remote" && e.response?.body) {
        this.ringback.stop();
        playRemote();
      }
    });
    const startStats = () => {
      const prev = { lost: 0, received: 0 };
      statsTimer = setInterval(() => {
        const pc = s.connection;
        if (!pc) return;
        readQuality(pc, prev)
          .then(({ bytesReceived, bytesSent, ...q }) => {
            this.media = { bytesReceived, bytesSent };
            if (this.session === s) this.set({ quality: q });
          })
          .catch(() => {});
      }, 2000);
    };
    s.on("accepted", () => {
      this.ring.stop();
      this.ringback.stop();
      playRemote();
    });
    s.on("confirmed", () => {
      this.ring.stop();
      this.ringback.stop();
      playRemote();
      answeredAt = Date.now();
      this.patchCall({ state: "talking", answeredAt });
      const track = s.connection?.getSenders().find((x) => x.track?.kind === "audio")?.track;
      if (track) this.patchCall({ mic: { label: track.label || "Microphone", test: isTestDevice(track.label) } });
      if (this.state.micIssue) this.set({ micIssue: null });
      // Record each RFC 4733 tone as the browser actually puts it on the wire.
      const dtmf = s.connection?.getSenders().find((x) => x.track?.kind === "audio")?.dtmf;
      if (dtmf) dtmf.ontonechange = (e) => e.tone && this.dtmfSent.push(e.tone);
      if (!statsTimer) startStats();
    });
    s.on("hold", () => this.patchCall({ held: true }));
    s.on("unhold", () => this.patchCall({ held: false }));
    s.on("muted", () => this.patchCall({ muted: true }));
    s.on("unmuted", () => this.patchCall({ muted: false }));
    // After a transfer the phone system names the new party in an in-dialog UPDATE or
    // re-INVITE (P-Asserted-Identity or Remote-Party-ID); show it and log it.
    const onIdentity = (e: { request?: { getHeader(name: string): string | undefined } }) => {
      const id = parseIdentity(e.request?.getHeader("P-Asserted-Identity") ?? e.request?.getHeader("Remote-Party-ID"));
      if (!id || (id.peer === peer && id.peerName === peerName)) return;
      peer = id.peer;
      peerName = id.peerName;
      this.patchCall({ peer, peerName });
    };
    s.on("update", onIdentity as never);
    s.on("reinvite", onIdentity as never);
    const end = (cause?: string) => {
      this.ring.stop();
      this.ringback.stop();
      if (statsTimer) clearInterval(statsTimer);
      if (this.session !== s) return;
      this.session = null;
      this.audio.srcObject = null;
      this.set({ call: null });
      const seconds = answeredAt ? Math.round((Date.now() - answeredAt) / 1000) : 0;
      let result: CallResult;
      let reason: string | undefined;
      if (answeredAt) result = "answered";
      else if (direction === "incoming") result = declinedByMe ? "declined" : "missed";
      else ({ result, reason } = failText(cause));
      let mic: MicIssue | undefined;
      if (micError && !answeredAt) {
        result = "failed";
        mic = micIssue(micError);
        reason = micProblem(mic);
        this.set({ micIssue: mic });
      }
      this.hooks.onCallEnded({ id: s.id, direction, peer, peerName, at: startedAt, seconds, result, reason, ...(mic ? { micIssue: mic } : {}) });
    };
    s.on("ended", () => end());
    s.on("failed", (e: { cause?: string; originator?: string }) => {
      const cause = e.originator === "local" && e.cause === JsSIP.C.causes.CANCELED ? JsSIP.C.causes.CANCELED : e.cause;
      // JsSIP emits "failed" just before "getusermediafailed", which carries the error name: wait for it.
      if (cause === JsSIP.C.causes.USER_DENIED_MEDIA_ACCESS) setTimeout(() => end(cause), 0);
      else end(cause);
    });
    (s as unknown as { __decline: () => void }).__decline = () => {
      declinedByMe = true;
    };
  }

  dial(target: string) {
    if (!this.ua || this.state.status !== "ready" || !this.login) throw new Error("The phone is not connected");
    if (this.session) throw new Error("Finish the current call first");
    const clean = cleanTarget(target);
    if (!/^\+?[0-9*#]{2,20}$/.test(clean)) throw new Error("Enter a number or extension (digits, * and # only)");
    const s = this.ua.call(`sip:${clean}@${this.login.sip_domain}`, this.mediaOptions());
    this.attach(s, "outgoing", clean);
  }

  answer() {
    const s = this.session;
    if (!s || this.state.call?.state !== "ringing" || this.state.call.direction !== "incoming") throw new Error("No call is ringing");
    this.ring.stop();
    s.answer(this.mediaOptions());
  }

  decline() {
    const s = this.session;
    if (!s) return;
    this.ring.stop();
    (s as unknown as { __decline?: () => void }).__decline?.();
    s.terminate({ status_code: 603, reason_phrase: "Decline" });
  }

  hangup() {
    this.ring.stop();
    this.ringback.stop();
    this.session?.terminate();
  }

  dismissMic() {
    this.set({ micIssue: null });
  }

  toggleMute() {
    const s = this.session;
    if (!s) return;
    if (s.isMuted().audio) s.unmute({ audio: true });
    else s.mute({ audio: true });
  }

  toggleHold() {
    const s = this.session;
    if (!s) return;
    if (s.isOnHold().local) s.unhold();
    else s.hold();
  }

  dtmf(tone: string) {
    const s = this.session;
    if (!/^[0-9*#A-D]$/i.test(tone)) return;
    if (s?.isEstablished()) s.sendDTMF(tone, { transportType: "RFC2833" } as never);
  }

  /** Blind transfer (SIP REFER). Resolves when the phone system accepts it; the call then ends here. */
  transfer(target: string): Promise<void> {
    const s = this.session;
    const login = this.login;
    if (!s || !login || !s.isEstablished()) return Promise.reject(new Error("No call to transfer"));
    const clean = cleanTarget(target);
    if (!/^\+?[0-9*#]{2,20}$/.test(clean)) return Promise.reject(new Error("Enter a number or extension"));
    return new Promise((resolve, reject) => {
      s.refer(`sip:${clean}@${login.sip_domain}`, {
        eventHandlers: {
          accepted: () => {
            resolve();
            s.terminate();
          },
          failed: () => reject(new Error("The transfer was refused")),
          requestFailed: () => reject(new Error("The transfer was refused")),
        },
      } as never);
    });
  }
}
