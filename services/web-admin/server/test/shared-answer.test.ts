import { describe, expect, it } from "vitest";
import { sharedAnswer } from "../src/lib/shared-answer.js";

describe("sharedAnswer", () => {
  it("reads once for the same key until the time is over", async () => {
    let t = 0, reads = 0;
    const get = sharedAnswer<number>(1000, () => t);
    const read = async () => ++reads;
    expect(await Promise.all([get("a", read), get("a", read)])).toEqual([1, 1]);
    t = 999;
    expect(await get("a", read)).toBe(1);
    t = 1000;
    expect(await get("a", read)).toBe(2);
  });

  it("never mixes keys and does not keep a failure", async () => {
    const get = sharedAnswer<string>(1000, () => 0);
    expect(await get("company-1", async () => "one")).toBe("one");
    expect(await get("company-2", async () => "two")).toBe("two");
    await expect(get("c", async () => { throw new Error("down"); })).rejects.toThrow("down");
    expect(await get("c", async () => "back")).toBe("back");
  });
});
