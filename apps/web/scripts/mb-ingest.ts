/**
 * MusicBrainz resolution + mapping helpers (RENOVATION_PLAN §4).
 * Resolver + type mapping live here so the coverage gate and the (future) full
 * DB-writing ingest share identical logic. Full ingest is added after the §12.3 gate.
 */

import { randomUUID } from 'crypto';
import {
  searchArtists, getArtist, browseReleaseGroups, browseArtistReleases, browseArtistReleasesDetailed,
  countArtistReleaseGroups, browseReleaseGroupEditions, MbUnavailableError, releaseGroupStatus,
  type MbArtistCandidate, type MbArtistDetail, type MbReleaseGroup, type MbArtistRelease, type MbTrack,
  type MbCredit,
} from './mb-client';
import { getDB, normalizeStr, detectLanguage, saneReleaseDate, releaseGroupKey, type DB } from './itunes-ingest-core';
import { MB_ARTIST_OVERRIDES, MB_REJECTED_RELEASE_GROUPS } from './mb-overrides';
import { datesCompatible, durationsMatch, editionMismatch, sameRecordEvidence } from './twin-match';
import { judgeJunk, isPromoOnly, isNoLabel } from './junk-rule';
import { writeSourceGenresBestEffort, type SourceGenreInput } from '../lib/genres/sourceWriter';
import { writeMbArtistGenresBestEffort } from '../lib/genres/artistEvidence';

export { detectLanguage, getDB };
export type { DB };

// MusicBrainz special-purpose "artists" — placeholders, NOT real people/groups. "Various
// Artists" alone carries 300k+ releases; resolving a queue name to one (e.g. "Ray" →
// Various Artists) makes the MB worker crawl a junk mega-catalog for hours and pollutes the
// catalog with compilations. Never resolve to, nor ingest, these MBIDs.
export const SPECIAL_MBIDS = new Set<string>([
  '89ad4ac3-39f7-470e-963a-56509c546377', // Various Artists
  '125ec42a-7229-4250-afc5-e057484327fe', // [unknown]
  'f731ccc4-e22a-43af-a747-64213329e088', // [anonymous]
  'eec63d3c-3b81-4ad4-b1e4-7c147d4d2b61', // [no artist]
  '33cf029c-63b0-41a0-9855-be2a3665fb3b', // [data]
  '9be7f096-97ec-4615-8957-8d40b5dcbc41', // [traditional]
]);

// Set once if the release_group_artists table is absent (migration 20260630000001 not applied)
// so we stop attempting credit writes for the rest of the run instead of throwing per RG.
let creditsTableMissing = false;
let titleLanguageMissing = false;

/** MB language codes that say nothing about a non-English tracklist. */
const NON_EVIDENCE_LANGS = new Set(['eng', 'mul', 'zxx', 'und', 'mis']);

/**
 * A release group's NON-English tracklist-title language: the most common MB
 * text-representation language across its Official editions (all editions when
 * none is Official). Returns null when that is English, or unknown — MB's
 * language describes the track titles, not the lyrics, so "eng" is no evidence
 * of English singing (Korean rap with English titles is "eng") and is never stored.
 */
export function trackTitleLanguage(eds: { status: string | null; language: string | null }[]): string | null {
  const official = eds.filter((e) => e.status === 'Official');
  const counts = new Map<string, number>();
  for (const e of official.length ? official : eds) {
    const l = e.language?.toLowerCase();
    if (l && /^[a-z]{3}$/.test(l)) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return top && !NON_EVIDENCE_LANGS.has(top[0]) ? top[0] : null;
}

// Above this many release-groups an artist is a composer/Various-Artists-tier entity (Mozart has
// thousands): ingesting them floods the catalog with classical comps and stalls the watchdog.
export const MAX_INGEST_RGS = 800;
export class HeavilyFeaturedError extends Error {
  constructor(message: string) { super(message); this.name = 'HeavilyFeaturedError'; }
}

// MB release-group primary/secondary types → our `release_group_type` enum.
export function mbTypeToGroupType(primaryType: string | null, secondaryTypes: string[]): string {
  const s = (secondaryTypes ?? []).map(x => x.toLowerCase());
  if (s.includes('soundtrack')) return 'soundtrack';
  if (s.includes('compilation')) return 'compilation';
  if (s.includes('live')) return 'live';
  if (s.includes('mixtape/street')) return 'mixtape'; // migration 20261125000000
  switch ((primaryType ?? '').toLowerCase()) {
    case 'album':  return 'album';
    case 'ep':     return 'ep';
    case 'single': return 'single';
    default:       return 'other';
  }
}

// Rough script classifier for an alias (drives alias.script + native-title detection).
export function scriptOf(s: string): string {
  if (/[가-힣ᄀ-ᇿ]/.test(s)) return 'hangul';
  if (/[぀-ゟ゠-ヿ]/.test(s)) return 'kana';
  if (/[一-鿿]/.test(s)) return 'han';
  return 'latin';
}

export interface ResolveResult {
  best: MbArtistCandidate | null;
  needsReview: boolean;           // exists but couldn't confirm (generic name, wrong region) → don't false-merge
  ambiguous: boolean;             // 2+ near-tied candidates → review / save-all (e.g. two "Crush")
  candidates: MbArtistCandidate[];
}

/**
 * Resolve a discovered artist name → the best MB candidate (by MBID).
 * Order: exact normalized-name match → score≥90 → top-3. Region hint:
 *   - if region-matching candidates exist in the pool, restrict to them;
 *   - else if the pool is a *fallback* (non-exact name), refuse to guess →
 *     needsReview (avoids "Dean"→Dean Martin false-merges; missing > wrong);
 *   - else (exact-name pool, MB country often null) keep it as lower-confidence.
 */
export async function resolveArtist(name: string, region: string | null = null): Promise<ResolveResult> {
  // Manual override for generic names the resolver can't disambiguate.
  const override = MB_ARTIST_OVERRIDES[normalizeStr(name)];
  if (override) {
    return {
      best: { id: override, name, score: 100, type: null, country: region, area: null, disambiguation: '(manual override)', aliases: [] },
      needsReview: false, ambiguous: false, candidates: [],
    };
  }

  const candidates = (await searchArtists(name, 8)).filter(c => !SPECIAL_MBIDS.has(c.id));
  if (candidates.length === 0) return { best: null, needsReview: false, ambiguous: false, candidates: [] };

  const norm = normalizeStr(name);
  // Exact match on the primary name OR any alias/sort-name. Critical for non-Latin
  // queries: a Korean name like "우디" never equals a candidate's romanized primary
  // ("Woody"), so a name-only check fell through to the fuzzy score≥90 branch and
  // grabbed a wrong higher-scored artist (e.g. "우디"→"Woodie Gochild"). An exact alias
  // hit is a far stronger signal than a fuzzy score on a *different* artist.
  const exact = candidates.filter(c =>
    normalizeStr(c.name) === norm || (c.aliases ?? []).some(a => normalizeStr(a) === norm),
  );
  const fromExact = exact.length > 0;

  // Short non-Latin guard: a 2–3 char Hangul/CJK query fuzzily substring-matches longer
  // artist names ("우디" ⊂ "우디 고차일드"), so MB returns the wrong artist at score 100
  // while the real one is lower-scored or unreachable (its match sits in disambiguation,
  // which the search query can't see). With no exact name/alias hit we can't trust the
  // fuzzy pick → flag for review (→ mb-overrides) rather than silently shadow a real
  // artist. Latin queries keep the old fuzzy behaviour (not prone to this collision).
  if (!fromExact) {
    const cjkLen = (name.match(/[가-힣぀-ゟ゠-ヿ一-鿿]/g) ?? []).length;
    if (cjkLen > 0 && cjkLen <= 3) {
      return { best: null, needsReview: true, ambiguous: false, candidates };
    }
  }

  let pool = exact;
  if (pool.length === 0) pool = candidates.filter(c => c.score >= 90);
  if (pool.length === 0) pool = candidates.slice(0, 3);

  if (region) {
    const regional = pool.filter(c => c.country === region);
    const unknown  = pool.filter(c => !c.country); // MB country often unfilled for Korean artists
    if (regional.length > 0) {
      pool = regional;
    } else if (unknown.length > 0) {
      pool = unknown;            // prefer unconfirmed-region over a confirmed-wrong-region match
    } else {
      // every candidate is a CONFIRMED different region → don't false-merge (e.g. Dean→Dean Martin)
      return { best: null, needsReview: true, ambiguous: false, candidates };
    }
  }

  pool.sort((a, b) => b.score - a.score);

  // SEVERAL CANDIDATES UNDER THE SAME NAME: ASK WHICH ONE HAS MUSIC.
  //
  // MB's `score` is a string-match score, so every candidate whose name equals the query scores 100
  // and the sort above leaves their order arbitrary. That is how a miss for "Jessie Ware" -- an
  // artist we already held with 47 release groups -- resolved to a DIFFERENT MusicBrainz "Jessie
  // Ware" with none, got queued, ingested as `0 groups, 0 recordings`, and added a second, empty
  // Jessie Ware to the catalogue. The Internet, Ken Carson, Lukas Graham and Ruel went the same way;
  // 42 such duplicates existed by 2026-09-26. Nothing in the pick asked the one question that
  // distinguishes a real artist from a stub entity, so ask it: one MB request per tied candidate
  // (limit=1, so it is a count and not a listing).
  //
  // This also turns the `ambiguous` bail-out from a dead end into an answer. Two entities named
  // "Crush" where one has 30 release groups and the other none are not genuinely ambiguous, and
  // refusing to choose left the artist absent. Ties are only declared when the probe cannot separate
  // them -- both at zero, or both holding music, which is the case that really does need review.
  if (pool.length > 1 && pool[1].score >= pool[0].score - 3) {
    const tied = pool.filter(c => c.score >= pool[0].score - 3).slice(0, 4);
    const counts = new Map<string, number>();
    for (const c of tied) counts.set(c.id, (await countArtistReleaseGroups(c.id)) ?? 0);
    const ranked = [...tied].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0));
    const top = counts.get(ranked[0].id) ?? 0;
    const second = ranked.length > 1 ? (counts.get(ranked[1].id) ?? 0) : 0;
    // A clear winner: it has music and nothing else tied with it is close.
    if (top > 0 && top > second) return { best: ranked[0], needsReview: false, ambiguous: false, candidates };
    return { best: ranked[0], needsReview: false, ambiguous: true, candidates };
  }

  const best = pool[0];
  return { best, needsReview: false, ambiguous: false, candidates };
}

