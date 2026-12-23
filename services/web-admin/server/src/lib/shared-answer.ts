/**
 * One answer for everybody who asks the same question within a few seconds. For reads that cost the database
 * more with every call of the day and that many people keep open. The key must hold everything the answer
 * depends on, the company first; check the caller's access before you ask.
 */
export function sharedAnswer<T>(ttlMs: number, now: () => number = Date.now) {
  const kept = new Map<string, { until: number; answer: Promise<T> }>();
  return (key: string, read: () => Promise<T>): Promise<T> => {
    const t = now();
    const hit = kept.get(key);
    if (hit && hit.until > t) return hit.answer;
    for (const [k, v] of kept) if (v.until <= t) kept.delete(k);
    const entry = { until: t + ttlMs, answer: read() };
    kept.set(key, entry);
    // A failed read is not kept: the next one asks again.
    entry.answer.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
    return entry.answer;
  };
}
