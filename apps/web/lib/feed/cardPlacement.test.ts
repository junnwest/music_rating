import { describe, expect, it } from 'vitest';
import { cardSlots, interleave } from './cardPlacement';

describe('cardSlots', () => {
  it('starts after post 2 or 3 and spaces cards 3–5 posts apart', () => {
    for (const seed of [0, 0.1, 0.37, 0.5, 0.82, 0.999]) {
      const s = cardSlots(6, seed);
      expect([1, 2]).toContain(s[0]);
      for (let i = 1; i < s.length; i++) expect(s[i] - s[i - 1]).toBeGreaterThanOrEqual(3), expect(s[i] - s[i - 1]).toBeLessThanOrEqual(5);
    }
  });
  it('is stable for a seed and a prefix as the count grows', () => {
    expect(cardSlots(3, 0.42)).toEqual(cardSlots(6, 0.42).slice(0, 3));
  });
  it('varies across seeds', () => {
    const layouts = new Set([0.05, 0.2, 0.4, 0.6, 0.8, 0.95].map((x) => cardSlots(4, x).join()));
    expect(layouts.size).toBeGreaterThan(1);
  });
});

describe('interleave', () => {
  it('alternates and puts leftovers last', () => {
    const out = interleave(['a1', 'a2'], ['b1', 'b2', 'b3', 'b4'], 0.3);
    expect(out).toHaveLength(6);
    expect(out.slice(4)).toEqual(['b3', 'b4']);
    expect(out[0][0]).not.toBe(out[1][0]);
  });
  it('handles an empty side', () => {
    expect(interleave([], ['b'], 0.7)).toEqual(['b']);
  });
});