// ── DB-writing ingest (race-safe via the MBID UNIQUE constraints) ──────────────
// Every entity is found-or-created by its MBID: upsert(onConflict ignore) then
// select. Concurrent workers converge on one row (the UNIQUE constraint arbitrates),
// so no in-process locking is needed and re-runs are idempotent.

function padDate(d: string | null): string | null {
  if (!d) return null;
  if (/^\d{4}$/.test(d)) return `${d}-01-01`;
  if (/^\d{4}-\d{2}$/.test(d)) return `${d}-01`;
  // MB emits partial dates with `??` placeholders for unknown components, e.g.
  // "1994-??-11" or "????-03-01". Postgres rejects those as a date → ingest crash.
  // Normalize: unknown month/day → 01; if a higher component is unknown, lower ones
  // collapse to 01; unknown year → unusable → null.
  const m = d.match(/^(\d{4}|\?{4})-(\d{2}|\?{2})-(\d{2}|\?{2})$/);
  if (m) {
    const [, y, mo, da] = m;
    if (y === '????') return null;
    const month = mo !== '??' ? mo : '01';
    const day   = (mo !== '??' && da !== '??') ? da : '01';
    return `${y}-${month}-${day}`;
  }
  return d;
}

// A locale's alias is the artist's NATIVE name only when the artist is from that locale's country.
// MB editors add primary ko/ja/zh aliases for foreign acts too, as transliterations: Pink Floyd's
// primary ko alias is 핑크 플로이드, The Weeknd's ja one ザ・ウィークエンド, Perfume's zh one 电音香水.
// healArtistNames (11-16) fills an empty name_native on every re-poll, so without this the 07-05
// clean-up (fix-native-language-mistags.ts) was slowly undone (12-26: 42 Western acts back on 'ko').
// No country on MB: keep the old behaviour (most of those rows are Korean acts with Latin names).
const LOCALE_COUNTRIES: Record<string, string[]> = { ko: ['KR'], ja: ['JP'], zh: ['CN', 'TW', 'HK', 'MO', 'SG'] };
export function localeFitsCountry(locale: string, country: string | null | undefined): boolean {
  return !country || (LOCALE_COUNTRIES[locale]?.includes(country) ?? false);
}

export function pickNative(detail: Pick<MbArtistDetail, 'name' | 'aliases' | 'country'>): string | null {
  const cjk = detail.aliases.filter(a => {
    const loc = a.locale?.split(/[-_]/)[0]; // MB sends both ko and ko_KR (918 aliases); split('-') missed ko_KR
    // Never a "Legal name" alias: MB marks most Korean legal names primary for ko (Agust D → 민윤기,
    // Crush → 신효섭), and Korean mode would show the person's legal name instead of their stage
    // name (12-26 audit: 47 of 146 suspects). Jay Park's 박재범 survives: MB also lists it as an
    // "Artist name" alias.
    if (a.type === 'Legal name') return false;
    return !!loc && ['ko', 'ja', 'zh'].includes(loc) && localeFitsCountry(loc, detail.country);
  });
  // Prefer a primary Korean alias specifically (this is a Korean-first product) before
  // falling back to a primary Japanese/Chinese one.
  const primary =
    cjk.find(a => a.primary && a.locale?.split(/[-_]/)[0] === 'ko') ??
    cjk.find(a => a.primary);
  if (primary) return primary.name;
  // No alias explicitly marked primary for a CJK locale — don't guess. MusicBrainz sometimes
  // only has the artist's *legal* name tagged with a ko/ja/zh locale (not their stage name's
  // native-script transliteration), and displaying that instead of the real public name is
  // worse than just falling back to the Latin name (e.g. E SENS → wrongly "강민호" instead of
  // the correct "이센스", which MusicBrainz simply doesn't have on file for this artist).
  if (scriptOf(detail.name) !== 'latin') return detail.name;
  return null;
}

/** A release dated within the last RECENT_DAYS, or in the future. MusicBrainz data for such a release is
 *  still settling: editions, tracklists and cover art get added in the weeks around the release date. */
export const RECENT_DAYS = 45;
export function isRecentDate(d: string | null | undefined): boolean {
  if (!d) return false;
  const t = Date.parse(d.length === 4 ? `${d}-12-31` : d.length === 7 ? `${d}-28` : d);
  return Number.isFinite(t) && t >= Date.now() - RECENT_DAYS * 86_400_000;
}

/** HEAD-check a URL (following CAA's redirects). Any network failure counts as not resolving. */
async function urlResolves(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15_000) });
    return res.ok;
  } catch { return false; }
}

const rankCountry = (c: string | null) => (c === 'KR' ? 0 : c === 'JP' ? 1 : c === 'US' ? 2 : 3);

// Representative edition: Official → earliest date → region KR>JP>US → most complete.
type RepCandidate = { status: string | null; date: string | null; country: string | null; trackCount: number };
function pickRepresentative<T extends RepCandidate>(rs: T[]): T {
  const official = rs.filter(r => r.status === 'Official');
  const pool = official.length ? official : rs;
  return [...pool].sort((a, b) => {
    const da = a.date || '9999', db = b.date || '9999';
    if (da !== db) return da < db ? -1 : 1;
    const r = rankCountry(a.country) - rankCountry(b.country);
    if (r) return r;
    return (b.trackCount || 0) - (a.trackCount || 0);
  })[0];
}

const TITLE_TYPE: Record<string, string> = {
  album: 'Album', ep: 'EP', single: 'Single', compilation: 'Compilation',
  live: 'Live', soundtrack: 'Soundtrack', other: 'Album',
};

async function findOrCreateArtistByMbid(db: DB, detail: MbArtistDetail): Promise<{ id: string; isNew: boolean }> {
  // Fast path / idempotent re-run: already linked?
  const { data: existing } = await db.from('artist_external_ids')
    .select('artist_id').eq('source', 'musicbrainz').eq('external_id', detail.id).maybeSingle();
  if (existing?.artist_id) {
    // Self-heal a drifted canonical name from MB's CURRENT primary (e.g. "Young B" →
    // "YANGHONGWON"). artists.name was captured once at creation and otherwise never
    // revisited, so a renamed artist silently stayed findable only under the stale name,
    // fully breaking search_artists() for the current one. The `.neq` guard means this is
    // a no-op write when the name is unchanged (no churn on re-polls). name_native/aliases
    // drift is a separate, rarer case left for a dedicated pass.
    if (detail.name) {
      await db.from('artists').update({ name: detail.name })
        .eq('id', existing.artist_id).neq('name', detail.name);
    }
    // Same self-heal for a missing country: 60k+ rows were created before MB had one (or
    // via a path that never set it), so every re-poll fills it in. Only ever fills a NULL
    // -- a country already on the row (possibly curated) is never overwritten.
    if (detail.country) {
      await db.from('artists').update({ country: detail.country })
        .eq('id', existing.artist_id).is('country', null);
    }
    await healArtistNames(db, existing.artist_id as string, detail);
    return { id: existing.artist_id as string, isNew: false };
  }

  // Create the artist row FIRST (artist_external_ids.artist_id has a FK to it), then
  // claim the MBID — PK(source, external_id) arbitrates concurrent claims.
  const id = randomUUID();
  const native = pickNative(detail);
  const { error: insErr } = await db.from('artists').insert({
    id,
    name: detail.name,
    // Same invariant as itunes-ingest-core: a Hangul primary name IS the native name.
    name_native: native ?? (/[가-힣]/.test(detail.name ?? '') ? detail.name : null),
    native_language: native ? detectLanguage(native, detail.country) : null,
    country: detail.country,
    disambiguation: detail.disambiguation,
    source_status: 'mb_verified',
    ingest_state: 'resolved',
    cached_at: new Date().toISOString(),
  });
  if (insErr) throw new Error(`artist insert "${detail.name}": ${insErr.message}`);

  await db.from('artist_external_ids').upsert(
    { source: 'musicbrainz', external_id: detail.id, artist_id: id },
    { onConflict: 'source,external_id', ignoreDuplicates: true },
  );
  const { data, error } = await db.from('artist_external_ids')
    .select('artist_id').eq('source', 'musicbrainz').eq('external_id', detail.id).single();
  if (error) throw new Error(`artist external_id resolve ${detail.id}: ${error.message}`);
  const winner = data.artist_id as string;
  if (winner !== id) {
    await db.from('artists').delete().eq('id', id); // lost the race → remove our orphan row
    return { id: winner, isNew: false };
  }

  await upsertMbAliases(db, id, detail);
  return { id, isNew: true };
}

/** Latin diacritics stripped (é → e, ø → o, ß → ss); anything else unchanged. Hangul is NOT touched:
 *  NFD decomposes syllables into jamo, so only combining marks (U+0300–036F) are removed and the
 *  result is re-composed. */
export function foldAccents(s: string): string {
  return (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC')
    .replace(/ø/g, 'o').replace(/Ø/g, 'O').replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/Æ/g, 'AE')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D').replace(/ł/g, 'l').replace(/Ł/g, 'L');
}

