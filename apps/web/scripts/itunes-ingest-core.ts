/**
 * Shared iTunes-ingest core — the entity-graph writer for the post-renovation schema.
 *
 * Both ingest-itunes.ts (seed/discography/artist) and ingest-itunes-queue.ts
 * import this so the find-or-create logic for the new schema lives in ONE place:
 *
 *   artists (uuid) ──< artist_aliases        (N name variants → 1 artist)
 *           │       └─< artist_external_ids  (N source IDs → 1 artist)
 *           │
 *   release_groups ──< releases (editions) ──< release_tracks >── recordings
 *
 * The scripts stay responsible for talking to the iTunes API (rate limiting,
 * 429/403 backoff, pagination). This module only takes already-fetched plain
 * data and writes the DB graph. It keeps an in-process cache so repeated
 * artists / release groups within a single run don't re-hit the DB.
 *
 * Design decisions (2026-06-25, locked with product):
 *   - recordings: PER-RELEASE for v1. One recording row per track occurrence;
 *     the same song on a single and an album becomes two recordings. iTunes
 *     returns no ISRC, so cross-release unification is deferred to a later pass.
 *   - release_groups: editions collapse by artist + edition-suffix-stripped
 *     title (Remaster / Deluxe / Anniversary / Mono / … removed).
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { writeSourceGenresBestEffort } from '../lib/genres/sourceWriter';
import { datesCompatible, durationsMatch, editionMismatch, sameRecordEvidence } from './twin-match';

export type DB = SupabaseClient;

// ── DB handle ───────────────────────────────────────────────────────────────

export function getDB(): DB {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set');
  return createClient(url, key);
}

// ── Normalization ─────────────────────────────────────────────────────────────

// Lowercase, strip punctuation, keep letters and digits in EVERY script. Shared by every match.
//
// This used to whitelist `\w` (ASCII only) plus Hangul/Kana/CJK, which silently DELETED every other
// script instead of normalizing it — so the "key" for a title could lose most of its information:
//
//   'Береги' -> ''            'Пара ангелов' -> ''       (all Cyrillic collapsed to one empty key)
//   'P.O.E.M. Ⅲ' -> 'p o e m' == 'P.O.E.M.' -> 'p o e m'  (U+2162 dropped entirely)
//
// That is not a cosmetic issue: releaseGroupKey() is built on this and is the DEDUP KEY in
// findOrCreateReleaseGroup, so two genuinely different albums hash together and the second is filed
// as an extra EDITION of the first. Observed live on 2026-09-20 — ingesting Owen Ovadoz's
// "P.O.E.M. Ⅲ" (2021, 11 tracks) attached it to his "P.O.E.M." (2016) release group instead of
// creating its own, and the album vanished from his page. It also left 1,221 artist_aliases rows
// with alias_norm = '' (676 Cyrillic), making those artists unfindable by those names.
//
// `\p{L}\p{N}` with the u flag keeps letters/digits from all scripts, and NFKC first folds
// compatibility forms (U+2162 -> 'III', full-width -> ASCII) so they normalize rather than vanish.
// Rows written under the old key are NOT retroactively fixed — a re-ingest can now create the
// correct group alongside a previously-merged one, which an audit has to reconcile.
export function normalizeStr(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[''`'"'""]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeArtist(s: string): string {
  return normalizeStr(s).replace(/\bthe\b/g, '').replace(/\s+/g, ' ').trim();
}

// Edition-suffix stripping so "Kid A" and "Kid A (2021 Remaster)" share a group.
// Removes a trailing parenthesised/bracketed/dashed qualifier when it contains a
// known edition keyword — conservative: a plain "(Live)" or untitled paren stays.
const EDITION_KW =
  'remaster(?:ed)?|deluxe|expanded|anniversary|special edition|special|reissue|' +
  're[- ]?record(?:ed|ing)?|taylor\'?s version|mono|stereo|bonus(?: track)?(?:s)?|' +
  'edition|version|remix(?:es)?|instrumental(?:s)?';
const EDITION_PAREN_RE = new RegExp(
  `\\s*[\\(\\[][^)\\]]*\\b(?:${EDITION_KW})\\b[^)\\]]*[\\)\\]]\\s*$`,
  'i',
);
const EDITION_DASH_RE = new RegExp(`\\s*[-–—]\\s.*\\b(?:${EDITION_KW})\\b.*$`, 'i');

/* iTunes appends a FORMAT label to collection names: "Fire - Single", "Bookhead - EP". It is not
   part of the title — release_group_type already carries the format — and it reached users as
   "Fire - Single" on artist pages. 5,725 rows had it before this existed.

   DELIBERATELY NOT PART OF EDITION_KW. stripEditionSuffix answers "is this a deluxe/remaster of
   something else?", and releaseGroupKey() hashes its output, so adding Single/EP there would shift
   dedup keys across the whole catalogue and change which rows match which. A format label is a
   different question and gets a different function. */
export function stripItunesFormatSuffix(title: string): string {
  const t = (title ?? '').replace(/\s+-\s+(Single|EP)$/i, '').trim();
  return t || (title ?? '').trim();   // never return empty
}

