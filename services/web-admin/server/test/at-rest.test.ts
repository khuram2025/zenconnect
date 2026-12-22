// Encryption at rest (docs/adr/0167): recordings written by the recordings service read as the plain audio, and
// trunk passwords are sealed the way pbx-provisioner opens them. No database.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseKeyRing, parseMode, RecordingDamaged, RecordingFile, RecordingLocked, sealTrunkSecret } from "../src/lib/at-rest.js";

const dir = mkdtempSync(join(tmpdir(), "zc-rest-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Made by services/recordings (recfile_test.go): 88,000 bytes in two parts.
const v = JSON.parse(readFileSync(join(import.meta.dirname, "../../../recordings/internal/recfile/testdata/vector.json"), "utf8")) as Record<"Keys" | "Rel" | "File", string>;
const plain = Buffer.from("ZenConnect recording. ".repeat(4000));
const sealed = Buffer.from(v.File, "base64");
const ring = parseKeyRing(v.Keys, "RECORDING_KEYS");
const put = (b: Buffer, name = "f.wav") => {
  writeFileSync(join(dir, name), b);
  return join(dir, name);
};
const all = async (f: RecordingFile, from?: number, to?: number) => {
  const out: Buffer[] = [];
  for await (const c of f.stream(from, to)) out.push(c as Buffer);
  return Buffer.concat(out);
};

describe("encrypted recordings", () => {
  it("read as the plain audio, whole and in ranges across parts", async () => {
    const p = put(sealed);
    const f = await RecordingFile.open(p, v.Rel, ring);
    expect([f.size, f.encrypted]).toEqual([plain.length, true]);
    expect((await all(f)).equals(plain)).toBe(true);
    for (const [a, b] of [[0, 0], [65_530, 65_545], [65_536, 65_536], [87_990, 87_999], [100, 70_000]] as const) {
      expect((await all(await RecordingFile.open(p, v.Rel, ring), a, b)).equals(plain.subarray(a, b + 1))).toBe(true);
    }
    const plainFile = await RecordingFile.open(put(plain, "p.wav"), v.Rel, ring);
    expect([plainFile.size, plainFile.encrypted]).toEqual([plain.length, false]);
    expect((await all(plainFile, 10, 19)).equals(plain.subarray(10, 20))).toBe(true);
  });

  it("are refused without the key, moved to another call, changed or cut short", async () => {
    const open = (b: Buffer, rel = v.Rel, r = ring) => RecordingFile.open(put(b), rel, r);
    await expect(open(sealed, v.Rel, parseKeyRing("", "K"))).rejects.toThrow(RecordingLocked);
    await expect(open(sealed, "other.test/20261222/call-1.wav")).rejects.toThrow(RecordingDamaged);
    await expect(open(sealed.subarray(0, sealed.length - 40))).rejects.toThrow(RecordingDamaged);
    await expect(open(sealed.subarray(0, 60))).rejects.toThrow(RecordingDamaged);
    const changed = Buffer.from(sealed);
    changed[changed.length - 1]! ^= 1;
    await expect(all(await open(changed))).rejects.toThrow(RecordingDamaged);
  });
});

describe("trunk passwords", () => {
  it("are sealed the way pbx-provisioner opens them", () => {
    // The same line is in services/pbx-provisioner/tests/test_trunk_secrets.py.
    const k = parseKeyRing(`t1:${Buffer.alloc(32, 8).toString("base64")}`, "K");
    expect(sealTrunkSecret("s3cret! كلمة", "AAAAAAAA-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002", k, Buffer.alloc(12, 3)))
      .toBe("zcsec1:t1:AwMDAwMDAwMDAwMDFDt__kZc7RyTOpNlh_sRfPI23i_j7Tvcik4rirGb0U8");
  });
  it("need a well-formed key ring and mode", () => {
    const key = Buffer.alloc(32, 1).toString("base64");
    expect(parseKeyRing(`b:${key}, a:${key}`, "K").current).toBe("b");
    for (const bad of [key, `:${key}`, "a:short", `a:${key},a:${key}`, `a b:${key}`]) expect(() => parseKeyRing(bad, "K")).toThrow(/^K:/);
    expect(parseMode(undefined, "M")).toBe("off");
    expect(() => parseMode("yes", "M")).toThrow("M must be off, on or decrypt");
  });
});
