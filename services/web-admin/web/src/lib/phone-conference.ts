import { PlainError } from "@/lib/api";

/**
 * A conference the browser mixes itself: everyone on the merged calls hears my microphone and all the
 * others. Each call stays its own call on the phone system, so history, recordings and permissions work as
 * for any call, and no conference room is needed. It lasts while this page keeps it; leaving it can join the
 * two remaining people with a transfer.
 */
interface Leg { sender: RTCRtpSender; original: MediaStreamTrack; out: MediaStreamAudioDestinationNode; input: MediaStreamAudioSourceNode }

const audioSender = (pc: RTCPeerConnection) => pc.getSenders().find((s) => s.track?.kind === "audio");
const audioReceiver = (pc: RTCPeerConnection) => pc.getReceivers().find((r) => r.track?.kind === "audio" && r.track.readyState === "live");

export class Conference {
  private ctx = new AudioContext();
  private legs = new Map<string, Leg>();
  private mic: MediaStreamTrack | null = null;
  private gain = this.ctx.createGain();
  private closed = false;

  get members(): string[] {
    return [...this.legs.keys()];
  }

  setMuted(muted: boolean) {
    this.gain.gain.value = muted ? 0 : 1;
  }

  async add(id: string, pc: RTCPeerConnection) {
    if (this.closed || this.legs.has(id)) return;
    const sender = audioSender(pc);
    const receiver = audioReceiver(pc);
    const original = sender?.track;
    if (!sender || !original || !receiver) throw new PlainError("One of the calls has no sound yet. Try again in a moment.");
    void this.ctx.resume().catch(() => {});
    if (!this.mic) {
      // My microphone for the whole conference: its own copy, so it outlives the call it came from.
      this.mic = original.clone();
      this.mic.enabled = true;
      this.ctx.createMediaStreamSource(new MediaStream([this.mic])).connect(this.gain);
    }
    const out = this.ctx.createMediaStreamDestination();
    out.channelCount = 1;
    const input = this.ctx.createMediaStreamSource(new MediaStream([receiver.track]));
    this.gain.connect(out);
    for (const other of this.legs.values()) {
      other.input.connect(out);
      input.connect(other.out);
    }
    this.legs.set(id, { sender, original, out, input });
    await sender.replaceTrack(out.stream.getAudioTracks()[0]!);
  }

  /** Takes a call out; it gets its own microphone track back (JsSIP's mute and hold work on that one). */
  async remove(id: string) {
    const leg = this.legs.get(id);
    if (!leg) return;
    this.legs.delete(id);
    leg.input.disconnect();
    this.gain.disconnect(leg.out);
    for (const other of this.legs.values()) {
      try { other.input.disconnect(leg.out); } catch { /* not connected */ }
    }
    try {
      if (leg.original.readyState === "live") await leg.sender.replaceTrack(leg.original);
    } catch {
      /* the call has ended */
    }
    leg.out.stream.getTracks().forEach((t) => t.stop());
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.members.map((id) => this.remove(id)));
    this.mic?.stop();
    await this.ctx.close().catch(() => {});
  }
}