export function stripEditionSuffix(title: string): string {
  let t = title;
  // Strip repeatedly: "Album (Deluxe) (Remastered)" → "Album".
  for (let i = 0; i < 3; i++) {
    const next = t.replace(EDITION_PAREN_RE, '');
    if (next === t) break;
    t = next;
  }
  t = t.replace(EDITION_DASH_RE, '');
  return t.trim() || title.trim(); // never return empty
}

export function releaseGroupKey(title: string): string {
  // Internal spaces are dropped, not just collapsed. normalizeStr squeezes runs of whitespace but
  // keeps one, so "3 Songs" and "3Songs" hash to different keys and the same-title dedup never
  // sees them as one release — a real pair in the catalogue (Giriboy, 2018-05-26, 3 tracks each).
  // Spacing carries no meaning in a release title across sources: iTunes and MusicBrainz disagree
  // about it constantly ("#LoveMe" / "#Love Me", "Lavatory Lovemachine" / "Lavatory Love Machine").
  return normalizeStr(stripEditionSuffix(title)).replace(/\s+/g, '');
}

// ── iTunes value mapping ──────────────────────────────────────────────────────

export function artworkUrl(url: string, size = 600): string {
  return (url ?? '').replace('100x100', `${size}x${size}`).replace('100bb', `${size}bb`);
}

const GENRE_MAP: Record<string, string> = {
  'K-Pop': 'k-pop', 'Korean Pop': 'k-pop', 'Korean': 'k-pop',
  'J-Pop': 'j-pop', 'Asian Pop': 'k-pop',
  'Hip-Hop/Rap': 'hip-hop', 'Hip Hop/Rap': 'hip-hop',
  'R&B/Soul': 'r&b', 'Electronic': 'electronic', 'Dance': 'electronic',
  'Indie Pop': 'indie', 'Alternative': 'alternative', 'Rock': 'rock',
  'Pop': 'pop', 'Classical': 'classical', 'Jazz': 'jazz',
  'Soundtrack': 'soundtrack', 'Ballad': 'ballad',
  'Singer/Songwriter': 'singer-songwriter', 'Folk': 'folk',
};

export function mapGenre(g: string): string {
  return GENRE_MAP[g] ?? (g ?? '').toLowerCase();
}

// App-level release type (display) from track count + name.
export function releaseType(trackCount: number, name: string): string {
  const n = (name ?? '').toLowerCase();
  if (trackCount <= 3) return 'Single';
  if (trackCount <= 6 || n.includes(' ep') || n.endsWith('ep')) return 'EP';
  if (n.includes('live') || n.includes('concert')) return 'Live';
  if (n.includes('best of') || n.includes('greatest hits') || n.includes('compilation')) return 'Compilation';
  return 'Album';
}

// App release type → release_groups.release_group_type enum value.
export function toGroupType(appReleaseType: string): string {
  switch (appReleaseType.toLowerCase()) {
    case 'album':        return 'album';
    case 'ep':           return 'ep';
    case 'single':       return 'single';
    case 'live':         return 'live';
    case 'compilation':  return 'compilation';
    case 'soundtrack':   return 'soundtrack';
    default:             return 'other';
  }
}

// Detects ISO 639-1 language from script. Returns null for Latin/ASCII text.
// `country` (optional): a kanji-only name (中島美嘉, 久石譲) has no kana, so on script alone it reads as
// Chinese; 694 JP artists were tagged zh that way (12-26). With country JP it is Japanese.
export function detectLanguage(s: string, country?: string | null): string | null {
  if (/[가-힣ᄀ-ᇿ]/.test(s)) return 'ko';
  if (/[぀-ゟ゠-ヿ]/.test(s)) return 'ja';
  if (/[一-鿿]/.test(s)) return country === 'JP' ? 'ja' : 'zh';
  return null;
}

export const LANGUAGE_TO_STORE: Record<string, string> = { ko: 'KR', ja: 'JP', zh: 'TW' };

/**
 * THE KR STOREFRONT IS DEAD, AND IT FAILS QUIETLY (measured 2026-09-22).
 *
 * `itunes.apple.com/search?...&country=KR` returns HTTP 200 with resultCount 0 for EVERY term,
 * including ones that obviously exist -- "BTS" returns 0 on KR while returning 5 on US, GB, JP, TW,
 * DE and BR. It is not rate limiting (a 429/403 would be visible) and not our query shape; the
 * Korean storefront simply does not answer this IP. Since 200-with-no-results is indistinguishable
 * from "iTunes has never heard of them", every KR-targeted lookup silently degrades to a false
 * negative rather than a retryable error.
 *
 * DROPPING THE COUNTRY PARAM IS NOT A FIX FOR A KOREAN TERM. The default (US) storefront does not
 * index Hangul queries, and instead of returning nothing it returns a CONSTANT six-row set of
 * unrelated Latin-American and Chinese artists -- byte-identical for "잔나비", "아이유" and "씨잼",
 * on both entity=album and entity=musicArtist. So a Hangul query against any non-KR store yields
 * confident-looking wrong answers. That is strictly more dangerous than an empty result, and it is
 * why `isUsableItunesResult` exists: name-equality guards have caught it so far (the kr-scene sweep
 * matched 0 of 2,020 rows to the sextet), but nothing should rely on a guard it never declared.
 *
 * Romanized names still work on the default store, which is why Korean artists resolve at all --
 * the sweep corroborates Hangul-named artists at 73% versus 76% for Latin-named ones, via their
 * Latin name. So: query Korean artists by their ROMANIZED name with no country param, and treat a
 * Hangul-term iTunes lookup as unavailable rather than as evidence of absence.
 */
