/**
 * Records a person's screen while they are on a recorded call (docs/adr/0169-screen-recording.md).
 *
 * The recordings service decides, this only obeys: every second and a half it asks whether to record. No answer
 * means no recording. The picture is cut into parts of about 15 seconds, and a part leaves the browser only after
 * the service has confirmed, for a moment later than the end of the part, that nothing was to be hidden. When a
 * payment or a pause begins, everything from one second before it is thrown away here, before it is sent. The
 * service checks the same rules again and refuses what overlaps a pause.
 *
 * Times: `now()` is this computer's steady clock in ms; the service's clock is learned from its answers, so a
 * computer with a wrong clock still records the right moments.
 */
export interface ScreenAnswer { record: boolean; reason: string; until: string | null; now: string }
export interface PartUpload { id: string; callId: string; from: Date; to: Date; mime: string; blob: Blob }
export interface RecorderDeps {
  now(): number;
  /** The recorded call this person is on, on whatever phone; null for none. */
  current(): Promise<string | null>;
  state(callId: string): Promise<ScreenAnswer>;
  /** "drop": the service does not want this part. "retry": it could not be reached. */
  upload(part: PartUpload): Promise<"done" | "drop" | "retry">;
  recorder(track: MediaStreamTrack): MediaRecorder;
  id(): string;
}
export interface RecorderStatus { recording: boolean; callId: string | null; reason: string | null; waiting: number }

export const POLL_MS = 1500;
const IDLE_POLL_MS = 3000;
const PART_MS = 15_000;
const PART_BYTES = 1_400_000; // the console's web server takes 2 MB in one request
const STALE_MS = 5000; // longest time on an old answer
const BEFORE_PAUSE_MS = 1000;
const KEEP_TRYING_MS = 10 * 60_000;
const MAX_WAITING = 40;

interface Part { id: string; callId: string; start: number; chunks: Array<{ blob: Blob; end: number }>; end: number | null; cut: number; ready: boolean; rec: MediaRecorder | null; track: MediaStreamTrack | null }

export class ScreenRecorder {
  private track: MediaStreamTrack | null = null;
  private callId: string | null = null;
  private lastYes = -Infinity;
  private lastPoll = -Infinity;
  private polling = false;
  private holds = 0;
  private heldAt = -Infinity;
  private active: Part | null = null;
  private parts: Part[] = []; // finished or being finished, waiting to be confirmed
  private queue: Array<PartUpload & { since: number }> = [];
  private sending = false;
  private retryAt = 0;
  private offset = 0;
  private reason: string | null = null;
  private last = "";
  constructor(private readonly deps: RecorderDeps, private readonly onChange: (s: RecorderStatus) => void = () => undefined) {}

  /** The person shares their screen. */
  attach(track: MediaStreamTrack) {
    this.track = track;
    this.lastPoll = -Infinity;
  }

  /** The person stopped sharing. What was recorded up to here is still confirmed and sent. */
  detach() {
    this.track = null;
    this.stop(this.deps.now());
  }

  /** The person withdrew their consent or signed out: nothing more leaves this computer. */
  discard() {
    this.track = null;
    this.stop(-Infinity);
    this.parts = [];
    this.queue = [];
    this.changed();
  }

