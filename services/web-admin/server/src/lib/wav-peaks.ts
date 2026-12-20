import { open, stat } from "node:fs/promises";

/**
 * Loudness of a WAV recording in `n` slices of time, per channel, 0..100 (peak of each slice, relative to
 * full scale). FreeSWITCH writes 16-bit PCM; 8-bit, mu-law, A-law and 32-bit float are read too. The file is
 * streamed in 256 KB reads, so a long call does not sit in memory. Results are kept for files that have not
 * changed (the player asks again each time a recording is opened).
 */
export interface Peaks { channels: number; sample_rate: number; duration_sec: number; buckets: number; peaks: number[][] }

const cache = new Map<string, Peaks>();
const CACHE_MAX = 300;

export async function wavPeaks(file: string, size: number, n: number): Promise<Peaks> {
  const st = await stat(file);
  const key = `${file}:${st.mtimeMs}:${size}:${n}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const out = await compute(file, n);
  cache.set(key, out);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return out;
}

interface Format { format: number; channels: number; rate: number; bits: number; dataStart: number; dataLen: number }

export async function readFormat(fh: { read: (b: Buffer, o: number, l: number, p: number) => Promise<{ bytesRead: number }> }, fileSize: number): Promise<Format> {
  const head = Buffer.alloc(12);
  await fh.read(head, 0, 12, 0);
  if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let pos = 12;
  let fmt: Omit<Format, "dataStart" | "dataLen"> | null = null;
  const ch = Buffer.alloc(8);
  while (pos + 8 <= fileSize) {
    await fh.read(ch, 0, 8, pos);
    const id = ch.toString("ascii", 0, 4);
    const len = ch.readUInt32LE(4);
    if (id === "fmt ") {
      const b = Buffer.alloc(Math.min(len, 40));
      await fh.read(b, 0, b.length, pos + 8);
      let format = b.readUInt16LE(0);
      if (format === 0xfffe && b.length >= 26) format = b.readUInt16LE(24); // WAVE_FORMAT_EXTENSIBLE: sub-format
      fmt = { format, channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
    } else if (id === "data") {
      if (!fmt) throw new Error("data before fmt");
      // A file still being written can say 0 or more than is there: use what is on disk.
      const dataLen = len === 0 || pos + 8 + len > fileSize ? fileSize - pos - 8 : len;
      return { ...fmt, dataStart: pos + 8, dataLen };
    }
    pos += 8 + len + (len % 2);
  }
  throw new Error("no audio data");
}

function ulaw(u: number): number {
  u = ~u & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return (u & 0x80 ? 0x84 - t : t - 0x84) / 32768;
}
function alaw(a: number): number {
  a ^= 0x55;
  let t = (a & 0x0f) << 4;
  const seg = (a & 0x70) >> 4;
  if (seg === 0) t += 8;
  else if (seg === 1) t += 0x108;
  else t = (t + 0x108) << (seg - 1);
  return (a & 0x80 ? t : -t) / 32768;
}

async function compute(file: string, n: number): Promise<Peaks> {
  const fh = await open(file, "r");
  try {
    const st = await fh.stat();
    const f = await readFormat(fh, st.size);
    const bytes = f.bits / 8;
    if (![1, 3, 6, 7].includes(f.format) || !Number.isInteger(bytes) || bytes < 1 || f.channels < 1 || f.channels > 8) {
      throw new Error(`unsupported WAV format ${f.format}/${f.bits}`);
    }
    const frame = bytes * f.channels;
    const frames = Math.floor(f.dataLen / frame);
    const buckets = Math.max(1, Math.min(n, frames));
    const peaks = Array.from({ length: f.channels }, () => new Array<number>(buckets).fill(0));
    const sample = (b: Buffer, o: number): number => {
      if (f.format === 7) return ulaw(b[o]!);
      if (f.format === 6) return alaw(b[o]!);
      if (f.format === 3) return bytes === 4 ? b.readFloatLE(o) : b.readDoubleLE(o);
      if (bytes === 1) return (b[o]! - 128) / 128;
      if (bytes === 2) return b.readInt16LE(o) / 32768;
      if (bytes === 3) return b.readIntLE(o, 3) / 8388608;
      return b.readInt32LE(o) / 2147483648;
    };
    const chunkFrames = Math.max(1, Math.floor((256 * 1024) / frame));
    const buf = Buffer.alloc(chunkFrames * frame);
    for (let done = 0; done < frames; ) {
      const want = Math.min(chunkFrames, frames - done);
      const { bytesRead } = await fh.read(buf, 0, want * frame, f.dataStart + done * frame);
      const got = Math.floor(bytesRead / frame);
      if (got === 0) break;
      for (let i = 0; i < got; i++) {
        const k = Math.min(buckets - 1, Math.floor(((done + i) * buckets) / frames));
        for (let c = 0; c < f.channels; c++) {
          const v = Math.abs(sample(buf, i * frame + c * bytes));
          if (v > peaks[c]![k]!) peaks[c]![k] = v;
        }
      }
      done += got;
    }
    return {
      channels: f.channels, sample_rate: f.rate, duration_sec: Math.round((frames / f.rate) * 100) / 100, buckets,
      peaks: peaks.map((p) => p.map((v) => Math.min(100, Math.round(v * 100)))),
    };
  } finally {
    await fh.close();
  }
}