export const ITUNES_DEAD_STORES = new Set(['KR']);

const ITUNES_HANGUL_DECOY_ARTIST_IDS = new Set([
  1818422529, 1816932852, 1574741285, 1818581102, 1825694116, 1439383709,
]);

/**
 * False when an iTunes result must not be believed: either the row is one of the fixed decoys the
 * US store returns for Hangul input, or a Hangul term was sent to a store that cannot index it.
 * Callers should treat false as "no answer" (retryable / unknown), never as "no such release".
 */
export function isUsableItunesResult(
  term: string,
  store: string | null,
  row?: { artistId?: number | null } | null,
): boolean {
  if (row?.artistId != null && ITUNES_HANGUL_DECOY_ARTIST_IDS.has(row.artistId)) return false;
  const hangul = /[가-힣ᄀ-ᇿ]/.test(term);
  if (!hangul) return true;
  // A Hangul term is only meaningful on the Korean storefront, and that storefront is dead -- so
  // today this is always false. It is written as two steps rather than `return false` so that if KR
  // comes back, removing it from ITUNES_DEAD_STORES is the only change needed.
  if (store !== 'KR') return false;
  return !ITUNES_DEAD_STORES.has(store);
}

// Collaboration / featured-credit detection — these are Last.fm collab nodes,
// not standalone artist entities, and should not become their own artist rows.
const LEGIT_COMPOUND_ACTS = new Set([
  'hall & oates', 'simon & garfunkel', 'sly & the family stone',
  'earth, wind & fire', 'crosby, stills, nash & young', 'crosby, stills & nash',
  'toots & the maytals', 'all natural lemon & lime flavors',
  'eric b. & rakim', 'pete rock & c.l. smooth',
  'above & beyond', 'pig&dan',
  'ampers&one', '15&', 'gd & top', 'h&d',
  'irene & seulgi', 'red velvet – irene & seulgi', 'red velvet - irene & seulgi',
  'moonbin & sanha', 'super junior-d&e', 'jinjin & rocky',
  'longguo & shihyun', 'soohyun & hoon',
  'kiha & the faces', 'shin jung hyun & yup juns',
  'richard & linda thompson',
]);

export function isCollaborationArtist(name: string): boolean {
  if (LEGIT_COMPOUND_ACTS.has(name.toLowerCase())) return false;
  if (/\bfeat\.?\b|\bft\.?\b|\bfeaturing\b/i.test(name)) return true;
  if (/&/.test(name)) return true;
  if (/\s\+\s/.test(name)) return true;
  return false;
}

// ── Concurrency: per-key async mutex ──────────────────────────────────────────
// Serializes operations that share a key (e.g. find-or-create for the same artist
// or release group) so concurrent workers can't double-create or race the
// canonical-edition read-modify-write. Distinct keys still run in parallel.
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn, fn); // run fn after prev settles (success or fail)
    // Keep the chain alive but swallow errors on the stored tail so one failure
    // doesn't reject every future waiter on this key.
    this.tails.set(key, result.then(() => {}, () => {}));
    return result;
  }
}

// ── Ingest context (per-run caches) ───────────────────────────────────────────

export interface IngestOptions {
  dryRun: boolean;
  withTracks: boolean;
  skipSingles: boolean;
  /** Tracks-off runs: lets ingestEdition fetch a tracklist just to rule out a duplicate (see
   *  foldIntoDurationTwin). Not stored. Callers pass itunes-client's fetchAlbumTracks. */
  fetchTracksForTwinCheck?: (collectionId: number) => Promise<{ title: string; durationMs: number | null }[]>;
}

interface GroupCacheEntry {
  id: string;
  canonicalReleaseId: string | null;
  canonicalDate: string | null; // YYYY-MM-DD of the current canonical edition
  /** Created by THIS run and still empty: ingestEdition may fold it into a duration twin. */
  fresh?: { primaryArtistId: string; title: string; type: string };
}

export interface IngestContext {
  db: DB;
  opts: IngestOptions;
  mutex: KeyedMutex;                    // serializes same-key find-or-create under concurrency
  artistByItunes: Map<number, string>; // iTunes artistId → artist uuid
  artistByAlias: Map<string, string>;  // normalized alias → artist uuid
  groupByKey: Map<string, GroupCacheEntry>; // `${artistId}::${groupKey}::${type}` → group
}

