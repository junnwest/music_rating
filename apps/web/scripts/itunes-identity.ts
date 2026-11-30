/**
 * Is this Apple artist id really OUR artist? Shared by the identity audit and the iTunes writers.
 *
 * WHY. Apple artist ids are matched to our artists by name plus "the discographies share a title".
 * Two ways that proves nothing, both found by the 2026-11-24 web audit:
 *   - SELF-TITLED: the K-pop group DayDream's only MB release is the single "DayDream". Apple's
 *     "Daydream" id 257856033 is a catch-all holding 50 albums by unrelated acts (1994 Italian dance,
 *     J-Pop, Mexican, country...), and it has a "Daydream" too, so the check passed and 46 foreign
 *     releases landed on the group's page. A title equal to the artist's own name is shared by every
 *     same-name act by construction.
 *   - The same shape on MAYA, PPL, ViVi, TAK and others.
 * And it must work across languages: UV and 과나 hold Korean titles from MB while Apple's default store
 * answers in English, so a title-only rule wrongly failed them. Two kinds of evidence count:
 *   - a shared title (title or native title, Apple's default + Korean store) that isn't the artist's name;
 *   - a shared RECORD: an Apple album released within 3 days of one of ours with the same track count
 *     (language-independent). Year-only `-01-01` dates don't count; they match too easily.
 */
import { releaseGroupKey } from './itunes-ingest-core';

export interface AppleAlbumLite { title: string; date: string | null; tracks: number }
export interface OurGroupLite { titles: string[]; date: string | null; tracks: number }
export interface IdentityEvidence { shared: string[]; byRecord: number; selfTitledOnly: boolean }

const DAY = 86_400_000;
const exactish = (d: string | null) => !!d && d.length >= 10 && d.slice(5, 10) !== '01-01';

export function appleIdentityEvidence(
  artistNames: (string | null | undefined)[], ours: OurGroupLite[], apple: AppleAlbumLite[],
): IdentityEvidence {
  const self = new Set(artistNames.filter(Boolean).map(n => releaseGroupKey(n as string)));
  const ourKeys = new Set(ours.flatMap(g => g.titles).map(t => releaseGroupKey(t)).filter(Boolean));
  const sharedAll = [...new Set(apple.map(a => releaseGroupKey(a.title)).filter(k => k && ourKeys.has(k)))];
  const shared = sharedAll.filter(k => !self.has(k));
  const byRecord = apple.filter(a => exactish(a.date) && a.tracks > 0 && ours.some(g =>
    exactish(g.date) && g.tracks === a.tracks && Math.abs(Date.parse(g.date!) - Date.parse(a.date!)) <= 3 * DAY)).length;
  return { shared, byRecord, selfTitledOnly: shared.length === 0 && byRecord === 0 && sharedAll.length > 0 };
}

export const identityProven = (e: IdentityEvidence) => e.shared.length > 0 || e.byRecord > 0;
