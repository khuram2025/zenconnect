// The browser's part of screen recording (docs/adr/0169): nothing that was to be hidden leaves the computer, and
// nothing is recorded without a fresh yes. A fake clock, recorder and service; the real capture is tested in
// e2e/screen-recording.e2e.ts.
import { beforeEach, describe, expect, it } from "vitest";
import { ScreenRecorder, type PartUpload, type RecorderStatus, type ScreenAnswer } from "../../web/src/lib/screen-recorder.js";

const SERVER = 3_600_000; // the service's clock is an hour ahead of this computer's
let now = 0;
let answer: Partial<ScreenAnswer> | Error;
let call: string | null;
let sent: PartUpload[];
let reply: "done" | "drop" | "retry" | Error;
let status: RecorderStatus;
let r: ScreenRecorder;
let recs: FakeRec[];

class FakeRec {
  state = "inactive";
  mimeType = "video/webm;codecs=vp9";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  at = 0;
  start() { this.state = "recording"; this.at = now; recs.push(this); }
  chunk() { this.at = now; this.ondataavailable?.({ data: new Blob([`${now};`]) }); }
  stop() { this.state = "inactive"; this.chunk(); this.onstop?.(); }
}
const track = () => ({ readyState: "live", stop() {}, clone: () => track() }) as unknown as MediaStreamTrack;
const iso = (t: number) => new Date(t + SERVER).toISOString();
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** Time passes; the recorder hands out a piece a second, the timer ticks twice a second. */
async function run(ms: number) {
  for (const end = now + ms; now < end; ) {
    now += 100;
    for (const x of recs) if (x.state === "recording" && now - x.at >= 1000) x.chunk();
    if (now % 500 === 0) r.tick();
    await flush();
  }
}
const text = async (p: PartUpload) => (await p.blob.text()).split(";").filter(Boolean).map(Number);
/** The moments (this computer's clock) of all pieces that left the computer. */
const left = async () => (await Promise.all(sent.map(text))).flat();

beforeEach(() => {
  now = 0; answer = { record: true, reason: "recording", until: null }; call = null; sent = []; reply = "done"; recs = [];
  let n = 0;
  r = new ScreenRecorder({
    now: () => now,
    current: async () => call,
    state: async () => { if (answer instanceof Error) throw answer; return { record: false, reason: "off", until: null, now: iso(now), ...answer }; },
    upload: async (p) => { if (reply instanceof Error) throw reply; if (reply === "done") sent.push(p); return reply; },
    recorder: () => new FakeRec() as unknown as MediaRecorder,
    id: () => `part-${++n}`,
  }, (s) => { status = s; });
});

describe("screen recorder", () => {
  it("records only during a call, in parts, on the service's clock", async () => {
    r.attach(track());
    await run(10_000);
    expect(recs).toHaveLength(0);
    call = "c1";
    await run(40_000);
    expect(status).toMatchObject({ recording: true, callId: "c1" });
    expect(sent.length).toBe(2);
    expect(sent[0]!.mime).toBe("video/webm");
    const [a, b] = sent;
    expect(a!.to.getTime() - a!.from.getTime()).toBeGreaterThan(13_000);
    expect(a!.from.getTime() - SERVER).toBeGreaterThan(10_000);
    expect(b!.from.getTime() - a!.to.getTime()).toBeLessThan(600); // no gap to speak of
    answer = { record: false, reason: "ended", until: iso(now) };
    call = null;
    await run(5000);
    expect(status).toMatchObject({ recording: false, callId: null, waiting: 0 });
    expect(sent).toHaveLength(3);
    const n = recs.length;
    await run(20_000);
    expect(recs).toHaveLength(n);
  });

  it("throws away what was recorded from a second before a payment, before anything is sent", async () => {
    r.attach(track());
    call = "c1";
    await run(24_000);
    const paid = now; // the service learns of it, this browser asks up to 1.5 s later
    answer = { record: false, reason: "payment", until: iso(paid) };
    await run(20_000);
    expect(status).toMatchObject({ recording: false, reason: "payment", callId: "c1" });
    expect(sent).toHaveLength(2);
    expect(Math.max(...(await left()))).toBeLessThanOrEqual(paid - 1000);
    expect(sent[1]!.to.getTime() - SERVER).toBeLessThanOrEqual(paid - 1000);
    const again = now;
    answer = { record: true, reason: "recording", until: null };
    await run(20_000);
    expect((await left()).filter((t) => t > paid - 1000 && t < again)).toEqual([]);
    expect(sent.length).toBe(3);
  });

  it("cuts a finished part too when the payment began before its end", async () => {
    r.attach(track());
    call = "c1";
    await run(2000); // recording from about here
    answer = new Error("offline for a moment");
    await run(3000);
    answer = { record: true, reason: "recording", until: null };
    await run(9500);
    answer = new Error("offline");
    await run(3500); // the 15 s part is finished meanwhile, but not confirmed
    expect(sent).toHaveLength(0);
    answer = { record: false, reason: "payment", until: iso(12_000) };
    await run(5000);
    expect(sent).toHaveLength(1);
    expect(Math.max(...(await left()))).toBeLessThanOrEqual(11_000);
  });

  it("stops without an answer, and keeps only what was confirmed", async () => {
    r.attach(track());
    call = "c1";
    await run(8000);
    answer = new Error("service away");
    const away = now;
    await run(8000);
    expect(status).toMatchObject({ recording: false, reason: "no_answer" });
    expect(sent).toHaveLength(0);
    answer = { record: true, reason: "recording", until: null };
    await run(3000);
    expect(status.recording).toBe(true);
    expect(Math.max(...(await left()))).toBeLessThanOrEqual(away);
  });

  it("stops at once on the pause button, and waits for a new yes after it", async () => {
    r.attach(track());
    call = "c1";
    await run(5000);
    const release = r.hold();
    const pressed = now;
    expect(recs.at(-1)!.state).toBe("inactive");
    await run(4000); // the service still says yes: the request is on its way
    expect(status.recording).toBe(false);
    answer = { record: false, reason: "paused", until: iso(pressed) };
    release();
    await run(4000);
    expect(status).toMatchObject({ recording: false, reason: "paused" });
    expect((await left()).filter((t) => t > pressed)).toEqual([]);
    answer = { record: true, reason: "recording", until: null };
    await run(3000);
    expect(status.recording).toBe(true);
  });

  it("sends nothing more once consent is withdrawn", async () => {
    r.attach(track());
    call = "c1";
    reply = "retry";
    await run(20_000);
    expect(status.waiting).toBeGreaterThan(0);
    r.discard();
    reply = "done";
    await run(20_000);
    expect(sent).toEqual([]);
    expect(status).toMatchObject({ recording: false, waiting: 0 });
  });

  it("tries again when a part can't be sent, and lets go of refused ones", async () => {
    r.attach(track());
    call = "c1";
    reply = new Error("network");
    await run(20_000);
    reply = "done";
    await run(5000);
    expect(sent.map((p) => p.id)).toEqual(["part-1"]);
    reply = "drop";
    await run(15_000);
    reply = "done";
    await run(15_000);
    expect(sent.map((p) => p.id)).toEqual(["part-1", "part-3"]);
  });

  it("finishes and sends the last part when the person stops sharing", async () => {
    r.attach(track());
    call = "c1";
    await run(8000);
    r.detach();
    await run(4000);
    expect(sent).toHaveLength(1);
    expect(status).toMatchObject({ recording: false, waiting: 0 });
  });
});