export function createIngestContext(db: DB, opts: IngestOptions): IngestContext {
  return {
    db,
    opts,
    mutex: new KeyedMutex(),
    artistByItunes: new Map(),
    artistByAlias: new Map(),
    groupByKey: new Map(),
  };
}

// ── Inputs ────────────────────────────────────────────────────────────────────

export interface AlbumInput {
  collectionId: number;
  artistId: number;        // iTunes artist id of the album's primary artist
  artistName: string;
  collectionName: string;
  releaseDate?: string;    // ISO 8601
  primaryGenreName?: string;
  trackCount?: number;
  artworkUrl100?: string;
  country?: string;        // iTunes store country, e.g. "USA"
}

export interface TrackInput {
  position: number;
  title: string;
  durationMs: number | null;
  artists: string;
}

export interface NativeNames {
  titleNative: string;
  artistNative: string;
  nativeLanguage: string;
}

// ── Artists ─────────────────────────────────────────────────────────────────

/**
 * Resolve the artist uuid for an iTunes (artistId, name), creating the artist +
 * its aliases + external id if absent. Resolution order:
 *   1. in-run cache by iTunes id
 *   2. artist_external_ids (source='itunes', external_id=artistId)
 *   3. artist_aliases (exact alias = name OR nativeName)  ← cross-source merge
 *   4. create new artist
 * The UNIQUE(alias) invariant means an existing alias always wins (collapses
 * variants onto one entity), which is the intended renovation behavior.
 */
type ArtistArgs = { itunesArtistId: number; name: string; nativeName?: string | null; lang?: string | null; country?: string | null };

export async function findOrCreateArtist(ctx: IngestContext, args: ArtistArgs): Promise<string> {
  // Fast path outside the lock.
  const cached = ctx.artistByItunes.get(args.itunesArtistId);
  if (cached) return cached;
  // Serialize same-artist resolution so concurrent workers don't double-create.
  return ctx.mutex.run(`a:${args.itunesArtistId}`, () => createArtist(ctx, args));
}

async function createArtist(ctx: IngestContext, args: ArtistArgs): Promise<string> {
  const { db, opts } = ctx;
  const { itunesArtistId, name } = args;
  const nativeName = args.nativeName || null;
  const lang = args.lang || (nativeName ? detectLanguage(nativeName) : null);

  // 1. re-check cache inside the lock (another worker may have just created it)
  const again = ctx.artistByItunes.get(itunesArtistId);
  if (again) return again;

  // 2. external id
  {
    const { data } = await db
      .from('artist_external_ids')
      .select('artist_id')
      .eq('source', 'itunes')
      .eq('external_id', String(itunesArtistId))
      .maybeSingle();
    if (data?.artist_id) {
      ctx.artistByItunes.set(itunesArtistId, data.artist_id);
      return data.artist_id;
    }
  }

  // 3. alias (name first, then native)
  const aliasCandidates = [name, nativeName].filter(Boolean) as string[];
  let artistId: string | null = null;
  for (const alias of aliasCandidates) {
    const cachedAlias = ctx.artistByAlias.get(normalizeStr(alias));
    if (cachedAlias) { artistId = cachedAlias; break; }
    const { data } = await db
      .from('artist_aliases')
      .select('artist_id')
      .eq('alias', alias)
      .maybeSingle();
    if (data?.artist_id) { artistId = data.artist_id; break; }
  }

  // 4. create
  if (!artistId) {
    artistId = randomUUID();
    if (!opts.dryRun) {
      const { error } = await db.from('artists').insert({
        id:               artistId,
        /* INVARIANT: name_native holds the Korean form whenever we know it. When the artist's
           PRIMARY name is already Hangul and no separate native name was derived, the Korean form
           is the name itself -- leaving this null claims we do not know it. 검정치마 was stored
           that way (name '검정치마', name_native null), which made it invisible to every lookup
           keyed on name_native and to backfill-native-names-from-aliases.ts, whose whole guard is
           "the stored name is NOT Hangul". 279 KR artists were in that state. Display is
           unaffected either way: displayName() picks one of the two, never both. */
        name,
        name_native:      nativeName ?? (/[가-힣]/.test(name) ? name : null),
        native_language:  lang,
        country:          args.country ?? null,
        ingest_priority:  'known',
        itunes_artist_id: itunesArtistId, // legacy column kept; external_ids is source of truth
        last_ingested_at: new Date().toISOString(),
        cached_at:        new Date().toISOString(),
      });
      if (error) throw new Error(`artist insert "${name}": ${error.message}`);
    }
  }

  // Ensure aliases exist (idempotent; UNIQUE(alias) — ignore conflicts).
  if (!opts.dryRun) {
    const aliasRows = aliasCandidates.map(alias => ({
      artist_id: artistId,
      alias,
      locale: detectLanguage(alias) ?? (alias === nativeName ? lang : null),
    }));
    if (aliasRows.length > 0) {
      await db.from('artist_aliases').upsert(aliasRows, { onConflict: 'alias', ignoreDuplicates: true });
    }
    // Link the iTunes external id (PK source+external_id — ignore if present).
    await db.from('artist_external_ids').upsert(
      { source: 'itunes', external_id: String(itunesArtistId), artist_id: artistId },
      { onConflict: 'source,external_id', ignoreDuplicates: true },
    );
  }

  ctx.artistByItunes.set(itunesArtistId, artistId);
  for (const alias of aliasCandidates) ctx.artistByAlias.set(normalizeStr(alias), artistId);
  return artistId;
}