async function upsertMbAliases(db: DB, artistId: string, detail: MbArtistDetail): Promise<void> {
  const seen = new Set<string>();
  const named = [{ name: detail.name, locale: null as string | null, primary: true }, ...detail.aliases];
  // ACCENT-FREE VARIANTS. normalize_text() keeps diacritics, so "rose" never found ROSÉ and "beyonce"
  // never found Beyoncé (reported 2026-11-30). Folding inside normalize_text would mean rebuilding ten
  // expression indexes (one UNIQUE), so the folded spelling is stored as one more alias instead; both
  // search paths read artist_aliases.
  const folded = named.map(a => ({ name: foldAccents(a.name), locale: null as string | null, primary: false }))
    .filter(f => f.name && !named.some(a => a.name === f.name));
  const aliasRows = [...named, ...folded]
    .filter(a => a.name && !seen.has(a.name) && seen.add(a.name))
    .map(a => ({
      artist_id: artistId, alias: a.name, alias_norm: normalizeStr(a.name),
      locale: a.locale ?? null, script: scriptOf(a.name),
      primary_for_locale: !!a.primary, source: 'musicbrainz',
    }));
  if (aliasRows.length) {
    await db.from('artist_aliases').upsert(aliasRows, { onConflict: 'artist_id,alias', ignoreDuplicates: true });
  }
}

/**
 * Keep an EXISTING artist's aliases and native name in step with MusicBrainz.
 *
 * Aliases used to be written only when the artist row was created. MusicBrainz editors add native-script
 * aliases later, so an artist ingested before that stayed findable only by its Latin name. Reported
 * 2026-11-16: Bassagong was ingested 06-30 with the single alias "Bassagong"; MB now carries the primary
 * ko_KR alias 뱃사공, and searching 뱃사공 returned nothing. Additive only: new aliases are inserted
 * (existing rows untouched) and name_native is filled only while it is NULL, so a curated value is never
 * overwritten. Uses the getArtist() response the caller already holds -- no extra MB request.
 */
export async function healArtistNames(db: DB, artistId: string, detail: MbArtistDetail): Promise<void> {
  try {
    await upsertMbAliases(db, artistId, detail);
    const native = pickNative(detail);
    if (native) {
      await db.from('artists').update({ name_native: native, native_language: detectLanguage(native, detail.country) })
        .eq('id', artistId).is('name_native', null);
    }
    // A stub is created from a credit with no country, so a kanji name got zh; once MB gives JP, retag.
    if (detail.country === 'JP') {
      await db.from('artists').update({ native_language: 'ja' }).eq('id', artistId).eq('native_language', 'zh');
    }
  } catch (e) {
    console.warn(`  [names] ${detail.name}: ${(e as Error).message}`);  // best-effort: never fails an ingest
  }
}

/* ADOPTING AN UNLINKED TWIN instead of inserting a duplicate.
 *
 * The iTunes/Deezer/Spotify lanes add releases MusicBrainz doesn't have yet, with
 * mb_release_group_id NULL. reconcile-itunes-mb.ts was meant to fill in that id before MB's version
 * arrived, but it runs once a day, and the newreleases + freshness lanes re-poll an artist as soon
 * as MB changes. When an MB editor bulk-adds a discography, the re-poll wins the race and every
 * release we already held gets a second row. Swings, 2026-11-09: MB went from 18 to 64 groups and
 * one re-poll added 38 groups, almost all twins of iTunes rows held since 09-25. Measured across the
 * catalog on 2026-11-24: 1,116 such pairs over 509 artists.
 *
 * So the writer adopts the twin itself, which is exactly what reconcile would have done. The match
 * is deliberately narrower than the reverted attempt described in dedup-by-duration.ts (artist +
 * title + 31 days, over ALL rows: 240 real of 10,019). Only rows that are unlinked AND from another
 * source are eligible, which is the population reconcile was built for:
 *   - same primary artist, title key equal (title or native_title on our side),
 *   - first release dates within 7 days,
 *   - same group type OR an MB edition with the same track count (iTunes types "Fire" an album,
 *     MB an EP; Sexplosion!'s album/13 vs single/4 fails both),
 *   - exactly one such row; anything ambiguous falls through to a normal insert.
 * Checked against track durations on the 1,116 existing pairs: 1,103 pass, and 1,054 of the
 * 1,084 that have durations on the iTunes side agree track for track. The rest have the same
 * title, date and track count, with no durations on the MB side to compare.
 */
export interface UnlinkedTwin {
  id: string; title: string; keys: string[]; type: string; date: string | null; tracks: number;
  durations: (number | null)[]; // the fullest edition's track durations, in order
  trackTitles: string[];        // ...and its track titles, same order
}
export async function loadUnlinkedTwins(db: DB, artistId: string): Promise<UnlinkedTwin[]> {
  const { data, error } = await db.from('release_groups')
    .select('id, title, native_title, release_group_type, first_release_date, releases(total_tracks, release_tracks(position, recordings(duration_ms, title)))')
    .eq('primary_artist_id', artistId).is('mb_release_group_id', null).in('source', ['itunes', 'deezer', 'spotify']);
  if (error) { console.warn(`  [adopt] twin lookup failed: ${error.message}`); return []; } // never fails an ingest
  return (data ?? []).map((g: any) => {
    const rels = (g.releases ?? []) as { total_tracks: number | null; release_tracks: any[] }[];
    const fullest = [...rels].sort((a, b) => (b.release_tracks?.length ?? 0) - (a.release_tracks?.length ?? 0))[0];
    const ordered = [...(fullest?.release_tracks ?? [])].sort((a, b) => a.position - b.position);
    return {
      id: g.id,
      title: g.title,
      keys: [g.title, g.native_title].filter(Boolean).map((t: string) => releaseGroupKey(t)),
      type: g.release_group_type,
      date: g.first_release_date,
      tracks: Math.max(0, ...rels.map(r => r.total_tracks ?? 0)),
      durations: ordered.map(t => t.recordings?.duration_ms ?? null),
      trackTitles: ordered.map(t => t.recordings?.title ?? ''),
    };
  });
}

/**
 * The unlinked row this MB group should adopt, or null. Two independent rules, each requiring a
 * UNIQUE hit (see the ADOPTING note above and twin-match.ts for the measurements):
 *   1. title key + date within 7 days (or a year-only date in the same year) + same type or
 *      same track count;
 *   2. otherwise DURATIONS: an MB edition and the twin agree track for track both ways, dates
 *      compatible (±45 d / year-only), same count, and neither title alone marks an edition. This is
 *      the English/Korean case (꿈의 팝송 / "Pop Song of the Dream") that no title rule can see.
 */
export function pickTwin(
  rg: MbReleaseGroup, eds: { trackCount: number; tracks?: { lengthMs: number | null; title?: string }[] }[], twins: UnlinkedTwin[],
): UnlinkedTwin | null {
  const key = releaseGroupKey(rg.title || '');
  const date = padDate(rg.firstReleaseDate);
  if (!key || !date) return null;
  const type = mbTypeToGroupType(rg.primaryType, rg.secondaryTypes);
  const counts = new Set(eds.map(e => e.trackCount).filter(n => n > 0));
  const byTitle = twins.filter(t =>
    t.keys.includes(key) && t.date !== null && datesCompatible(t.date, date, 7)
    && (t.type === type || (t.tracks > 0 && counts.has(t.tracks))));
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) return null; // ambiguous: insert normally, the dedup lane can look later

  if (type === 'compilation') return null; // compilations share recordings legitimately
  // Durations alone also match another-language recording of the same set (Vicky Leandros) or a
  // chance one-track collision (Lil Jon), so the matching edition must also show sameRecordEvidence.
  const byAudio = twins.filter(t =>
    datesCompatible(t.date, date) && !editionMismatch(t.title, rg.title || '')
    && eds.some(e => {
      const tr = e.tracks ?? [];
      return durationsMatch(tr.map(x => x.lengthMs), t.durations)
        && sameRecordEvidence(rg.title || '', t.title, tr.map(x => x.title ?? ''), t.trackTitles, date, t.date);
    }));
  return byAudio.length === 1 ? byAudio[0] : null;
}

/* MUSICBRAINZ'S OWN DUPLICATES. MB sometimes holds one record as two release groups, usually one
 * entered under the Korean title and one under the English (Ailee: "Triangle (Original Soundtrack)
 * Part.1" / "트라이앵글 OST Part.1", both MB). Upserting by MBID ingests both. The web audit of
 * 2026-11-24 kept finding this as "two MB release groups not merged".
 *
 * A NEW MB group (not yet held) is compared with this artist's MB groups written earlier in the same
 * ingest, using the twin rule (twin-match.ts: durations both ways, sameRecordEvidence, compatible
 * dates, no edition word on one side, not a compilation, unique). On a match its MBID goes into
 * release_group_mbid_aliases pointing at the survivor, which is exactly what dedup-by-duration writes
 * when it merges two MB groups, so every later re-poll skips it too (loadAliasedMbids).
 * Groups we already hold are left to the merge tool; this only stops new ones. */
interface SeenMbGroup {
  groupId: string; title: string; date: string | null; type: string;
  eds: { tracks?: { lengthMs: number | null; title?: string }[] }[];
}
async function loadHeldMbids(db: DB, artistId: string): Promise<Set<string>> {
  const { data } = await db.from('release_groups').select('mb_release_group_id')
    .eq('primary_artist_id', artistId).not('mb_release_group_id', 'is', null);
  return new Set((data ?? []).map((r: any) => r.mb_release_group_id as string));
}
export function pickMbDuplicate(
  rg: MbReleaseGroup, eds: { tracks?: { lengthMs: number | null; title?: string }[] }[], seen: SeenMbGroup[],
): SeenMbGroup | null {
  const date = padDate(rg.firstReleaseDate);
  const type = mbTypeToGroupType(rg.primaryType, rg.secondaryTypes);
  if (!date || type === 'compilation') return null;
  const hits = seen.filter(s => s.type !== 'compilation' && datesCompatible(s.date, date)
    && !editionMismatch(s.title, rg.title || '')
    && eds.some(e => s.eds.some(o => {
      const a = e.tracks ?? [], b = o.tracks ?? [];
      return durationsMatch(a.map(x => x.lengthMs), b.map(x => x.lengthMs))
        && sameRecordEvidence(rg.title || '', s.title, a.map(x => x.title ?? ''), b.map(x => x.title ?? ''), date, s.date);
    })));
  return hits.length === 1 ? hits[0] : null;
}
async function rememberMbDuplicate(db: DB, mbid: string, survivorId: string): Promise<boolean> {
  const { error } = await db.from('release_group_mbid_aliases')
    .upsert({ mb_release_group_id: mbid, release_group_id: survivorId, reason: 'mb-duplicate-at-ingest' }, { onConflict: 'mb_release_group_id' });
  if (error) { console.warn(`  [mb-dup] alias write failed (${error.message}); ingesting normally`); return false; }
  return true;
}