  /**
   * Stops at once, without waiting for the service (the pause button). Recording starts again only after `release`
   * and a new yes from the service.
   */
  hold(): () => void {
    this.holds++;
    this.heldAt = this.deps.now();
    this.stop(this.heldAt);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.holds--;
      this.heldAt = this.deps.now();
      this.lastPoll = -Infinity;
    };
  }

  /** Call this about twice a second, from a timer that background tabs do not slow down. */
  tick() {
    const now = this.deps.now();
    if (this.active && now - this.lastYes > STALE_MS) {
      this.reason = "no_answer";
      this.stop(this.lastYes);
    } else if (this.active && (now - this.active.start >= PART_MS || size(this.active) > PART_BYTES)) {
      this.finish(this.active, Infinity);
      this.active = null;
      this.begin(now);
    }
    if (!this.polling && (this.track || this.parts.length) && now - this.lastPoll >= (this.callId ? POLL_MS : IDLE_POLL_MS)) void this.poll(now);
    void this.send(now);
    this.changed();
  }

  private async poll(sent: number) {
    this.polling = true;
    this.lastPoll = sent;
    try {
      const callId = this.callId ?? (await this.deps.current());
      if (!callId) {
        this.reason = null;
        return;
      }
      const asked = this.deps.now();
      const a = await this.deps.state(callId);
      const got = this.deps.now();
      const server = Date.parse(a.now);
      if (!Number.isFinite(server)) return;
      this.offset = server - (asked + got) / 2;
      this.callId = callId;
      this.reason = a.reason;
      if (a.record) {
        this.lastYes = Math.max(this.lastYes, asked);
        this.confirm(asked);
        if (!this.active && this.track && !this.holds && asked > this.heldAt) this.begin(this.deps.now());
      } else {
        const until = a.until ? Date.parse(a.until) - this.offset - BEFORE_PAUSE_MS : this.lastYes;
        this.stop(until);
        for (const p of this.parts) this.trim(p, until);
        this.confirm(Infinity);
        if (["ended", "left", "no_call", "not_recorded", "stopped", "off", "not_covered"].includes(a.reason) && !this.active) this.callId = null;
      }
    } catch {
      /* no answer: tick() stops the recording when this goes on */
    } finally {
      this.polling = false;
      this.changed();
    }
  }

  private begin(now: number) {
    if (!this.track || !this.callId || this.track.readyState !== "live") return;
    // A copy of the track makes the browser deliver a full picture at once, also of a screen that does not move.
    const track = this.track.clone();
    const part: Part = { id: this.deps.id(), callId: this.callId, start: now, chunks: [], end: null, cut: Infinity, ready: false, rec: null, track };
    try {
      const rec = this.deps.recorder(track);
      part.rec = rec;
      rec.ondataavailable = (e) => {
        const end = this.deps.now();
        if (e.data.size > 0 && end <= part.cut) part.chunks.push({ blob: e.data, end });
      };
      rec.onstop = () => {
        track.stop();
        part.end = Math.min(this.deps.now(), part.cut);
      };
      rec.onerror = () => this.stop(-Infinity);
      rec.start(1000);
      this.active = part;
    } catch {
      track.stop();
    }
  }

  /** Ends the running part; nothing after `until` is kept. */
  private stop(until: number) {
    if (this.active) this.finish(this.active, until);
    this.active = null;
  }

  private finish(part: Part, until: number) {
    this.trim(part, until);
    this.parts.push(part);
    if (part.rec && part.rec.state !== "inactive") part.rec.stop();
    else part.end ??= Math.min(this.deps.now(), part.cut);
  }

  /** Forgets every piece that reaches beyond `until`: a piece holds about a second, so it goes as a whole. */
  private trim(part: Part, until: number) {
    if (until >= part.cut) return;
    part.cut = until;
    part.chunks = part.chunks.filter((c) => c.end <= until);
  }

  /** Everything recorded before `asked` may be sent. */
  private confirm(asked: number) {
    for (const p of this.parts) if (p.end !== null ? p.end <= asked : asked === Infinity) p.ready = true;
    this.release();
  }

  private release() {
    this.parts = this.parts.filter((p) => {
      if (p.end === null || !p.ready) return true;
      const end = p.chunks.at(-1)?.end;
      if (end === undefined || end - p.start < 500) return false;
      const mime = (p.rec?.mimeType || p.chunks[0]!.blob.type || "video/webm").split(";")[0]!;
      this.queue.push({
        id: p.id, callId: p.callId, mime, blob: new Blob(p.chunks.map((c) => c.blob), { type: mime }),
        from: new Date(p.start + this.offset), to: new Date(end + this.offset), since: this.deps.now(),
      });
      return false;
    });
    while (this.queue.length > MAX_WAITING) this.queue.shift();
  }

  private async send(now: number) {
    this.release();
    if (this.sending || now < this.retryAt) return;
    const next = this.queue[0];
    if (!next) return;
    this.sending = true;
    try {
      const r = await this.deps.upload(next).catch(() => "retry" as const);
      if (r !== "retry" || this.deps.now() - next.since > KEEP_TRYING_MS) this.queue = this.queue.filter((q) => q !== next);
      else this.retryAt = this.deps.now() + 3000;
    } finally {
      this.sending = false;
      this.changed();
    }
  }

  private changed() {
    const s: RecorderStatus = { recording: !!this.active, callId: this.callId, reason: this.reason, waiting: this.queue.length + this.parts.length };
    const k = JSON.stringify(s);
    if (k === this.last) return;
    this.last = k;
    this.onChange(s);
  }
}

const size = (p: Part) => p.chunks.reduce((n, c) => n + c.blob.size, 0);

/** The best video format this browser can record; null when it can't. */
export function screenMime(): string | null {
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getDisplayMedia) return null;
  return ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"].find((m) => MediaRecorder.isTypeSupported(m)) ?? null;
}