// ── Release groups ────────────────────────────────────────────────────────────

/**
 * Resolve the release_group uuid for (primary artist, edition-stripped title,
 * group type), creating it if absent. Matching is done in code on the
 * edition-stripped normalized title since the column isn't normalized in SQL.
 */
type ReleaseGroupArgs = {
  primaryArtistId: string;
  artistDisplay: string;
  title: string;
  appReleaseType: string;
  firstReleaseDate: string | null;
  coverUrl: string | null;
  genre: string | null;
};

export async function findOrCreateReleaseGroup(ctx: IngestContext, args: ReleaseGroupArgs): Promise<GroupCacheEntry> {
  /* Strip iTunes' format label at the single point every caller funnels through, BEFORE the group
     key is computed. Doing it here rather than at each call site also prevents the duplicate from
     being created at all: "Fire - Single" keyed to "firesingle" and never matched the existing
     "Fire" group, so iTunes minted a second release group for the same record. It now keys to
     "fire" and adopts the existing row. */
  args = { ...args, title: stripItunesFormatSuffix(args.title) };
  const groupType = toGroupType(args.appReleaseType);
  const key = `${args.primaryArtistId}::${releaseGroupKey(args.title)}::${groupType}`;
  const cached = ctx.groupByKey.get(key);
  if (cached) return cached;
  // Serialize same-group resolution (and its canonical bookkeeping) across workers.
  return ctx.mutex.run(`g:${key}`, () => loadOrCreateGroup(ctx, args, groupType, key));
}

async function loadOrCreateGroup(
  ctx: IngestContext,
  args: ReleaseGroupArgs,
  groupType: string,
  key: string,
): Promise<GroupCacheEntry> {
  const { db, opts } = ctx;
  const again = ctx.groupByKey.get(key);
  if (again) return again;

  // DB: fetch this artist's groups of this type, match on stripped key in code.
  const { data: rows } = await db
    .from('release_groups')
    .select('id, title, first_release_date')
    .eq('primary_artist_id', args.primaryArtistId)
    .eq('release_group_type', groupType);

  const wantKey = releaseGroupKey(args.title);
  const match = (rows ?? []).find(r => releaseGroupKey(r.title) === wantKey);

  if (match) {
    /* THE GROUP MUST NOT INHERIT AN EDITION'S IDENTITY. Editions collapse onto one group by design -
       releaseGroupKey strips "(Deluxe)", "(Remastered)", "(Instrumental)" and the rest - but whichever
       edition happened to be ingested FIRST used to set the group's title and date and keep them.
       B-Free's "FREE THE MANE 3 (Instrumental)" arrived before the album itself, so the real
       2025-10-03 release was filed under the instrumental's name and 2026-02-17 date and was
       effectively invisible. Four more groups across the catalogue had the same defect.

       A group is named for the work, so: prefer a BASE title over an edition title, and always keep
       the EARLIEST date. Both are narrowing corrections - the title only moves from an edition form to
       a plain one, never the reverse, and the date only moves backwards - so a later edition can never
       overwrite good data with its own. */
    const patch: Record<string, string> = {};
    const incomingIsBase = stripEditionSuffix(args.title) === args.title;
    const storedIsEdition = stripEditionSuffix(match.title) !== match.title;
    if (incomingIsBase && storedIsEdition) patch.title = args.title;
    const incomingDate = saneReleaseDate(args.firstReleaseDate);
    if (incomingDate && (!match.first_release_date || incomingDate < match.first_release_date)) {
      patch.first_release_date = incomingDate;
    }
    if (Object.keys(patch).length && !opts.dryRun) {
      const { error } = await db.from('release_groups').update(patch).eq('id', match.id);
      if (error) throw new Error(`release_group correct "${match.title}": ${error.message}`);
    }

    // Load the existing canonical edition so cross-run canonical logic is correct.
    const { data: canon } = await db
      .from('releases')
      .select('id, release_date')
      .eq('release_group_id', match.id)
      .eq('is_canonical', true)
      .maybeSingle();
    const entry: GroupCacheEntry = {
      id: match.id,
      canonicalReleaseId: canon?.id ?? null,
      canonicalDate: canon?.release_date ?? null,
    };
    ctx.groupByKey.set(key, entry);
    return entry;
  }

  // Create.
  const id = randomUUID();
  if (!opts.dryRun) {
    const { error } = await db.from('release_groups').insert({
      id,
      primary_artist_id:  args.primaryArtistId,
      artist_display:     args.artistDisplay,
      title:              args.title,
      release_group_type: groupType,
      first_release_date: saneReleaseDate(args.firstReleaseDate),
      cover_url:          args.coverUrl,
      genres:             args.genre ? [args.genre] : null,
    });
    if (error) throw new Error(`release_group insert "${args.title}": ${error.message}`);
    await writeJointCredits(db, id, args.primaryArtistId, args.artistDisplay)
      .catch(e => console.warn(`  [credits] ${args.title}: ${e instanceof Error ? e.message : e}`)); // never fails an ingest
  }
  const entry: GroupCacheEntry = {
    id, canonicalReleaseId: null, canonicalDate: null,
    fresh: { primaryArtistId: args.primaryArtistId, title: args.title, type: groupType },
  };
  ctx.groupByKey.set(key, entry);
  return entry;
}