async function findOrCreateReleaseGroup(
  db: DB, rg: MbReleaseGroup, primaryArtistId: string,
  adopt?: { eds: { trackCount: number; tracks?: { lengthMs: number | null; title?: string }[] }[]; twins: UnlinkedTwin[] },
): Promise<string> {
  if (adopt?.twins.length) {
    const { data: held } = await db.from('release_groups').select('id').eq('mb_release_group_id', rg.id).maybeSingle();
    if (held) return held.id as string;
    const twin = pickTwin(rg, adopt.eds, adopt.twins);
    if (twin) {
      const { data: linked, error } = await db.from('release_groups').update({ mb_release_group_id: rg.id })
        .eq('id', twin.id).is('mb_release_group_id', null).select('id');
      if (!error && linked?.length) {
        adopt.twins.splice(adopt.twins.indexOf(twin), 1); // one MB group per twin
        console.log(`  [adopt] "${rg.title}" → existing ${twin.id.slice(0, 8)} (linked, no duplicate)`);
        return twin.id;
      }
      // Lost a race or hit the unique index: fall through to the normal path.
    }
  }
  const id = randomUUID();
  const { error: upErr } = await db.from('release_groups').upsert({
    id,
    mb_release_group_id: rg.id,
    primary_artist_id: primaryArtistId,
    artist_display: rg.artistCredit || '(unknown)',
    title: rg.title || '(untitled)',
    native_title: scriptOf(rg.title) !== 'latin' ? rg.title : null,
    release_group_type: mbTypeToGroupType(rg.primaryType, rg.secondaryTypes),
    first_release_date: saneReleaseDate(padDate(rg.firstReleaseDate)),
    genres: rg.genres.length ? rg.genres : null,
    source: 'musicbrainz',
  }, { onConflict: 'mb_release_group_id', ignoreDuplicates: true });
  if (upErr) throw new Error(`release_group upsert "${rg.title}": ${upErr.message}`);
  const { data, error } = await db.from('release_groups').select('id').eq('mb_release_group_id', rg.id).single();
  if (error) throw new Error(`release_group resolve "${rg.title}": ${error.message}`);
  return data.id;
}

// Lightweight artist row for a CREDITED collaborator we only know by MBID + name (e.g. a feature
// on someone else's album). Returns the existing artist if already ingested, else a 'credit_stub'
// row — clickable, shows the albums it's credited on, and gets fully fleshed out if/when it's
// ingested for real. Returns null when the credit has no MBID (can't be linked).
async function findOrCreateArtistStub(db: DB, mbid: string | null, name: string): Promise<string | null> {
  if (!mbid || SPECIAL_MBIDS.has(mbid)) return null;
  const { data: existing } = await db.from('artist_external_ids')
    .select('artist_id').eq('source', 'musicbrainz').eq('external_id', mbid).maybeSingle();
  if (existing?.artist_id) return existing.artist_id as string;

  const id = randomUUID();
  const native = scriptOf(name) !== 'latin' ? name : null;
  // 'resolved' = MBID known, discography not ingested. Inert: only 'tracks_done' artists are
  // claimed by the freshness/QC lanes, so a stub is never auto-ingested (queue it to flesh out).
  const { error: insErr } = await db.from('artists').insert({
    id, name, name_native: native, native_language: native ? detectLanguage(native) : null,
    source_status: 'mb_verified', ingest_state: 'resolved', cached_at: new Date().toISOString(),
  });
  if (insErr) throw new Error(`stub artist insert "${name}": ${insErr.message}`);
  await db.from('artist_external_ids').upsert(
    { source: 'musicbrainz', external_id: mbid, artist_id: id },
    { onConflict: 'source,external_id', ignoreDuplicates: true });
  const { data, error } = await db.from('artist_external_ids')
    .select('artist_id').eq('source', 'musicbrainz').eq('external_id', mbid).single();
  if (error) throw new Error(`stub external_id resolve ${mbid}: ${error.message}`);
  const winner = data.artist_id as string;
  if (winner !== id) { await db.from('artists').delete().eq('id', id); return winner; } // lost race
  await db.from('artist_aliases').upsert(
    { artist_id: id, alias: name, alias_norm: normalizeStr(name), script: scriptOf(name), source: 'musicbrainz' },
    { onConflict: 'artist_id,alias', ignoreDuplicates: true });
  return id;
}

// Populate release_group_artists from the ordered MB artist-credit. position 0 is the primary
// (the artist being ingested, for kept RGs). Each credit links to a real/stub artist by MBID;
// free-text credits with no MBID are skipped (their position is left out — gaps are fine).
export async function writeReleaseGroupCredits(
  db: DB, rgId: string, credits: MbCredit[], ingestMbid: string, primaryArtistId: string,
): Promise<void> {
  const rows: { release_group_id: string; artist_id: string; position: number; credited_as: string; join_phrase: string }[] = [];
  for (let i = 0; i < credits.length; i++) {
    const c = credits[i];
    const artistId = c.mbid === ingestMbid ? primaryArtistId : await findOrCreateArtistStub(db, c.mbid, c.name);
    if (!artistId) continue;
    rows.push({ release_group_id: rgId, artist_id: artistId, position: i, credited_as: c.name, join_phrase: c.joinphrase });
  }
  if (rows.length) {
    const { error } = await db.from('release_group_artists').upsert(rows, { onConflict: 'release_group_id,position' });
    if (error) throw new Error(error.message); // missing-table message contains 'release_group_artists' → guarded upstream
  }
}

async function findOrCreateRecording(db: DB, t: MbTrack, primaryArtistId: string): Promise<string> {
  const id = randomUUID();
  const { error: upErr } = await db.from('recordings').upsert({
    id,
    mb_recording_id: t.recordingId,
    primary_artist_id: primaryArtistId,
    artist_display: t.artistCredit || '(unknown)',
    title: t.recordingTitle || t.title || '(untitled)',
    isrc: t.isrcs[0] ?? null,   // first ISRC as a signal; not identity
    duration_ms: t.lengthMs,
    source: 'musicbrainz',
  }, { onConflict: 'mb_recording_id', ignoreDuplicates: true });
  if (upErr) throw new Error(`recording upsert ${t.recordingId}: ${upErr.message}`);
  const { data, error } = await db.from('recordings').select('id').eq('mb_recording_id', t.recordingId).single();
  if (error) throw new Error(`recording resolve ${t.recordingId}: ${error.message}`);
  return data.id;
}

/**
 * The same rows the per-track loop in ingestEditionFromPrefetched writes, in three statements
 * instead of three per track. Measured on the repair run, with the database a continent away: a
 * 16-track album took ~35s track by track, which put 2,978 groups at over a day. Used by the repair
 * path only; the pipeline's ingest loop is unchanged.
 */
async function writeTracksBatched(db: DB, releaseDbId: string, tracks: MbTrack[], primaryArtistId: string): Promise<number> {
  const seenRec = new Set<string>();   // a recording appears once per release (UNIQUE(release_id, recording_id))
  const uniq = tracks.filter(t => t.recordingId && !seenRec.has(t.recordingId) && seenRec.add(t.recordingId));
  if (!uniq.length) return 0;
  const { error: upErr } = await db.from('recordings').upsert(uniq.map(t => ({
    id: randomUUID(),
    mb_recording_id: t.recordingId,
    primary_artist_id: primaryArtistId,
    artist_display: t.artistCredit || '(unknown)',
    title: t.recordingTitle || t.title || '(untitled)',
    isrc: t.isrcs[0] ?? null,
    duration_ms: t.lengthMs,
    source: 'musicbrainz',
  })), { onConflict: 'mb_recording_id', ignoreDuplicates: true });
  if (upErr) throw new Error(`recordings upsert (release ${releaseDbId}): ${upErr.message}`);
  const idByMbid = new Map<string, string>();
  for (let i = 0; i < uniq.length; i += 80) {
    const { data, error } = await db.from('recordings').select('id, mb_recording_id')
      .in('mb_recording_id', uniq.slice(i, i + 80).map(t => t.recordingId));
    if (error) throw new Error(`recordings resolve (release ${releaseDbId}): ${error.message}`);
    for (const r of (data ?? []) as any[]) idByMbid.set(r.mb_recording_id, r.id);
  }
  const rows = uniq.filter(t => idByMbid.has(t.recordingId))
    .map(t => ({ release_id: releaseDbId, recording_id: idByMbid.get(t.recordingId)!, position: t.position, disc_number: t.discNumber }));
  const { error: rtErr } = await db.from('release_tracks')
    .upsert(rows, { onConflict: 'release_id,disc_number,position', ignoreDuplicates: true });
  if (rtErr) throw new Error(`release_tracks upsert (release ${releaseDbId}): ${rtErr.message}`);
  return rows.length;
}

