// A plain JsSIP phone for extension 1002, driven by the end-to-end tests through window.peer.
import * as JsSIP from "jssip";

type Session = InstanceType<typeof JsSIP.UA> extends { call(...a: never[]): infer S } ? S : never;

const state = { registered: false, session: null as Session | null, call: "idle" as string, incomingFrom: null as string | null, ended: 0, failedCause: null as string | null };
const media = { mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] }, rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false } };

function track(s: Session, outgoing: boolean) {
  state.session = s;
  state.failedCause = null;
  if (outgoing) s.on("progress", () => (state.call = "ringing"));
  s.on("confirmed", () => (state.call = "talking"));
  s.on("ended", () => {
    state.call = "idle";
    state.ended++;
    state.session = null;
  });
  s.on("failed", (e: { cause?: string }) => {
    state.call = "idle";
    state.failedCause = e.cause ?? "failed";
    state.ended++;
    state.session = null;
  });
}

let ua: JsSIP.UA;
(window as unknown as { peer: unknown }).peer = {
  start(ext: string, ha1: string, domain: string) {
    ua = new JsSIP.UA({ sockets: [new JsSIP.WebSocketInterface(`wss://${location.host}/sip/ws`)], uri: `sip:${ext}@${domain}`, authorization_user: ext, realm: domain, ha1, register: true, session_timers: false, user_agent: "ZenConnect-TestPeer", display_name: "Omar Caller" });
    ua.on("registered", () => (state.registered = true));
    ua.on("newRTCSession", (e: { originator: string; session: Session }) => {
      if (e.originator !== "remote") return;
      state.incomingFrom = (e.session as unknown as { remote_identity: { uri: { user: string } } }).remote_identity.uri.user;
      state.call = "incoming";
      track(e.session, false);
    });
    ua.start();
  },
  call(target: string, domain: string) {
    track(ua.call(`sip:${target}@${domain}`, media) as Session, true);
    state.call = "calling";
  },
  answer() {
    (state.session as unknown as { answer(o: unknown): void })?.answer(media);
  },
  hangup() {
    (state.session as unknown as { terminate(): void })?.terminate();
  },
  state: () => ({ registered: state.registered, call: state.call, incomingFrom: state.incomingFrom, ended: state.ended, failedCause: state.failedCause }),
  /** Audio packets and bytes received from the other side so far. */
  async stats() {
    const pc = (state.session as unknown as { connection?: RTCPeerConnection })?.connection;
    if (!pc) return null;
    let packets = 0, bytes = 0, codec = "";
    const codecs = new Map<string, string>();
    (await pc.getStats()).forEach((s: Record<string, unknown>) => {
      if (s.type === "codec") codecs.set(s.id as string, String(s.mimeType));
    });
    (await pc.getStats()).forEach((s: Record<string, unknown>) => {
      if (s.type === "inbound-rtp" && s.kind === "audio") {
        packets += Number(s.packetsReceived ?? 0);
        bytes += Number(s.bytesReceived ?? 0);
        codec = codecs.get(s.codecId as string) ?? codec;
      }
    });
    return { packets, bytes, codec };
  },
};