/* JOINT CREDITS FOR APPLE-SOURCED GROUPS. Credits (release_group_artists) were only ever written from
   MusicBrainz's artist-credit, so an Apple release credited "SUPERBEE & UNEDUCATED KID" was linked to
   SUPERBEE alone and never showed on Uneducated Kid's page (2026-11-30), against the 2026-11-24 rule
   that collaborations show on every credited artist. Apple gives only the display string, so this is
   deliberately narrow (missing > wrong):
     - split at top level only (",", "&", "×", "and"); a "feat." part is a feature, not a credit;
     - one part must be the primary artist itself, so "Simon & Garfunkel" (one act) is never split;
     - every other part must match exactly ONE artist we already hold with releases, by name or alias;
       an ambiguous or unknown name is skipped (no stub artists: they were the shadow-artist problem).
   Position 0 is the primary. Idempotent (PK release_group_id, position). */
export async function writeJointCredits(db: DB, groupId: string, primaryArtistId: string, display: string | null): Promise<number> {
  if (!display || !/\s*(?:,|&|×|\band\b)\s*/i.test(display)) return 0;
  const head = display.split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/i)[0];
  const parts = head.split(/\s*(?:,|&|×|\band\b)\s*/i).map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return 0;
  const { data: prim } = await db.from('artists').select('id, name, name_native').eq('id', primaryArtistId).maybeSingle();
  if (!prim) return 0;
  const { data: primAliases } = await db.from('artist_aliases').select('alias_norm').eq('artist_id', primaryArtistId);
  const primKeys = new Set([prim.name, prim.name_native].filter(Boolean).map((n: string) => normalizeStr(n))
    .concat((primAliases ?? []).map((x: any) => x.alias_norm)));
  if (!parts.some(p => primKeys.has(normalizeStr(p)))) return 0;
  const primPart = parts.find(p => primKeys.has(normalizeStr(p)))!;
  const rows = [{ release_group_id: groupId, artist_id: primaryArtistId, position: 0, credited_as: primPart }];
  for (const part of parts) {
    const k = normalizeStr(part);
    if (primKeys.has(k)) continue;
    const ids = new Set<string>();
    const { data: byName } = await db.from('artists').select('id').ilike('name', part.replace(/[%_]/g, ''));
    for (const r of byName ?? []) ids.add((r as any).id);
    const { data: byAlias } = await db.from('artist_aliases').select('artist_id').eq('alias_norm', k);
    for (const r of byAlias ?? []) ids.add((r as any).artist_id);
    ids.delete(primaryArtistId);
    if (!ids.size) continue;
    const { data: withRel } = await db.rpc('artists_with_releases', { p_ids: [...ids] });
    const real = (withRel ?? []).map((r: any) => r.artist_id as string);
    if (real.length !== 1) continue; // unknown or ambiguous: skip
    if (!rows.some(r => r.artist_id === real[0])) rows.push({ release_group_id: groupId, artist_id: real[0], position: rows.length, credited_as: part });
  }
  if (rows.length < 2) return 0;
  const { error } = await db.from('release_group_artists').upsert(rows, { onConflict: 'release_group_id,position', ignoreDuplicates: true });
  if (error) throw new Error(error.message);
  return rows.length - 1;
}

/* THE SAME RECORD UNDER ANOTHER NAME. The title-key match above can't see a group MusicBrainz holds
   under its Korean title while Apple calls it something else: 꿈의 팝송 / "Pop Song of the Dream",
   성인식 / "Sexual Perceptions". Every such pair became a duplicate; 1,775 were merged on 2026-11-24.
   Track durations are the language-independent evidence (twin-match.ts), and they only exist once
   the tracks are fetched, so this runs in ingestEdition, not in loadOrCreateGroup.

   Returns the one existing group of this artist (any source) that is the same record, or null:
   compatible date, same track count, durations agreeing both ways, no edition word on one side only,
   not a compilation, and a UNIQUE hit. Missing > wrong: anything else means "insert as before".
   Exported for deezer-gapfill.ts, which runs it BEFORE inserting (selfId = a uuid matching nothing). */
