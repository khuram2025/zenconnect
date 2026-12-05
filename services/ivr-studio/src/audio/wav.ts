// Checks an uploaded prompt recording. The runtime plays WAV files directly,
// so only what FreeSWITCH plays without transcoding surprises is accepted:
// RIFF/WAVE, 16-bit PCM, mono, 8 or 16 kHz. The console converts any audio
// the browser can decode (MP3, M4A, a microphone recording) before upload.

export interface WavInfo {
  sample_rate: number;
  duration_ms: number;
}

export const MAX_PROMPT_BYTES = 5 * 1024 * 1024;

export class WavError extends Error {}

export function parseWav(buf: Buffer): WavInfo {
  if (buf.length < 44 || buf.length > MAX_PROMPT_BYTES) throw new WavError(`A recording must be between 44 bytes and ${MAX_PROMPT_BYTES / 1024 / 1024} MB.`);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new WavError("Not a WAV file (RIFF/WAVE header missing).");
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  let dataBytes: number | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length) throw new WavError("The WAV format chunk is truncated.");
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      dataBytes = Math.min(size, buf.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt) throw new WavError("The WAV file has no format chunk.");
  if (dataBytes === undefined) throw new WavError("The WAV file has no audio data.");
  // 0xFFFE = WAVE_FORMAT_EXTENSIBLE, which browsers and tools also write for plain PCM.
  if (fmt.format !== 1 && fmt.format !== 0xfffe) throw new WavError("Only uncompressed PCM WAV is accepted.");
  if (fmt.bits !== 16) throw new WavError("Use 16-bit samples.");
  if (fmt.channels !== 1) throw new WavError("Use a mono recording.");
  if (fmt.rate !== 8000 && fmt.rate !== 16000) throw new WavError("Use 8 kHz or 16 kHz audio.");
  const duration_ms = Math.round((dataBytes / (fmt.rate * 2)) * 1000);
  if (duration_ms > 10 * 60 * 1000) throw new WavError("A prompt can be at most 10 minutes long.");
  return { sample_rate: fmt.rate, duration_ms };
}

/** A silent or test WAV (used by tests and the console's sample). */
export function makeWav(samples: Int16Array, rate = 8000): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
