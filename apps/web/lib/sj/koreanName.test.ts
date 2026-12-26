import { describe, expect, it } from 'vitest';
import { koreanArtistLabel, pickHangulName, romanizeHangul } from './koreanName';

const alias = (a: string, primary = false) => ({ alias: a, primary_for_locale: primary });

describe('romanizeHangul', () => {
  it('romanizes syllables', () => {
    expect(romanizeHangul('빈지노')).toBe('binjino');
    expect(romanizeHangul('에픽하이')).toBe('epikhai');
  });
});

// Real rows from artists / artist_aliases (2026-12-14).
describe('pickHangulName', () => {
  it('uses name_native when it is Hangul', () => {
    expect(pickHangulName('Zion.T', '자이언티', [alias('김해솔')])).toBe('자이언티');
  });

  it('ignores a non-Hangul name_native', () => {
    expect(pickHangulName('pH-1', '朴俊元', [alias('박준원')])).toBeNull();
  });

  it('uses no alias when name_native is the Latin name itself (curated Latin)', () => {
    expect(pickHangulName('Agust D', 'Agust D', [{ alias: '민윤기', primary_for_locale: true }])).toBeNull();
    expect(pickHangulName('T.O.P', 'T.O.P', [{ alias: '탑', primary_for_locale: false }])).toBeNull();
  });

  it('prefers a primary alias', () => {
    expect(pickHangulName('Jay Park', null, [alias('제이팍'), alias('박재범', true)])).toBe('박재범');
  });

  it('picks the stage name over the legal name by sound', () => {
    expect(pickHangulName('Beenzino', null, [alias('빈지노'), alias('임성빈')])).toBe('빈지노');
    expect(pickHangulName('Beenzino', null, [alias('임성빈'), alias('빈지노')])).toBe('빈지노');
  });

  it('matches loose transliterations', () => {
    expect(pickHangulName('Epik High', null, [alias('에픽 하이'), alias('에픽하이')])).not.toBeNull();
    expect(pickHangulName('Zion.T', null, [alias('자이언티')])).toBe('자이언티');
  });

  it('never uses a legal name that does not sound like the artist name', () => {
    expect(pickHangulName('Beenzino', null, [alias('임성빈')])).toBeNull();
    expect(pickHangulName('pH-1', null, [alias('박준원')])).toBeNull();
    expect(pickHangulName('TAK', null, [alias('한원탁')])).toBeNull();
    expect(pickHangulName('N4ML', null, [alias('노사무엘')])).toBeNull();
  });

  it('adds nothing when the name is already Hangul', () => {
    expect(pickHangulName('혁오', null, [alias('혁오', true)])).toBeNull();
  });
});

describe('koreanArtistLabel', () => {
  it('formats', () => {
    expect(koreanArtistLabel('Beenzino', '빈지노')).toBe('빈지노 (Beenzino)');
    expect(koreanArtistLabel('Beenzino', null)).toBe('Beenzino');
  });
});