export async function findDurationTwin(
  db: DB, artistId: string, selfId: string, title: string, type: string, date: string | null,
  durations: (number | null)[], trackTitles: string[],
): Promise<{ id: string; title: string } | null> {
  if (!date || type === 'compilation' || durations.length === 0) return null;
  const { data, error } = await db.from('release_groups')
    .select('id, title, release_group_type, first_release_date, releases(total_tracks, release_tracks(position, recordings(duration_ms, title)))')
    .eq('primary_artist_id', artistId).neq('id', selfId).neq('release_group_type', 'compilation');
  if (error) { console.warn(`  [twin] lookup failed: ${error.message}`); return null; } // never fails an ingest
  const hits = (data ?? []).filter((g: any) => {
    if (!datesCompatible(g.first_release_date, date) || editionMismatch(g.title, title)) return false;
    return (g.releases ?? []).some((r: any) => {
      const tr = [...(r.release_tracks ?? [])].sort((a: any, b: any) => a.position - b.position);
      // Durations, then evidence it's the same recording and not another-language version (twin-match.ts).
      return durationsMatch(tr.map((t: any) => t.recordings?.duration_ms ?? null), durations)
        && sameRecordEvidence(title, g.title, trackTitles, tr.map((t: any) => t.recordings?.title ?? ''), date, g.first_release_date);
    });
  });
  return hits.length === 1 ? { id: hits[0].id, title: hits[0].title } : null;
}

/** Cheap pre-check before fetching tracks: any other group of this artist with a compatible date and
 *  this track count? Most new releases have none, so a tracks-off drain stays fast. */
async function hasPlausibleTwin(db: DB, artistId: string, selfId: string, date: string | null, trackCount: number): Promise<boolean> {
  if (!date || trackCount <= 0) return false;
  const { data } = await db.from('release_groups').select('id, first_release_date, releases!inner(total_tracks)')
    .eq('primary_artist_id', artistId).neq('id', selfId).eq('releases.total_tracks', trackCount);
  return (data ?? []).some((g: any) => datesCompatible(g.first_release_date, date));
}

/**
 * Shared by the iTunes and Spotify writers. `group` was created by this run and has no edition yet
 * (`fresh` set): if findDurationTwin finds the same record under another title, delete the empty new
 * group and repoint `group` to the twin, so the caller's edition, the cache and later provenance
 * updates all land on the existing row. Decided once per group; never fails an ingest.
 */
export async function foldIntoDurationTwin(
  db: DB,
  group: { id: string; canonicalReleaseId: string | null; canonicalDate: string | null; fresh?: { primaryArtistId: string; title: string; type: string } },
  date: string | null,
  tracks: { title: string; durationMs: number | null }[],
): Promise<void> {
  if (!group.fresh || !tracks.length) return;
  const f = group.fresh;
  group.fresh = undefined;
  const twin = await findDurationTwin(db, f.primaryArtistId, group.id, f.title, f.type, date,
    tracks.map(t => t.durationMs), tracks.map(t => t.title));
  if (!twin) return;
  const { count } = await db.from('releases').select('id', { count: 'exact', head: true }).eq('release_group_id', group.id);
  if (count) return; // something already filed an edition here; leave it to the dedup lane
  await db.from('release_groups').delete().eq('id', group.id);
  const { data: canon } = await db.from('releases').select('id, release_date')
    .eq('release_group_id', twin.id).eq('is_canonical', true).maybeSingle();
  console.log(`  [twin] "${f.title}" is "${twin.title}" (same tracks) — filed as an edition, no duplicate`);
  group.id = twin.id;
  group.canonicalReleaseId = canon?.id ?? null;
  group.canonicalDate = canon?.release_date ?? null;
}

// ── Editions (releases) + recordings + release_tracks ──────────────────────────

export type IngestResult = 'inserted' | 'skipped';

/**
 * Insert one edition (releases row) under its release_group, maintaining the
 * single canonical edition (earliest release date wins), then create per-release
 * recordings + release_tracks from the supplied tracklist.
 *
 * Idempotent across runs: an existing releases row with the same itunes_id is
 * skipped, so re-running the ingest never duplicates editions.
 */