// Insert the representative edition + its recordings/release_tracks from PRE-FETCHED
// editions (no per-RG MB calls — tracks already came with the bulk artist-releases fetch).
async function ingestEditionFromPrefetched(
  db: DB, rgId: string, rg: MbReleaseGroup, primaryArtistId: string, editions: MbArtistRelease[],
  batched = false,
): Promise<number> {
  if (editions.length === 0) return 0;
  const rep = pickRepresentative(editions);
  // Cover Art Archive front art (hotlink, never cached). MB's flag tells us if it exists.
  //
  // RELEASE-GROUP, not release. /release/{id} returns the art of THAT ONE PRESSING — a Japanese
  // edition, a vinyl reissue, a deluxe variant — whichever pickRepresentative happened to choose.
  // /release-group/{id} returns the cover MusicBrainz editors DESIGNATED as representing the album,
  // i.e. the one people recognise. Using the per-release endpoint is why the catalog is full of
  // alternative covers: 347,614 rows (77.7% of all cover art) came in this way, and a 30-album
  // sample found 15 of them resolve to a different image than the release-group cover.
  // Sampled 30/30 release-group lookups returned 200. It CAN 404 when a group has no designated
  // front even though an edition does; HEAD-checking here would add a ~1.5s CAA redirect per
  // release group and is not worth it inside the ingest loop, so repairing that residue is the
  // covers backfill's job (it already HEAD-checks) rather than ingest's.
  //
  // EXCEPT FOR A RECENT RELEASE. CAA designates a group's front lazily, so for weeks after release the
  // group endpoint can 404 while the edition already has art. Reported 2026-11-16: 2hollis "Pirouette"
  // (out 11-11) rendered no cover -- its release had front art, its release-group URL was a 404. Groups
  // that are new are few, so for those (and only those) the group URL is HEAD-checked and the edition's
  // own front is used when it does not resolve.
  let coverUrl = rep.coverFront
    ? `https://coverartarchive.org/release-group/${rg.id}/front-500`
    : null;
  if (coverUrl && isRecentDate(rg.firstReleaseDate ?? rep.date) && !(await urlResolves(coverUrl))) {
    coverUrl = `https://coverartarchive.org/release/${rep.id}/front-500`;
  }

  const releaseId = randomUUID();
  const { error: upErr } = await db.from('releases').upsert({
    id: releaseId,
    mb_release_id: rep.id,
    release_group_id: rgId,
    is_canonical: true,
    region: rep.country,
    title: rg.title || '(untitled)',
    artist: rg.artistCredit || '(unknown)',
    release_date: padDate(rep.date),
    release_type: TITLE_TYPE[mbTypeToGroupType(rg.primaryType, rg.secondaryTypes)] ?? 'Album',
    // Persisted now rather than discarded, so the official-edition decision is auditable later
    // and the cleanup pass can find what earlier ingests let through. See migration 20260922000001.
    status: rep.status ?? null,
    // rep.trackCount is MB's raw media count (includes video tracks); rep.tracks is
    // already filtered to audio-only by parseMedia(), so use its length to keep
    // total_tracks consistent with what's actually written to release_tracks below.
    total_tracks: rep.tracks.length || null,
    cover_url: coverUrl,
    cover_source: coverUrl ? 'coverartarchive' : null,
    source: 'musicbrainz',
    cached_at: new Date().toISOString(),
  }, { onConflict: 'mb_release_id', ignoreDuplicates: true });
  if (upErr) throw new Error(`release upsert ${rep.id}: ${upErr.message}`);
  const { data: relRow, error } = await db.from('releases').select('id').eq('mb_release_id', rep.id).single();
  if (error) throw new Error(`release resolve ${rep.id}: ${error.message}`);
  const releaseDbId = relRow.id;

  // Guarantee exactly one canonical edition per group (idempotent across re-ingests /
  // a changed representative pick): demote any other canonical edition in this group.
  await db.from('releases').update({ is_canonical: false })
    .eq('release_group_id', rgId).eq('is_canonical', true).neq('id', releaseDbId);

  // The group's display cover = its canonical edition's cover -- but only over an EMPTY cover or one
  // that CAA itself supplied. A cover repointed to Deezer/iTunes (audit-caa-covers --apply,
  // audit-cover-health, a hand fix) was repointed because the CAA image was wrong or dead, and the old
  // unconditional write put it straight back on the artist's next full re-poll. That is how YANGHONGWON
  // "오보에" (3 STEPS FORWARD, 2 STEPS BACK) regressed to the wrong CAA image after being fixed twice
  // (07-09, 09-28): his MB group count went 11 -> 13, the full re-ingest ran, and this line overwrote it.
  if (coverUrl) {
    await db.from('release_groups').update({ cover_url: coverUrl })
      .eq('id', rgId).or('cover_url.is.null,cover_url.like.https://coverartarchive.org/%');
  }

  const tracks = rep.tracks;           // already fetched in the bulk artist-releases call
  if (batched) return writeTracksBatched(db, releaseDbId, tracks, primaryArtistId);
  const seenRec = new Set<string>();   // a recording appears once per release (UNIQUE(release_id, recording_id))
  let n = 0;
  for (const t of tracks) {
    if (!t.recordingId || seenRec.has(t.recordingId)) continue;
    seenRec.add(t.recordingId);
    const recId = await findOrCreateRecording(db, t, primaryArtistId);
    await db.from('release_tracks').upsert(
      { release_id: releaseDbId, recording_id: recId, position: t.position, disc_number: t.discNumber },
      { onConflict: 'release_id,disc_number,position', ignoreDuplicates: true },
    );
    n++;
  }
  return n;
}

/**
 * Give an EXISTING release group its editions, asked for by release group rather than by artist.
 *
 * ingestArtist keeps a group that came back with no editions whenever the artist's edition listing
 * was truncated (see the TRUNCATION note there), because absence from a cut-off list proves
 * nothing. That is right, but it leaves the group as a shell with no release row and no tracks, and
 * re-polling the artist truncates identically, so it never heals. Hackney Diamonds and The Rising
 * sat like that. The same official-edition gate applies: a group whose editions are all unofficial
 * is reported, not filled.
 *
 * HELD ELSEWHERE IS A DIFFERENT DEFECT, AND FILLING WOULD HIDE IT. The first eight repairs reported
 * eight fills and four groups were still empty: releases upsert on mb_release_id, so when the
 * group's edition already hangs off ANOTHER row of ours the write lands there and this one stays a
 * shell. That happens when MusicBrainz moves a release to a different release group after we
 * ingested it -- "Legrand Jazz" sits under a Michel Legrand row while the Miles Davis & Michel
 * Legrand group that now owns it is empty; BoA's "Rock With You" likewise. Such a shell is the
 * other row's duplicate, not a gap, so it is reported with the row that holds its editions.
 */
export type RepairOutcome = 'filled' | 'would_fill' | 'no_editions' | 'no_official' | 'truncated_no_official' | 'held_elsewhere';
export async function repairReleaseGroupEditions(
  db: DB,
  g: { id: string; mbid: string; title: string; artistDisplay: string | null; type: string | null; primaryArtistId: string },
  write: boolean,
): Promise<{ outcome: RepairOutcome; editions: number; tracks: number; heldBy?: string }> {
  const { releases: eds, truncated } = await browseReleaseGroupEditions(g.mbid);
  if (eds.length === 0) return { outcome: 'no_editions', editions: 0, tracks: 0 };
  for (let i = 0; i < eds.length; i += 80) {
    const { data: held, error } = await db.from('releases')
      .select('release_group_id').in('mb_release_id', eds.slice(i, i + 80).map(e => e.id)).neq('release_group_id', g.id).limit(1);
    if (error) throw new Error(`held-elsewhere check ${g.mbid}: ${error.message}`);
    if (held?.length) return { outcome: 'held_elsewhere', editions: eds.length, tracks: 0, heldBy: (held[0] as any).release_group_id };
  }
  if (!eds.some(e => e.status === 'Official')) {
    return { outcome: truncated ? 'truncated_no_official' : 'no_official', editions: eds.length, tracks: 0 };
  }
  const rep = pickRepresentative(eds);
  if (!write) return { outcome: 'would_fill', editions: eds.length, tracks: rep.tracks.length };
  // Only title, credit and type are read downstream. The stored group type is turned back into
  // the MusicBrainz pair that mbTypeToGroupType maps to it, so release_type comes out the same.
  const t = (g.type ?? 'album').toLowerCase();
  const rg = {
    id: g.mbid, title: g.title, artistCredit: g.artistDisplay ?? '',
    primaryType: t === 'ep' ? 'EP' : t === 'single' ? 'Single' : 'Album',
    secondaryTypes: t === 'compilation' ? ['Compilation'] : t === 'soundtrack' ? ['Soundtrack'] : t === 'live' ? ['Live'] : [],
  } as MbReleaseGroup;
  const tracks = await ingestEditionFromPrefetched(db, g.id, rg, g.primaryArtistId, eds, true);
  return { outcome: 'filled', editions: eds.length, tracks };
}

// Composition filter (decided 2026-06-26): trim to core types. Keep the artist's OWN
// album/EP/single (+ compilation/soundtrack, which carry primary-type Album); drop guest
// features (primary artist ≠ this artist) and live/remix/dj-mix/etc.
const SKIP_SECONDARY = new Set(['live', 'remix', 'dj-mix', 'interview', 'audiobook', 'spokenword', 'audio drama']);

/**
 * Release groups on a curated list that the `live` filter would otherwise refuse.
 *
 * Skipping live albums is right by default -- most are tour documents, not records people rate --
 * but it also excludes 43 canonical albums, several of them Rolling Stone 500 entries: At Folsom
 * Prison, Live at Leeds, MTV Unplugged in New York, Alive!, At Fillmore East, Frampton Comes
 * Alive!, Judy at Carnegie Hall, Live at the Regal, Amazing Grace. CATALOG_GAP_REPORT.md classes
 * these as "policy, not bugs" and recommends the rule implemented here: a live album earns its
 * place when a curated list already judged it canonical. Loaded once per ingest from
 * external_scores, so it costs one query rather than one per release group.
 */
/**
 * MusicBrainz release groups that were merged into another row and must not be ingested again.
 *
 * findOrCreateReleaseGroup upserts on mb_release_group_id, so deleting a duplicate group only
 * removes it until this artist's next full re-ingest. That was tolerable while the duplicates were
 * iTunes/MusicBrainz twins, but MusicBrainz also holds duplicates of its own -- two groups, two
 * MBIDs, the same recordings -- and it will serve both forever. dedup-by-duration records each
 * MBID it removes in release_group_mbid_aliases (migration 20261012000001).
 *
 * Loaded per ingest, not cached for the process: the pipeline runs for days and a merge applied
 * while it is up must take effect on the next re-poll. The table is small.
 */
let mbidAliasesMissing = false;
export async function loadAliasedMbids(db: DB): Promise<Set<string>> {
  const out = new Set<string>();
  if (mbidAliasesMissing) return out;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('release_group_mbid_aliases')
      .select('mb_release_group_id').order('mb_release_group_id').range(from, from + 999);
    if (error) {
      if (/release_group_mbid_aliases/.test(error.message)) {
        mbidAliasesMissing = true;
        console.warn('  [aliases] release_group_mbid_aliases missing — merged groups can regenerate (apply migration 20261012000001)');
      } else console.warn(`  [aliases] ${error.message}`);
      break;
    }
    if (!data?.length) break;
    for (const r of data as any[]) out.add(r.mb_release_group_id);
    if (data.length < 1000) break;
  }
  return out;
}

