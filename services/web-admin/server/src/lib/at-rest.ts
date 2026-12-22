import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";

/**
 * Encryption at rest (docs/adr/0167-encryption-at-rest.md).
 *
 * Recordings: the recordings service encrypts the files; here they are only read. The format is the one of
 * services/recordings/internal/recfile (see its header comment); both test against its testdata/vector.json.
 * Trunk passwords: sealed here before they are stored, opened only by pbx-provisioner (trunksecrets.py).
 */
export type EncryptionMode = "off" | "on" | "decrypt";
export interface KeyRing { current: string | null; keys: Map<string, Buffer> }

/** "id:base64,id:base64", 32 bytes each; the first encrypts, all of them decrypt. */
export function parseKeyRing(spec: string | undefined, name: string): KeyRing {
  const ring: KeyRing = { current: null, keys: new Map() };
  for (const part of (spec ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf(":");
    const id = part.slice(0, at);
    const key = Buffer.from(part.slice(at + 1), "base64");
    if (at < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`${name}: each entry must be <id>:<base64 key>`);
    if (key.length !== 32) throw new Error(`${name}: key "${id}" is not 32 bytes in base64`);
    if (ring.keys.has(id)) throw new Error(`${name}: key id "${id}" is used twice`);
    ring.keys.set(id, key);
    ring.current ??= id;
  }
  return ring;
}

export function parseMode(v: string | undefined, name: string): EncryptionMode {
  if (!v) return "off";
  if (v === "off" || v === "on" || v === "decrypt") return v;
  throw new Error(`${name} must be off, on or decrypt`);
}

export class RecordingLocked extends Error {}
export class RecordingDamaged extends Error {}

const MAGIC = Buffer.from("ZCENC\0\u0001\n", "latin1");
const HEADER = 112;
const TAG = 16;
const MAX_PART = 4 << 20;

/** An open recording, plain or encrypted, read as the plain file. Close it when done. */
export class RecordingFile {
  private have = -1;
  private part = Buffer.alloc(0);
  private constructor(
    private readonly fh: FileHandle,
    readonly size: number,
    readonly mtimeMs: number,
    private readonly seal: { dek: Buffer; part: number } | null,
  ) {}

  /** `rel` is the file's path on the recordings volume: the encryption is bound to it. */
  static async open(file: string, rel: string, ring: KeyRing): Promise<RecordingFile> {
    const fh = await open(file, "r");
    try {
      const st = await fh.stat();
      const h = Buffer.alloc(HEADER);
      const { bytesRead } = await fh.read(h, 0, HEADER, 0);
      if (bytesRead < MAGIC.length || !h.subarray(0, MAGIC.length).equals(MAGIC)) return new RecordingFile(fh, st.size, st.mtimeMs, null);
      if (bytesRead < HEADER) throw new RecordingDamaged("header cut short");
      const id = h.toString("latin1", 8, 40).replace(/\0+$/, "");
      const key = ring.keys.get(id);
      if (!key) throw new RecordingLocked(`no recording key "${id}"`);
      const d = createDecipheriv("aes-256-gcm", key, h.subarray(40, 52));
      d.setAAD(Buffer.concat([h.subarray(0, 40), h.subarray(100, HEADER), Buffer.from(rel, "utf8")]));
      d.setAuthTag(h.subarray(84, 100));
      let dek: Buffer;
      try {
        dek = Buffer.concat([d.update(h.subarray(52, 84)), d.final()]);
      } catch {
        throw new RecordingDamaged("the file does not match its seal");
      }
      const part = h.readUInt32BE(100);
      const size = Number(h.readBigUInt64BE(104));
      if (part < 1 || part > MAX_PART || !Number.isSafeInteger(size) || st.size !== HEADER + size + Math.ceil(size / part) * TAG) {
        throw new RecordingDamaged("wrong length");
      }
      return new RecordingFile(fh, size, st.mtimeMs, { dek, part });
    } catch (e) {
      await fh.close();
      throw e;
    }
  }

  get encrypted(): boolean {
    return this.seal !== null;
  }

  /** Like FileHandle.read, over the plain audio. */
  async read(buf: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> {
    if (!this.seal) return this.fh.read(buf, offset, length, position);
    let done = 0;
    while (done < length && position + done < this.size) {
      const at = position + done;
      const i = Math.floor(at / this.seal.part);
      await this.load(i);
      const n = this.part.copy(buf, offset + done, at - i * this.seal.part, at - i * this.seal.part + length - done);
      if (n === 0) break;
      done += n;
    }
    return { bytesRead: done };
  }

  private async load(i: number): Promise<void> {
    if (this.have === i) return;
    const { dek, part } = this.seal!;
    this.have = -1;
    const raw = Buffer.alloc(Math.min(part, this.size - i * part) + TAG);
    const { bytesRead } = await this.fh.read(raw, 0, raw.length, HEADER + i * (part + TAG));
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(BigInt(i), 4);
    const d = createDecipheriv("aes-256-gcm", dek, nonce);
    d.setAuthTag(raw.subarray(raw.length - TAG));
    try {
      if (bytesRead !== raw.length) throw new Error("cut short");
      this.part = Buffer.concat([d.update(raw.subarray(0, raw.length - TAG)), d.final()]);
    } catch {
      throw new RecordingDamaged(`part ${i} does not match its seal`);
    }
    this.have = i;
  }

  /** Bytes start..end (inclusive) as a stream, which closes the file. */
  stream(start = 0, end = this.size - 1): Readable {
    const file = this;
    async function* chunks() {
      try {
        for (let at = start; at <= end; ) {
          const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end - at + 1));
          const { bytesRead } = await file.read(buf, 0, buf.length, at);
          if (bytesRead === 0) throw new Error("the recording is shorter than expected");
          yield buf.subarray(0, bytesRead);
          at += bytesRead;
        }
      } finally {
        await file.close();
      }
    }
    return Readable.from(chunks(), { objectMode: false });
  }

  async close(): Promise<void> {
    await this.fh.close();
  }
}

// ---- trunk passwords ----------------------------------------------------------------------------

export const SEALED_PREFIX = "zcsec1:";
const trunkAad = (tenantId: string, trunkId: string) => Buffer.from(`sip_trunk_secret|${tenantId.toLowerCase()}|${trunkId.toLowerCase()}`, "utf8");

/** The form a trunk password is stored in: zcsec1:<key id>:<base64url(nonce | ciphertext | tag)>. */
export function sealTrunkSecret(password: string, tenantId: string, trunkId: string, ring: KeyRing, nonce = randomBytes(12)): string {
  if (!ring.current) throw new Error("no trunk secret key");
  const c = createCipheriv("aes-256-gcm", ring.keys.get(ring.current)!, nonce);
  c.setAAD(trunkAad(tenantId, trunkId));
  const ct = Buffer.concat([c.update(password, "utf8"), c.final()]);
  return `${SEALED_PREFIX}${ring.current}:${Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64url")}`;
}