export async function ingestEdition(
  ctx: IngestContext,
  args: {
    album: AlbumInput;
    primaryArtistId: string;
    group: GroupCacheEntry;
    native?: NativeNames | null;
    tracks: TrackInput[]; // [] when --with-tracks is off
  },
): Promise<IngestResult> {
  const { db, opts } = ctx;
  const { album, group } = args;

  // Strip iTunes' format label once, here, so every downstream write sees the real title.
  const albumTitle = stripItunesFormatSuffix(album.collectionName);
  const rtype = releaseType(album.trackCount ?? 0, album.collectionName);
  if (opts.skipSingles && rtype === 'Single') return 'skipped';
  if (opts.dryRun) return 'inserted';

  // Serialize per-group so the canonical read-modify-write is race-free under concurrency.
  return ctx.mutex.run(`g:${group.id}`, async (): Promise<IngestResult> => {
    const cover = artworkUrl(album.artworkUrl100 ?? '') || null;
    const genre = mapGenre(album.primaryGenreName ?? '') || null;
    const date  = album.releaseDate?.slice(0, 10) ?? null;
    const native = args.native ?? null;

    // A group this run just created, about to get its first edition: fold it into an existing twin
    // if the artist already holds the same record under another title. With tracks off (fast bulk
    // drains), tracks are fetched for the check only, and only when a plausible twin exists.
    let checkTracks: { title: string; durationMs: number | null }[] = args.tracks;
    if (group.fresh && !checkTracks.length && opts.fetchTracksForTwinCheck
        && await hasPlausibleTwin(db, group.fresh.primaryArtistId, group.id, date, album.trackCount ?? 0)) {
      checkTracks = await opts.fetchTracksForTwinCheck(album.collectionId);
    }
    await foldIntoDurationTwin(db, group, date, checkTracks);

    // Canonical: wins if the group has no canonical yet, or this edition is dated earlier.
    const isCanonical =
      group.canonicalDate === null ||
      (date !== null && date < group.canonicalDate);

    const releaseId = randomUUID();
    // Idempotent + race-safe: UNIQUE(itunes_id) arbitrates duplicates, so a 23505
    // means this collection already exists → skip (no pre-SELECT round-trip needed).
    const { error } = await db.from('releases').insert({
      id:               releaseId,
      release_group_id: group.id,
      is_canonical:     isCanonical,
      region:           album.country ?? null,
      itunes_id:        album.collectionId,
      title:            albumTitle,
      artist:           album.artistName,
      title_native:     native?.titleNative ?? null,
      artist_native:    native?.artistNative ?? null,
      native_language:  native?.nativeLanguage ?? null,
      release_date:     date,
      release_type:     rtype,
      cover_url:        cover,
      cover_source:     cover ? 'itunes' : null,
      genres:           genre,
      canonical_source: 'itunes',
      total_tracks:     album.trackCount ?? null,
      tracklist:        args.tracks.length > 0 ? args.tracks : null, // kept for display continuity
      cached_at:        new Date().toISOString(),
    });
    if (error) {
      if ((error as { code?: string }).code === '23505') return 'skipped'; // dup itunes_id → already ingested
      throw new Error(`release insert "${album.collectionName}": ${error.message}`);
    }

    // Maintain the single canonical edition.
    if (isCanonical) {
      if (group.canonicalReleaseId && group.canonicalReleaseId !== releaseId) {
        await db.from('releases').update({ is_canonical: false }).eq('id', group.canonicalReleaseId);
      }
      group.canonicalReleaseId = releaseId;
      group.canonicalDate = date;
      // Per-source genre (GENRE_TAXONOMY.md Phase 3): the group's iTunes genre is its
      // CANONICAL edition's primaryGenreName, so editions can't flip-flop it. Best-effort.
      await writeSourceGenresBestEffort(
        db, 'itunes',
        [{ releaseGroupId: group.id, title: album.collectionName, tags: genre ? [{ tag: genre }] : [] }],
        album.collectionName,
      );
    }

    // Per-release recordings + release_tracks (v1: no cross-release unification).
    // Empty in the bulk drain (lazy track hydration); populated by the seed / --with-tracks.
    if (args.tracks.length > 0) {
      const recordingRows = args.tracks.map(t => ({
        id:                randomUUID(),
        primary_artist_id: args.primaryArtistId,
        artist_display:    t.artists || album.artistName,
        title:             t.title,
        isrc:              null as string | null,
        duration_ms:       t.durationMs,
      }));
      const { error: recErr } = await db.from('recordings').insert(recordingRows);
      if (recErr) throw new Error(`recordings insert "${album.collectionName}": ${recErr.message}`);

      const trackRows = args.tracks.map((t, i) => ({
        release_id:   releaseId,
        recording_id: recordingRows[i].id,
        position:     t.position,
        disc_number:  1, // tracklist positions are already flattened across discs
      }));
      const { error: rtErr } = await db.from('release_tracks').insert(trackRows);
      if (rtErr) throw new Error(`release_tracks insert "${album.collectionName}": ${rtErr.message}`);
    }

    return 'inserted';
  });
}

// A release date far in the future is never real data. MusicBrainz legitimately carries
// announced releases, but it also carries typos and year-only placeholders that land
// decades out — a Dolly Parton single dated 2045-08-18, a title of "[unknown]". Those rows
// then lead every newest-first surface forever, because all of them order by
// first_release_date DESC and nothing bounded the top end.
//
// The date is dropped to null rather than the row being rejected: the album is usually
// real and only its date is junk (Big Thief's "Horsepower" carries MB's year-only
// 2027-01-01 convention, not a claim about January 1st). Nulling composes with the
// existing `nullsFirst: false` orderings, so such a row sorts last instead of first.
// Announced releases inside the horizon are kept — they are real and worth showing.
export const FUTURE_DATE_HORIZON_MONTHS = 18;

export function saneReleaseDate(d: string | null | undefined): string | null {
  if (!d) return null;
  const t = Date.parse(d);
  if (Number.isNaN(t)) return null;
  const horizon = new Date();
  horizon.setMonth(horizon.getMonth() + FUTURE_DATE_HORIZON_MONTHS);
  return t > horizon.getTime() ? null : d;
}