let curatedLiveMbids: Set<string> | null = null;
export async function loadCuratedMbids(db: DB): Promise<Set<string>> {
  if (curatedLiveMbids) return curatedLiveMbids;
  const out = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('external_scores')
      .select('mb_release_group_id').not('mb_release_group_id', 'is', null)
      .order('mb_release_group_id').range(from, from + 999);
    if (error || !data?.length) break;
    for (const r of data as any[]) out.add(r.mb_release_group_id);
    if (data.length < 1000) break;
  }
  curatedLiveMbids = out;
  return out;
}

export function shouldIngestRG(rg: MbReleaseGroup, artistMbid: string, curated?: Set<string>): boolean {
  if (rg.primaryArtistMbid && rg.primaryArtistMbid !== artistMbid) return false; // guest feature / various artists
  const sec = (rg.secondaryTypes ?? []).map(s => s.toLowerCase());
  // A curated-list album overrides the `live` skip only -- remix/interview/audiobook stay out.
  const curatedLive = !!curated?.has(rg.id) && sec.every(x => x === 'live' || !SKIP_SECONDARY.has(x));
  if (!curatedLive && sec.some(s => SKIP_SECONDARY.has(s))) return false;
  const pt = (rg.primaryType ?? '').toLowerCase();
  return pt === 'album' || pt === 'ep' || pt === 'single';
}

/** Full ingest of one MB artist → artists/aliases/external_ids → release_groups → releases → recordings/release_tracks. */
// ── FRESHNESS scheduling: how long until an artist is re-polled for new releases ──
// Drives `artists.next_check_at` (RENOVATION_PLAN §6 cadence tiers). The FRESHNESS lane
// (pipeline.ts) claims artists whose next_check_at has passed and re-ingests them.
export const FRESHNESS_DAYS: Record<string, number> = { hot: 1, active: 7, known: 30, dormant: 90 };
export function nextCheckAt(priority: string | null | undefined, from: Date = new Date()): string {
  const days = FRESHNESS_DAYS[priority ?? 'known'] ?? 30;
  return new Date(from.getTime() + days * 86_400_000).toISOString();
}

/**
 * `coreOnly` ingests ONLY official albums and EPs, skipping singles entirely.
 *
 * WHY IT EXISTS. MAX_INGEST_RGS refuses any artist with more than 800 release groups, because the
 * DB-write phase runs so long the watchdog mistakes it for a hang and restart-loops the queue. That
 * refusal is terminal, so 37 artists are permanently absent or frozen -- Frank Sinatra, Johnny
 * Cash, Grateful Dead, Ennio Morricone, most classical composers and orchestras sit as empty stubs,
 * while Bob Dylan, Bruce Springsteen, the Rolling Stones, U2, the Beatles and Elvis are frozen on a
 * partial June ingest (Springsteen missing 11 studio albums, Dylan missing Tempest and Rough and
 * Rowdy Ways, U2 re-scheduled to 2036). See CATALOG_GAP_REPORT.md cause 2.
 *
 * WHAT IT FILTERS, AND WHY DROPPING SINGLES WAS NOT ENOUGH. The first version of this kept every
 * release group whose primaryType was Album or EP, on the theory that the count is dominated by
 * singles. That holds for pop artists (the Rolling Stones: 677 rows against 491 MB-eligible) and is
 * flatly false for everyone else on the list -- classical composers and orchestras are release-group
 * counts made almost entirely of albums, so the filter removed nothing and every one of them was
 * refused a second time on the same cap: Prokofiev 1318 -> 1314, Handel 1722 -> 1715, Frank Sinatra
 * 1203 -> 925. So it also requires an EMPTY secondary-type list, i.e. studio albums only, which
 * drops the compilations, live albums, soundtracks and remix collections that make up the bulk of a
 * long-dead artist's release groups.
 *
 * AND WHY IT TRUNCATES INSTEAD OF REFUSING. For the composers and orchestras even studio-only can
 * exceed the cap -- there are genuinely thousands of recordings of Handel credited to Handel. The
 * cap exists to bound the DB-write phase so the watchdog does not mistake it for a hang, and a slice
 * bounds it exactly as well as a refusal does, without being terminal. In coreOnly mode the list is
 * therefore cut to MAX_INGEST_RGS oldest-first (the canonical recordings, not the reissue tail) and
 * logged as truncated. Ordinary ingest still refuses, unchanged.
 */
/**
 * PERFORMANCE NAMES ('is person'). Found 2026-11-30: the rapper 최성 is known as 한국사람. MB holds two
 * entities: 한국사람 (area Korea, no releases) --is person--> 최성 (all 25+ releases, no area). The area
 * lane only ever reached 한국사람, which became an empty row, and nothing followed the link, so a
 * search for 한국사람 found nothing and 최성 was never ingested. Uses the relations getArtist()
 * already returned (no extra MB call):
 *   - this entity has NO releases: queue each persona we don't hold, so the one holding the work gets
 *     ingested (priority 50: behind user demand, ahead of bulk).
 *   - this entity HAS releases: store each persona's name as an alias here (search for 한국사람 finds
 *     최성) and link personas we hold both ways, so either page shows the work. Sibling personas
 *     two hops away (MF DOOM / Viktor Vaughn via Daniel Dumile) stay with backfill-artist-relations-mb.
 */
async function handlePersonas(db: DB, artistId: string, detail: MbArtistDetail, hasReleases: boolean, isNew: boolean): Promise<void> {
  const personas = (detail.relations ?? []).filter(r => r.type === 'is person' && r.artistId !== detail.id);
  if (!personas.length) return;
  for (const p of personas) {
    const { data: held } = await db.from('artist_external_ids').select('artist_id')
      .eq('source', 'musicbrainz').eq('external_id', p.artistId).maybeSingle();
    const otherId = held?.artist_id as string | undefined;
    if (!hasReleases) {
      if (!otherId) {
        await db.from('artist_ingestion_queue').upsert(
          { name: p.artistName, source: 'mbid', source_id: p.artistId, status: 'pending', priority: 50 },
          { onConflict: 'name,source', ignoreDuplicates: true });
        console.log(`  [persona] ${detail.name} has no releases → queued ${p.artistName}`);
      } else if (!isNew) {
        await linkPersonaPair(db, artistId, otherId);
      }
      continue;
    }
    if (p.artistName && p.artistName !== detail.name) {
      await db.from('artist_aliases').upsert(
        { artist_id: artistId, alias: p.artistName, alias_norm: normalizeStr(p.artistName), script: scriptOf(p.artistName), source: 'musicbrainz-persona' },
        { onConflict: 'artist_id,alias', ignoreDuplicates: true });
    }
    if (otherId && otherId !== artistId) await linkPersonaPair(db, artistId, otherId);
  }
}
async function linkPersonaPair(db: DB, a: string, b: string): Promise<void> {
  await db.from('artist_relations').upsert([
    { artist_id: a, related_artist_id: b, relation_type: 'persona' },
    { artist_id: b, related_artist_id: a, relation_type: 'persona' },
  ], { onConflict: 'artist_id,related_artist_id,relation_type', ignoreDuplicates: true });
}

/**
 * A group we HOLD that MusicBrainz no longer backs: its releases were deleted ("withdrawn") or are all
 * Bootleg / Pseudo-Release. The gates above only stop NEW rows, so such a row stayed forever. Found
 * 2026-11-30 on Ye: Yeezus II, KIDS SEE GHOSTS II, CARTI YE, Thank God For Drugs, DONDA: Pio Pico
 * Sessions... ingested 06-29 with one leaked edition each; MB editors later removed the releases and
 * left empty groups, so they sat undated at the top of his albums. Re-polls now retire them, which keeps
 * audit-unofficial-rgs.ts's one-time cleanup true going forward.
 *
 * Proof, not inference: one per-group request (the artist listing can miss releases credited to
 * someone else). Withdrawn = the group exists with ZERO releases, listing not truncated. Bootleg = no
 * Official edition and a real Bootleg/Pseudo one. Never touches a row with user data (rating, review,
 * list/mix item, pin, save). Backed up to scripts/data/retired-groups.jsonl before the delete.
 */
async function retireHeldGroup(db: DB, mbid: string, title: string, why: 'withdrawn' | 'bootleg' | 'deleted' | 'promo' | 'nolabel'): Promise<void> {
  try {
    let junkReason: string | null = null;
    if (why === 'deleted') {
      if (await releaseGroupStatus(mbid) !== 'gone') return; // merged or still there: not ours to remove
    } else if (why === 'promo' || why === 'nolabel') {
      // junk-rule.ts (2026-11-30): promo samplers / promo copies / promo-only and off-streaming EPs and
      // albums; no-label, no-barcode "Official" compilations that no streaming service carries.
      const one = await browseReleaseGroupEditions(mbid);
      if (one.truncated) return;
      const { data: g } = await db.from('release_groups').select('id, title, release_group_type, primary_artist_id').eq('mb_release_group_id', mbid).maybeSingle();
      if (!g) return;
      const v = await judgeJunk(db, { id: g.id, title: g.title, type: g.release_group_type, artistId: g.primary_artist_id }, one.releases, why);
      if (!v.remove) return;
      junkReason = v.reason;
    } else {
      const one = await browseReleaseGroupEditions(mbid);
      if (one.truncated) return;
      const proven = why === 'withdrawn'
        ? one.releases.length === 0
        : one.releases.length > 0 && !one.releases.some(e => e.status === 'Official')
          && one.releases.some(e => e.status === 'Bootleg' || e.status === 'Pseudo-Release');
      if (!proven) return;
    }
    const { data: row } = await db.from('release_groups').select('*, releases(*)').eq('mb_release_group_id', mbid).maybeSingle();
    if (!row) return;
    for (const t of ['ratings', 'reviews', 'list_items', 'mix_items', 'pinned_albums', 'saved_releases']) {
      const { count, error } = await db.from(t).select('release_group_id', { count: 'exact', head: true }).eq('release_group_id', row.id);
      if (error || (count ?? 0) > 0) return; // can't prove there's no user data, or there is: keep
    }
    const fs = await import('node:fs');
    fs.appendFileSync('scripts/data/retired-groups.jsonl', JSON.stringify({ at: new Date().toISOString(), why, row }) + '\n');
    const { error } = await db.from('release_groups').delete().eq('id', row.id);
    if (!error) console.log(`  [retire] "${title}" — ${junkReason ?? (why === 'withdrawn' ? 'MusicBrainz no longer has any release of it' : why === 'deleted' ? 'MusicBrainz deleted the group' : 'only bootleg editions')}; removed`);
  } catch (e) {
    if (e instanceof MbUnavailableError) throw e;
    console.warn(`  [retire] ${title}: ${(e as Error).message}`);
  }
}

