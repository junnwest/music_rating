/**
 * "Is this the same record?" for release groups from different sources: shared by the MB writer
 * (mb-ingest.ts pickTwin) and the iTunes writer (itunes-ingest-core.ts ingestEdition).
 *
 * WHY DURATIONS. iTunes and MusicBrainz often hold the same album under different-language titles
 * (비둘기는 하늘의 쥐 / "Pigeon Is a Rat in the Sky") and different dates (MB's year-only `2004-01-01`
 * vs Apple's `2004-07-12`), so no title or date rule can pair them. Track durations are language-
 * independent. Measured on 2026-11-24 against the catalogue:
 *   - title-key pairs: 1,054 of 1,084 with durations agree track for track;
 *   - cross-language pairs (same artist, same track count, ±45 d or a year-only date): 1,695 confirmed
 *     both ways at 80% / 2 s. Track count + date ALONE agreed with durations only 84% of the time
 *     ("New Romantic" / "Remember!"), which is why durations are required, not optional.
 * Releases that legitimately share audio are excluded by EDITION_WORD: an instrumental, a remaster, a
 * Japanese version or a live take of the same set ("Beautiful Target -Japanese ver.-" matches
 * "Beautiful Target" on durations and is a different release).
 */

/** Words that mark a distinct edition. A twin pair must agree on whether one is present. */
export const EDITION_WORD =
  /\b(instrumental|inst\.?|karaoke|remaster(ed)?|live|acoustic|remix(es)?|japanese|korean|chinese|english|mandarin|ver\.?|version|deluxe|anniversary|demo|mr|off vocal|sped|slowed)\b|리마스터|라이브|반주|에디션/i;

export function editionMismatch(a: string, b: string): boolean {
  return EDITION_WORD.test(a ?? '') !== EDITION_WORD.test(b ?? '');
}

const DAY = 86_400_000;
/** Within `days`, or the same year when either side is a year-only placeholder (`YYYY-01-01`). */
export function datesCompatible(a: string | null, b: string | null, days = 45): boolean {
  if (!a || !b) return false;
  const ta = Date.parse(a), tb = Date.parse(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return false;
  if (Math.abs(ta - tb) <= days * DAY) return true;
  return a.slice(0, 4) === b.slice(0, 4) && (a.slice(5, 10) === '01-01' || b.slice(5, 10) === '01-01');
}

/* DURATIONS ARE NOT ENOUGH ON THEIR OWN. Probed on live data 2026-11-24 (150 artists, 1,963 groups):
   Vicky Leandros recorded "Après toi" in French, German, Spanish and Italian. Same arrangement, same
   durations, four different releases. And Lil Jon's "Lifestyle" / "32 shooters", two different
   one-track singles five days apart, are within 2 s of each other by chance. Genuine twins show one of
   two things those don't:
     - a TRANSLATION ACROSS SCRIPTS: one title Latin-only, the other not (하루 / "One Day",
       Β. Λ. / "V. L."). A Korean and a Japanese recording are both non-Latin, so they don't qualify;
     - or the SAME TRACK TITLES: same-script naming variants ("B-Side, Pt. 1" / "B-SIDE PART. 1",
       an OST part named after its song) share their tracklist; language versions don't. */
const isLatinOnly = (s: string) => ![...(s ?? '')].some(ch => {
  const cp = ch.codePointAt(0) ?? 0;
  return cp > 0x24f && !(cp >= 0x2000 && cp <= 0x206f);
});
const trackKey = (s: string) => (s ?? '').toLowerCase().normalize('NFKC')
  .replace(/\((feat|with|prod)[^)]*\)|\[(feat|with|prod)[^\]]*\]|\b(feat|ft)\.?\s.*$/g, '')
  .replace(/\b(instrumental|instrumenta|inst|mr|a cappella)\b\.?/g, '') // "(inst.)" vs "(Instrumental)"
  .replace(/[^\p{L}\p{N}]+/gu, '');

/** Share of `a`'s track titles that also appear in `b` (feature credits and punctuation ignored). */
export function trackTitleOverlap(a: string[], b: string[]): number {
  const kb = new Set(b.map(trackKey).filter(Boolean));
  const ka = a.map(trackKey).filter(Boolean);
  return ka.length ? ka.filter(k => kb.has(k)).length / ka.length : 0;
}

/** Position i of two tracklists is plausibly the same song: same title, one title containing the
 *  other (bilingual "가라고 (Gotta Go)" / "Gotta Go"), or a translation across scripts
 *  ("너를 위해" / "For you"). Two different same-script titles ("Fire Tree" / "Sign") are not. */
function sameTrackAt(a: string, b: string): boolean {
  const ka = trackKey(a), kb = trackKey(b);
  if (!ka || !kb) return false;
  if (ka === kb || (ka.length >= 3 && kb.includes(ka)) || (kb.length >= 3 && ka.includes(kb))) return true;
  return isLatinOnly(a) !== isLatinOnly(b);
}

/** Durations already match: is this the same record, rather than another language version or a
 *  chance collision? See the note above. Tracklists are compared IN ORDER (same count is already
 *  required); ≥ 80% of positions must look like the same song. A first pass that only compared title
 *  sets rejected 121 real twins whose track titles are translated under same-script album titles
 *  (XX OST Part.1 / "XX (Original Television Soundtrack), Pt. 1"). */
export function sameRecordEvidence(
  titleA: string, titleB: string, tracksA: string[], tracksB: string[], dateA?: string | null, dateB?: string | null,
): boolean {
  /* Tightened 2026-11-25 after sampling 45 of 3,142 detector pairs: ~5 were wrong. "Sugar" /
     "Туз буби" (two one-track singles 36 days apart) and two years-apart Latin/Japanese pairs passed
     on the script shortcut alone. So: a 1–2 track release needs dates within a day (a single's length
     collides by chance), and the cross-script shortcut needs dates within a week. When the dates
     aren't given, both are treated as unknown, which disables the shortcut and fails short releases. */
  const days = dateA && dateB ? Math.abs(Date.parse(dateA) - Date.parse(dateB)) / 86_400_000 : Infinity;
  if (Math.max(tracksA.length, tracksB.length) <= 2 && !(days <= 1)) return false;
  if (isLatinOnly(titleA) !== isLatinOnly(titleB) && days <= 7) return true;
  if (!tracksA.length || tracksA.length !== tracksB.length) return false;
  const same = tracksA.filter((t, i) => sameTrackAt(t, tracksB[i])).length;
  return same / tracksA.length >= 0.8;
}

/** Share of `a`'s durations that have a partner in `b` within `tolMs`. */
function cover(a: number[], b: number[], tolMs: number): number {
  return a.filter(d => b.some(x => Math.abs(x - d) <= tolMs)).length / a.length;
}

/** Same record by durations: same track count, and ≥ `min` coverage in BOTH directions (so a single
 *  never matches the album that contains it). Unknown durations prove nothing → false. */
export function durationsMatch(a: (number | null)[], b: (number | null)[], tolMs = 2000, min = 0.8): boolean {
  const x = a.filter((d): d is number => !!d && d > 0), y = b.filter((d): d is number => !!d && d > 0);
  if (!x.length || !y.length || a.length !== b.length) return false;
  if (x.length < a.length * 0.8 || y.length < b.length * 0.8) return false; // mostly-unknown side
  return cover(x, y, tolMs) >= min && cover(y, x, tolMs) >= min;
}
