/**
 * Where Home's personal cards go between Explore posts (components/sj/HomeModules.tsx).
 * Rolled once per visit from `rand` (0..1): the first card after post 2 or 3, then one
 * every 3–5 posts. The card kinds alternate, starting with a random kind, so a visit
 * never looks like the last one. Pure, for tests.
 */

/** Small seeded PRNG (mulberry32): the same seed gives the same layout all visit. */
export function rng(seed: number): () => number {
  let a = Math.floor(seed * 2 ** 32) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Post indexes (0-based) each card follows; strictly increasing. */
export function cardSlots(count: number, seed: number): number[] {
  const next = rng(seed);
  const out: number[] = [];
  let at = 1 + Math.floor(next() * 2); // after post 2 or 3
  for (let i = 0; i < count; i++) {
    out.push(at);
    at += 3 + Math.floor(next() * 3); // 3–5 posts between cards
  }
  return out;
}

/** Alternate two lists, starting with `a` or `b` by seed; leftovers of the longer one go last. */
export function interleave<T>(a: T[], b: T[], seed: number): T[] {
  const [first, second] = rng(seed + 0.5)() < 0.5 ? [a, b] : [b, a];
  const out: T[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (i < first.length) out.push(first[i]);
    if (i < second.length) out.push(second[i]);
  }
  return out;
}
