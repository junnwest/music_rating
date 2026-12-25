import { describe, expect, it } from 'vitest';
import { kstDay, NOT_A_PICK, seedOrder } from './modules';

describe('seedOrder', () => {
  it('starts at day % n and wraps', () => {
    expect(seedOrder(['a', 'b', 'c'], 0)).toEqual(['a', 'b', 'c']);
    expect(seedOrder(['a', 'b', 'c'], 4)).toEqual(['b', 'c', 'a']);
  });
  it('handles an empty pool', () => {
    expect(seedOrder([], 5)).toEqual([]);
  });
});

describe('kstDay', () => {
  it('rolls over at midnight in Korea, not UTC', () => {
    const beforeKstMidnight = Date.UTC(2026, 11, 24, 14, 59); // 23:59 KST
    const afterKstMidnight = Date.UTC(2026, 11, 24, 15, 1); // 00:01 KST next day
    expect(kstDay(afterKstMidnight) - kstDay(beforeKstMidnight)).toBe(1);
  });
});

describe('NOT_A_PICK', () => {
  it('drops alternate versions', () => {
    for (const t of ['HAPPY END instrumentals', 'Blue (Remixes)', 'Live at Budokan', 'Songs Inst.']) expect(NOT_A_PICK.test(t)).toBe(true);
  });
  it('keeps ordinary titles', () => {
    for (const t of ['Instrumentality', 'Alive', 'The Anecdote', 'Remixed Feelings Club']) expect(NOT_A_PICK.test(t)).toBe(false);
  });
});
