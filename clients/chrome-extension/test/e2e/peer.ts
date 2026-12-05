// Far-end test phones for the end-to-end test: plain JsSIP user agents in an ordinary web page,
// registered on the same Kamailio as the extension. The test drives them through window.peer.
import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";

interface CallRec {
  id: string;
  direction: "incoming" | "outgoing";
  from: string;
  to: string;
  status: "ringing" | "progress" | "confirmed" | "ended" | "failed";
  cause: string | null;
  statusCode: number | null;
  heldByRemote: boolean;
  dialled: string | null;
  identity: string | null;
  session: RTCSession;
}

interface PhoneRec { ua: JsSIP.UA; registered: boolean; calls: CallRec[]; autoAnswer: boolean; events: string[]; domain: string }

if (location.search.includes("debug")) JsSIP.debug.enable("JsSIP:*");

const phones: Record<string, PhoneRec> = {};
const media = { mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] as RTCIceServer[] } };

function track(p: PhoneRec, s: RTCSession, direction: CallRec["direction"], to: string, request?: { getHeader(n: string): string | undefined }) {
  const c: CallRec = {
    id: s.id, direction, from: s.remote_identity?.uri?.user ?? "", to, status: direction === "incoming" ? "ringing" : "progress",
    cause: null, statusCode: null, heldByRemote: false, dialled: request?.getHeader("X-Dialled") ?? null, identity: null, session: s,
  };
  p.calls.push(c);
  s.on("progress", (e: { originator: string }) => { if (e.originator === "remote" && c.status !== "confirmed") c.status = "progress"; });
  s.on("confirmed", () => {
    c.status = "confirmed";
    // Play what the phone hears: Chrome measures received audio energy only for played tracks.
    const a = document.createElement("audio");
    a.autoplay = true;
    a.srcObject = new MediaStream(s.connection.getReceivers().map((r) => r.track).filter(Boolean) as MediaStreamTrack[]);
    document.body.appendChild(a);
    s.on("ended", () => a.remove());
  });
  s.on("ended", (e: { cause: string }) => { c.status = "ended"; c.cause = e.cause; p.events.push(`ended:${e.cause}`); });
  s.on("failed", (e: { cause: string; message?: { status_code?: number } }) => { c.status = "failed"; c.cause = e.cause; c.statusCode = e.message?.status_code ?? null; p.events.push(`failed:${e.cause}`); });
  s.on("hold", (e: { originator: string }) => { if (e.originator === "remote") { c.heldByRemote = true; p.events.push("held-by-remote"); } });
  s.on("unhold", (e: { originator: string }) => { if (e.originator === "remote") { c.heldByRemote = false; p.events.push("resumed-by-remote"); } });
  // Blind transfer: accept the REFER and call the target, like a phone system would.
  s.on("refer", (e: { request: { refer_to: { uri: { user: string } } }; accept: (cb: (ns: RTCSession) => void, opts: unknown) => void }) => {
    const target = e.request.refer_to.uri.user;
    p.events.push(`refer:${target}`);
    e.accept((ns) => track(p, ns, "outgoing", target), media);
  });
  return c;
}

const peer = {
  start(ext: string, ha1: string, ws: string, domain: string, autoAnswer = false): Promise<void> {
    return new Promise((resolve, reject) => {
      const ua = new JsSIP.UA({
        sockets: [new JsSIP.WebSocketInterface(ws)], uri: `sip:${ext}@${domain}`, authorization_user: ext, realm: domain, ha1,
        display_name: `Peer ${ext}`, register: true, session_timers: false, user_agent: "ZC-Test-Peer",
      });
      const p: PhoneRec = { ua, registered: false, calls: [], autoAnswer, events: [], domain };
      phones[ext] = p;
      ua.on("registered", () => { p.registered = true; resolve(); });
      ua.on("registrationFailed", (e: { cause: string }) => reject(new Error(e.cause)));
      ua.on("newRTCSession", (e: { originator: string; session: RTCSession; request: { getHeader(n: string): string | undefined } }) => {
        if (e.originator !== "remote") return;
        const c = track(p, e.session, "incoming", ext, e.request);
        p.events.push(`incoming:${c.from}`);
        if (p.autoAnswer) setTimeout(() => e.session.isEnded() || e.session.answer(media), 300);
      });
      ua.start();
    });
  },
  setAutoAnswer(ext: string, on: boolean) { phones[ext]!.autoAnswer = on; },
  call(ext: string, target: string) {
    const p = phones[ext]!;
    const s = p.ua.call(`sip:${target}@${p.domain}`, media);
    track(p, s, "outgoing", target);
    return s.id;
  },
  last(ext: string) { return phones[ext]!.calls.at(-1)?.session; },
  answer(ext: string) { peer.last(ext)!.answer(media); },
  hangup(ext: string) { peer.last(ext)!.terminate(); },
  async state(ext: string) {
    const p = phones[ext]!;
    const calls = await Promise.all(p.calls.map(async (c) => {
      let bytesReceived = 0, energy = 0, codec: string | null = null;
      const pc = c.session.connection;
      if (pc && c.status === "confirmed") {
        const st = await pc.getStats();
        const codecs = new Map<string, string>();
        st.forEach((s: Record<string, unknown>) => { if (s.type === "codec") codecs.set(s.id as string, String(s.mimeType)); });
        st.forEach((s: Record<string, unknown>) => {
          if (s.type === "inbound-rtp" && s.kind === "audio") {
            bytesReceived = Number(s.bytesReceived ?? 0);
            codec = codecs.get(s.codecId as string) ?? null;
          }
          if (s.type === "media-source" && s.kind === "audio") void 0;
        });
        // Energy of what this phone hears (the extension's microphone), from the received track.
        const recv = pc.getReceivers().find((r) => r.track?.kind === "audio");
        const stats = recv ? await recv.getStats() : null;
        stats?.forEach((s: Record<string, unknown>) => { if (s.type === "inbound-rtp") energy = Number(s.totalAudioEnergy ?? 0); });
      }
      const { session: _s, ...rest } = c;
      return { ...rest, bytesReceived, energy, codec };
    }));
    return { registered: p.registered, events: p.events, calls };
  },
};

(window as unknown as { peer: typeof peer }).peer = peer;