/** Earliest Official edition date, most precise first: a full YYYY-MM-DD beats a bare year/month of
 *  the same period. Null when no Official edition carries a date. */
export function officialFirstDate(eds: { status: string | null; date: string | null }[]): string | null {
  const dates = eds.filter(e => e.status === 'Official' && e.date).map(e => e.date as string);
  if (!dates.length) return null;
  // Sort by padded value; among equal padded values prefer the longer (more precise) string.
  dates.sort((x, y) => (padDate(x)! < padDate(y)! ? -1 : padDate(x)! > padDate(y)! ? 1 : y.length - x.length));
  const earliest = dates[0];
  // A bare "2005" pads to 2005-01-01 and would beat 2005-08-26; prefer a precise date in the same year.
  if (earliest.length === 4) {
    const precise = dates.find(d => d.length === 10 && d.startsWith(earliest));
    if (precise) return precise;
  }
  return earliest;
}

export async function ingestArtist(db: DB, mbid: string, coreOnly = false): Promise<{ artistId: string; isNew: boolean; rgCount: number; recCount: number; skippedUnofficial: number; skippedEmpty: number }> {
  // Belt-and-suspenders for the ListenBrainz path (carries an MBID directly, bypassing the
  // resolver's candidate filter): never ingest a special-purpose placeholder.
  if (SPECIAL_MBIDS.has(mbid)) throw new Error(`refusing special-purpose MBID ${mbid} (Various Artists / [unknown] / …)`);
  const detail = await getArtist(mbid);
  if (!detail) throw new Error(`MB artist not found: ${mbid}`);
  const { id: artistId, isNew } = await findOrCreateArtistByMbid(db, detail);
  // The artist's MB genres + votes feed the taste map's artist prior (lib/genres/placement.ts)
  // — fetched above anyway, so every ingest and freshness re-poll keeps them current.
  await writeMbArtistGenresBestEffort(db, artistId, detail.genreVotes, detail.name);

  let rgs = await browseReleaseGroups(mbid);
  await handlePersonas(db, artistId, detail, rgs.length > 0, isNew).catch(e =>
    console.warn(`  [persona] ${detail.name}: ${e instanceof Error ? e.message : e}`)); // never blocks the ingest

  // AN MB ENTITY WITH NO RELEASES MUST NOT BECOME A CATALOGUE ARTIST.
  //
  // MusicBrainz holds many same-named entities that carry no release groups at all, and the resolver
  // can land on one: a search miss for "Jessie Ware" resolved to a different MB "Jessie Ware" with
  // nothing, and the ingest created a SECOND, empty Jessie Ware beside the one holding 47 groups.
  // Kiss, Joji, Willow, Alex G, The Internet and Dean all acquired an empty twin the same way, and
  // those twins are exactly the "artists I have never heard of" that crowd search results.
  //
  // Now that mbGet throws instead of returning null (see MbUnavailableError), an empty list here is
  // a real answer from MusicBrainz rather than a failure wearing the same clothes, so it is safe to
  // act on. Only a row this call just created is removed -- an artist that already existed is left
  // alone, because something else put it there and may reference it.
  if (rgs.length === 0 && isNew) {
    await db.from('artists').delete().eq('id', artistId);
    return { artistId, isNew, rgCount: 0, recCount: 0, skippedUnofficial: 0, skippedEmpty: 0 };
  }

  // In coreOnly mode reduce to studio albums and EPs before the cap is measured. Dropping singles
  // alone is not enough -- see the note above; the secondary-type test is what actually brings a
  // composer or an orchestra down to a plausible discography.
  if (coreOnly) {
    const before = rgs.length;
    rgs = rgs.filter(rg =>
      (rg.primaryType === 'Album' || rg.primaryType === 'EP') && (rg.secondaryTypes ?? []).length === 0);
    console.log(`  [core] ${detail.name}: ${before} release groups -> ${rgs.length} studio album/EP only`);
  }

  // Hard-skip heavily-featured entities (classical composers like Mozart/Bach, prolific producers)
  // whose thousands of release-groups make the DB-write phase so long the watchdog mistakes it for
  // a hang, restart-loops, and blocks the whole queue. They're not core catalog artists anyway.
  if (rgs.length > MAX_INGEST_RGS) {
    if (!coreOnly) {
      throw new HeavilyFeaturedError(`heavily-featured (${rgs.length} release groups > ${MAX_INGEST_RGS}) — skipping ${detail.name}`);
    }
    // coreOnly is the deliberate rescue path for exactly these artists, so bound the work instead
    // of refusing it. Oldest-first keeps the canonical recordings and sheds the reissue tail.
    const before = rgs.length;
    rgs = [...rgs]
      .sort((a, b) => (a.firstReleaseDate ?? '9999').localeCompare(b.firstReleaseDate ?? '9999'))
      .slice(0, MAX_INGEST_RGS);
    console.log(`  [core] ${detail.name}: still over the cap at ${before} — truncated to ${rgs.length} oldest`);
  }

  // Bulk-fetch ALL editions WITH tracks in pages of 100, then group by release-group —
  // replaces (browseReleases + getReleaseTracks) per RG. ~10–75× fewer MB calls.
  const browsed = await browseArtistReleasesDetailed(mbid);
  const editions = browsed.releases;
  // TRUNCATION MAKES AN EMPTY EDITION LIST MEANINGLESS. browseArtistReleases stops at
  // MAX_RELEASE_PAGES, and /release?artist= returns everything the artist is CREDITED on, so a
  // prolific artist blows past it -- Taylor Swift has 2,506 releases and the listing truncates at
  // roughly 1,500. Any release group whose editions fall beyond the cap comes back with ZERO
  // editions, which the gate below then reads as "empty shell, drop it". That is how her
  // TORTURED POETS DEPARTMENT went missing despite having 25 Official releases on MusicBrainz, and
  // it is the "recent albums missing after a fresh re-poll" cause in CATALOG_GAP_REPORT.md.
  //
  // The same hazard was already identified and guarded in audit-unofficial-rgs.ts -- refusing to
  // conclude absence from a truncated list -- and simply not applied here. When the listing is
  // truncated, an empty edition list means UNKNOWN, not EMPTY, so the group is kept.
  const truncated = browsed.truncated;
  if (truncated) {
    console.warn(`  [ingest] ${mbid}: edition listing truncated at ${browsed.seen}/${browsed.total} — empty-edition groups will be KEPT, not dropped`);
  }
  const byRg = new Map<string, MbArtistRelease[]>();
  for (const r of editions) {
    if (!r.rgId) continue;
    const arr = byRg.get(r.rgId);
    if (arr) arr.push(r); else byRg.set(r.rgId, [r]);
  }

  const curated = await loadCuratedMbids(db);
  const aliased = await loadAliasedMbids(db);
  const twins = await loadUnlinkedTwins(db, artistId); // see the ADOPTING note above findOrCreateReleaseGroup
  // MB's own duplicates (see pickMbDuplicate): MB groups already held for this artist, and those
  // written so far in this ingest, to compare each NEW MB group against.
  const heldMbids = await loadHeldMbids(db, artistId);
  const seenMb: SeenMbGroup[] = [];
  let skippedMbDup = 0;
  let recCount = 0, kept = 0, skippedUnofficial = 0, skippedEmpty = 0, skippedAliased = 0;
  const genreInputs: SourceGenreInput[] = [];
  for (const rg of rgs) {
    if (!shouldIngestRG(rg, mbid, curated)) {          // composition filter (trim to core)
      // A row we hold from before the filter (e.g. Ye's "The Prerequisite", secondary type Demo, one
      // Bootleg edition) never reached the retire checks below. Evidence only, never policy: a held
      // group the filter now skips (a live album, say) is kept unless MB proves it bootleg-only.
      const held = byRg.get(rg.id) ?? [];
      if (heldMbids.has(rg.id) && held.length && !held.some(e => e.status === 'Official')
          && held.some(e => e.status === 'Bootleg' || e.status === 'Pseudo-Release')) {
        await retireHeldGroup(db, rg.id, rg.title, 'bootleg');
      }
      continue;
    }
    if (aliased.has(rg.id)) { skippedAliased++; continue; }  // merged into another row; see loadAliasedMbids
    if (MB_REJECTED_RELEASE_GROUPS[rg.id]) continue;          // MB credits it to the wrong artist; see mb-overrides.ts
    // OFFICIAL-EDITION GATE. MusicBrainz statuses each RELEASE (Official / Promotion / Bootleg /
    // Pseudo-Release / Cancelled / Withdrawn); release GROUPS carry no status, which is why this
    // cannot live in shouldIngestRG. We already hold every edition here from browseArtistReleases,
    // so the check is free.
    //
    // Without it a group whose editions are all bootlegs ingests as a normal album. Reported from
    // the app 2026-09-22: "Ye" showed 87 albums against MusicBrainz's own 13, because the MB site
    // filters to official and we did not filter at all. "YE LIVE IN MEXICO" is one Bootleg edition
    // typed `album` with no `live` secondary type, so SKIP_SECONDARY could never catch it -- a
    // type-based filter cannot see a status problem. Sampled rate: 13% of release groups for
    // prolific artists have no official edition (0% to 29% by artist).
    //
    // Conservative on unknowns: an EMPTY edition list is kept, because that means MB returned no
    // releases for the group rather than that we know they are unofficial.
    let eds = byRg.get(rg.id) ?? [];
    let groupComplete = !truncated; // do we know this group's FULL edition list?
    // TRUNCATED LISTING, EMPTY GROUP: ask MusicBrainz for THIS group's editions instead of keeping it
    // blind. Keeping every such group was the right call for Taylor Swift's TORTURED POETS DEPARTMENT
    // (real, editions past the cap), but it also let every bootleg past the cap straight through: the
    // 2026-11-24 web audit found ~100 on Pink Floyd, 59 on Guns N' Roses, 55 on Radiohead, all with
    // no editions held. One request per such group; real albums now arrive with their tracks.
    if (eds.length === 0 && truncated) {
      try {
        const one = await browseReleaseGroupEditions(rg.id);
        eds = one.releases;
        groupComplete = !one.truncated;
        byRg.set(rg.id, eds);
      } catch (e) {
        if (e instanceof MbUnavailableError) throw e; // MB down: let the caller back off, don't guess
        console.warn(`  [ingest] editions for ${rg.id}: ${(e as Error).message} — kept as before`);
      }
    }
    // No editions at all => nothing to ingest. Creating the group anyway leaves an EMPTY SHELL: it
    // renders on the artist page with no tracks, nothing to play and nothing to rate, and sits next
    // to the real record looking like a duplicate. Reported 2026-09-22: Ye's page showed "BULLY"
    // twice, and the second was this -- 0 editions, 0 tracks, against the real one's 13. 3,986 such
    // rows existed catalogue-wide (2,539 of them compilations).
    // Empty is only evidence of an empty shell when we actually saw the whole listing.
    // Unofficial = no Official edition AND at least one edition with a real non-Official status
    // (Bootleg, Promotion, Pseudo-Release...). An UNSET status is unknown, not unofficial: treating it
    // as unofficial flagged half of Bing Crosby's 1940s compilations (see audit-unofficial-rgs.ts),
    // and that script, which cleans up existing rows, already uses this rule.
    if (eds.length === 0) {
      if (groupComplete && heldMbids.has(rg.id)) await retireHeldGroup(db, rg.id, rg.title, 'withdrawn');
      if (!truncated) { skippedEmpty++; continue; }
      if (groupComplete) { skippedEmpty++; continue; } // per-group check: genuinely no releases
    } else if (!eds.some(e => e.status === 'Official') && eds.some(e => e.status && e.status !== 'Official')) {
      skippedUnofficial++;
      if (heldMbids.has(rg.id) && eds.some(e => e.status === 'Bootleg' || e.status === 'Pseudo-Release')) {
        await retireHeldGroup(db, rg.id, rg.title, 'bootleg');
      } else if (heldMbids.has(rg.id) && groupComplete && rg.primaryType !== 'Single' && isPromoOnly(eds)) {
        await retireHeldGroup(db, rg.id, rg.title, 'promo'); // singles kept by policy; see junk-rule.ts
      }
      continue;
    }
    // Labels ride the same browse page, so this costs nothing until a group qualifies.
    if (heldMbids.has(rg.id) && groupComplete && rg.secondaryTypes.includes('Compilation') && isNoLabel(eds)) {
      await retireHeldGroup(db, rg.id, rg.title, 'nolabel');
    }
    kept++;
    if (!heldMbids.has(rg.id)) {
      const dup = pickMbDuplicate(rg, eds, seenMb);
      if (dup && await rememberMbDuplicate(db, rg.id, dup.groupId)) {
        console.log(`  [mb-dup] "${rg.title}" is MB's duplicate of "${dup.title}" (same tracks) — not ingested`);
        skippedMbDup++; kept--; continue;
      }
    }
    // RELEASE DATE FROM OFFICIAL EDITIONS. MB's group date is its EARLIEST edition of any status, so a
    // promo pressing moves an album months early: Late Registration (2005-08-30) showed 2005-03-01 from
    // a "2005-03" Promotion edition (web audit 2026-11-24). When the earliest date comes only from
    // non-Official editions, use the earliest Official one; MB's date stays when an Official edition
    // shares it or none is dated. On a re-poll a held row is corrected only while it still carries
    // MB's date, so a hand-corrected date is never overwritten.
    const mbDate = rg.firstReleaseDate;
    const offDate = officialFirstDate(eds);
    if (offDate && mbDate && padDate(offDate)! > padDate(mbDate)!) {
      rg.firstReleaseDate = offDate;
      if (heldMbids.has(rg.id)) {
        await db.from('release_groups').update({ first_release_date: saneReleaseDate(padDate(offDate)) })
          .eq('mb_release_group_id', rg.id).eq('first_release_date', saneReleaseDate(padDate(mbDate)));
      }
    }
    const rgId = await findOrCreateReleaseGroup(db, rg, artistId, { eds, twins });
    // Existing rows were typed before 'mixtape' existed; the upsert never rewrites them. Re-type on
    // re-poll, only from the types a mixtape used to land in.
    if (mbTypeToGroupType(rg.primaryType, rg.secondaryTypes) === 'mixtape') {
      await db.from('release_groups').update({ release_group_type: 'mixtape' })
        .eq('id', rgId).in('release_group_type', ['album', 'ep', 'other']);
    }
    seenMb.push({ groupId: rgId, title: rg.title || '', date: padDate(rg.firstReleaseDate), type: mbTypeToGroupType(rg.primaryType, rg.secondaryTypes), eds });
    // Non-English tracklist language (language evidence for the genre × language
    // axis, lib/genres/language.ts). Free — the editions are already in hand. Only
    // written when non-English and changed; guarded until migration 20260928000003
    // is applied.
    const titleLang = titleLanguageMissing ? null : trackTitleLanguage(eds);
    if (titleLang) {
      const { error: tlErr } = await db.from('release_groups').update({ title_language: titleLang })
        .eq('id', rgId).or(`title_language.is.null,title_language.neq.${titleLang}`);
      if (tlErr) {
        if (/title_language/.test(tlErr.message)) {
          titleLanguageMissing = true;
          console.warn('  [title-language] release_groups.title_language missing — skipping (apply migration 20260928000003)');
        } else console.warn(`  [title-language] ${rg.id}: ${tlErr.message}`);
      }
    }
    genreInputs.push({
      releaseGroupId: rgId,
      title: rg.title,
      tags: rg.genreVotes.map((g) => ({ tag: g.name, confidence: g.count })),
    });
    // Multi-artist credits (Work Item A). Guarded: if the release_group_artists migration isn't
    // applied yet, skip silently so ingestion still succeeds.
    if (!creditsTableMissing) {
      try {
        await writeReleaseGroupCredits(db, rgId, rg.credits, mbid, artistId);
      } catch (e) {
        if (/release_group_artists/.test((e as Error).message)) {
          creditsTableMissing = true;
          console.warn('  [credits] release_group_artists missing — skipping credit writes (apply migration 20260630000001)');
        } else throw e;
      }
    }
    recCount += await ingestEditionFromPrefetched(db, rgId, rg, artistId, byRg.get(rg.id) ?? []);
  }

  // Per-source genres (GENRE_TAXONOMY.md Phase 3): every ingest AND freshness re-poll lands the
  // artist's MB genres + vote counts in release_genres(source='musicbrainz') — so re-polls
  // backfill existing albums with no extra MB calls. Best-effort: never fails the ingest.
  await writeSourceGenresBestEffort(db, 'musicbrainz', genreInputs, detail.name);

  // Schedule the next freshness re-poll from the artist's priority tier (default 'known').
  const { data: pr } = await db.from('artists').select('ingest_priority').eq('id', artistId).maybeSingle();
  // Record MusicBrainz's OWN release-group total while we have it for free. browseReleaseGroups
  // pages until offset >= release-group-count, so rgs.length is exactly that count -- unfiltered,
  // which is the point: the freshness lane compares MusicBrainz's previous answer to its current
  // one, and must not be given a number our official-edition gate has already shrunk. Writing it
  // here means every artist the drain touches gets a usable baseline immediately, instead of each
  // one having to burn a full re-poll before the cheap path can ever apply.
  await db.from('artists')
    .update({
      ingest_state: 'tracks_done',
      last_ingested_at: new Date().toISOString(),
      next_check_at: nextCheckAt(pr?.ingest_priority),
      mb_rg_count: rgs.length,
    })
    .eq('id', artistId);

  if (skippedAliased) console.log(`  [aliases] ${detail.name}: ${skippedAliased} merged group(s) not re-ingested`);
  if (skippedMbDup) console.log(`  [mb-dup] ${detail.name}: ${skippedMbDup} MusicBrainz duplicate group(s) recorded as aliases`);
  // skippedUnofficial is surfaced so the caller can log it: a silent filter is how the old
  // type-only filter hid the bootleg problem for months.
  // DELETED UPSTREAM. A group MB deleted outright drops out of the listing, so the loop above never
  // sees it again: Ye's Yeezus II, KIDS SEE GHOSTS II, CARTI YE and Thank God For Drugs were 404 in MB
  // on 2026-11-30 while we still showed them. The listing only covers album/EP/single groups, so absence
  // alone proves nothing: each candidate gets a direct lookup and only a 404 retires it (a merge answers
  // with another MBID and is left alone). Capped per re-poll to bound MB cost; the rest come next time.
  if (!coreOnly) {
    const listed = new Set(rgs.map(r => r.id));
    const missing = [...heldMbids].filter(m => !listed.has(m)).slice(0, 40);
    if (missing.length) {
      const { data: rows } = await db.from('release_groups').select('mb_release_group_id, title').in('mb_release_group_id', missing);
      for (const r of (rows ?? []) as { mb_release_group_id: string; title: string }[]) {
        await retireHeldGroup(db, r.mb_release_group_id, r.title, 'deleted');
      }
    }
  }
  return { artistId, isNew, rgCount: kept, recCount, skippedUnofficial, skippedEmpty };
}
