/**
 * Picks the Hangul name to show next to an artist's Latin name in Korean page titles and
 * descriptions (SEO, 2026-12-14). Korean searchers type "빈지노 평점", not "Beenzino 평점",
 * so the Korean page has to carry the Hangul name. The data is uneven, so the order is:
 *
 *   1. `artists.name_native`, when it is actually Hangul (it is mixed-provenance: pH-1's holds
 *      朴俊元, a Chinese transliteration).
 *   2. A Hangul alias MusicBrainz marks primary for its locale (Zion.T -> 자이언티).
 *   3. A Hangul alias that SOUNDS like the Latin name (Beenzino -> 빈지노, Epik High -> 에픽하이).
 *      Needed because primaries are often unmarked, and the other Hangul aliases are frequently
 *      legal names: Beenzino has both 빈지노 and 임성빈, pH-1 only 박준원. Showing a legal name
 *      as the artist would be wrong, so a non-matching alias is never used.
 *   4. Otherwise null: the title stays Latin-only.
 */
import { isPredominantlyHangul } from './display';

export interface HangulAlias {
  alias: string;
  primary_for_locale: boolean | null;
}

const INITIALS = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const MEDIALS = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const FINALS = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];

/** Revised Romanization, syllable by syllable (no sound-change rules: only used for matching). */
export function romanizeHangul(s: string): string {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0xac00 || cp > 0xd7a3) {
      out += ch;
      continue;
    }
    const i = cp - 0xac00;
    out += INITIALS[Math.floor(i / 588)] + MEDIALS[Math.floor((i % 588) / 28)] + FINALS[i % 28];
  }
  return out;
}

/**
 * Consonant skeleton by sound class, so a loose transliteration still lines up: Beenzino and
 * binjino both give PNSN. Vowels, h/w/y and silent "gh" are dropped; "ng" counts as N.
 */
export function soundSkeleton(latin: string): string {
  const s = latin.toLowerCase().replace(/gh/g, '').replace(/ng/g, 'n').replace(/ch|sh/g, 's').replace(/ph/g, 'f');
  const CLASS: Record<string, string> = {
    b: 'P', p: 'P', v: 'P', f: 'P',
    d: 'T', t: 'T',
    g: 'K', k: 'K', c: 'K', q: 'K',
    j: 'S', z: 'S', s: 'S', x: 'S',
    l: 'L', r: 'L',
    m: 'M', n: 'N',
  };
  let out = '';
  for (const ch of s) {
    const c = CLASS[ch];
    if (c && out[out.length - 1] !== c) out += c; // doubled letters (kk, ss, tt) are one sound
  }
  return out;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/** 0 = same consonant skeleton, 1 = nothing in common. */
export function soundDistance(latin: string, hangul: string): number {
  const a = soundSkeleton(latin);
  const b = soundSkeleton(romanizeHangul(hangul));
  const len = Math.max(a.length, b.length);
  if (len < 2) return 1; // too short to tell anything apart (pH-1 -> "P")
  return editDistance(a, b) / len;
}

// 0.34 let legal names through on real data (TAK -> 한원탁 at 0.33, N4ML -> 노사무엘 at 0.25). Missing
// a Hangul name costs little; showing a legal name as the artist is wrong.
const MAX_SOUND_DISTANCE = 0.2;

export function pickHangulName(
  latin: string,
  nameNative: string | null | undefined,
  aliases: HangulAlias[] | null | undefined,
): string | null {
  if (isPredominantlyHangul(latin)) return null; // already Hangul: nothing to add
  if (nameNative && isPredominantlyHangul(nameNative)) return nameNative;
  // name_native set to the Latin name itself = Korean sources write this artist in Latin (T.O.P, Agust D,
  // WOODZ; 12-26 review). Then no alias is used: the primary Hangul alias is often the legal name (민윤기).
  if (nameNative && nameNative.trim() === latin.trim()) return null;
  const hangul = (aliases ?? []).filter((a) => isPredominantlyHangul(a.alias));
  const primary = hangul.find((a) => a.primary_for_locale);
  if (primary) return primary.alias;
  let best: { alias: string; d: number } | null = null;
  for (const a of hangul) {
    const d = soundDistance(latin, a.alias);
    if (d <= MAX_SOUND_DISTANCE && (!best || d < best.d)) best = { alias: a.alias, d };
  }
  return best?.alias ?? null;
}

/** "빈지노 (Beenzino)" when there is a Hangul name, else the Latin name alone. */
export function koreanArtistLabel(latin: string, hangul: string | null): string {
  return hangul && hangul !== latin ? `${hangul} (${latin})` : latin;
}
