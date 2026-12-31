import { setTimeout as sleep } from "node:timers/promises";

/**
 * What every one of `promises` answers, once they've all ended. If any fails, this throws the first
 * failure only then, so that nothing is still being made when the caller cleans up or goes on.
 */
export async function settleAll<T>(promises: Iterable<Promise<T>>): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  return settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/**
 * What `worker` answers for each of `items`, `concurrency` of them at a time, each lane starting
 * `laneStaggerMs` after the one before it. Once one fails, no lane takes another, and this throws when
 * the ones under way have ended.
 */
export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  laneStaggerMs = 0,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function lane(laneIndex: number): Promise<void> {
    if (laneStaggerMs > 0 && laneIndex > 0) await sleep(laneIndex * laneStaggerMs);
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = await worker(items[idx]!, idx);
      } catch (err) {
        next = items.length;
        throw err;
      }
    }
  }
  await settleAll(Array.from({ length: Math.min(concurrency, items.length) }, (_, laneIndex) => lane(laneIndex)));
  return results;
}
