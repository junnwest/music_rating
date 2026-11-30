/**
 * Reusable iTunes Search API client for the GAPFILL lane (mb-gapfill.ts).
 *
 * Distilled from backfill-tracklists.ts (region/store rotation + 403 handling) but with
 * one critical difference for use inside the long-running pipeline: the circuit breaker
 * is NON-FATAL. On a sustained IP-level block it THROWS `ItunesBlockedError` instead of
 * calling process.exit() — so the GAPFILL lane can back off for hours while INGEST /
 * EMBEDDINGS / DISCOVER keep running. (backfill-tracklists is a standalone script and is
 * intentionally left untouched.)
 */

import { releaseGroupKey } from './itunes-ingest-core';

const ITUNES_BASE = 'https://itunes.apple.com';
const ITUNES_DELAY = 800; // base; jitter added per request
const ABORT_AFTER_403 = 15;

export class ItunesBlockedError extends Error {
  constructor(n: number) { super(`iTunes IP-block: ${n} requests blocked in a row`); this.name = 'ItunesBlockedError'; }
}

// iTunes collection IDs are global, but song lookups need the album to exist in the
// queried store. Bias the most-likely stores by native language, then a LEAN fallback
// (a wide sweep trips the IP block — see backfill-tracklists.ts for the history).
const LANG_TO_STORES: Record<string, string[]> = {
  ko: ['KR'], ja: ['JP'], zh: ['TW', 'HK'], hi: ['IN'], th: ['TH'], vi: ['VN'], id: ['ID'],
};
const FALLBACK_STORES = ['GB', 'JP', 'KR', 'DE', 'BR'];
export function orderedStores(nativeLang: string | null): string[] {
  const front = nativeLang ? (LANG_TO_STORES[nativeLang] ?? []) : [];
  const seen = new Set<string>(['US']);
  const out: string[] = [];
  for (const s of [...front, ...FALLBACK_STORES]) if (!seen.has(s)) { seen.add(s); out.push(s); }
  return out;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

let consecutive403 = 0;
export function itunesBlocked(): boolean { return consecutive403 >= ABORT_AFTER_403; }
export function resetBlock(): void { consecutive403 = 0; }

async function itunesGet(url: string, attempt = 0): Promise<any> {
  await sleep(ITUNES_DELAY + Math.floor(Math.random() * 500));
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'sillajuku-gapfill/1.0' } });
    if (res.status === 429 || res.status === 403) {
      if (attempt < 3) { await sleep(Math.min(60_000, 10_000 * 2 ** attempt)); return itunesGet(url, attempt + 1); }
      consecutive403++;
      if (consecutive403 >= ABORT_AFTER_403) throw new ItunesBlockedError(consecutive403);
      return null;
    }
    if (!res.ok) return null;
    consecutive403 = 0; // a real response clears the block counter
    return await res.json();
  } catch (e) {
    if (e instanceof ItunesBlockedError) throw e;
    return null;
  }
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[''`'"'""]/g, '').replace(/[^\w\s가-힣぀-ゟ゠-ヿ一-鿿]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export interface ItunesAlbum {
  collectionId: number; collectionName: string; artistName: string; artistId: number;
  artworkUrl100?: string; primaryGenreName?: string; releaseDate?: string; trackCount?: number; country?: string;
}
export interface ItunesTrack { position: number; title: string; durationMs: number | null; artists: string }

// Match key: releaseGroupKey strips deluxe/remaster/etc., but iTunes K-pop names also
// carry release-TYPE suffixes the MB title doesn't ("MY WORLD - The 3rd Mini Album - EP",
// "Armageddon - The 1st Album", "LEMONADE - Single") — strip those too so they match.
export function albumKey(title: string): string {
  const stripped = (title ?? '')
    .replace(/\s*[-–—]\s*the\s+\d+(st|nd|rd|th)\s+(full[- ]?length\s+|mini\s+|single\s+)?(album|ep|mixtape|lp)\b.*$/i, '')
    .replace(/\s*[-–—]\s*(ep|single|lp|mixtape|mini album|album)\s*$/i, '');
  return releaseGroupKey(stripped);
}

// A GENERIC title (a short/common word — exactly the shape of many real album titles:
// "0%", "DRIP", "SIMPLE") can exact-match a totally unrelated artist's album of the same
// name. The old second-tier fallback matched on title ALONE with zero artist check, and
// that's exactly what happened live: $NOT (a real MB-verified rapper)'s seed title
// collided with an unrelated stock-instrumental-covers catalog's identically-titled
// album, and 28 of ITS releases got attached to OUR $NOT with no verification at all.
// Loose-but-nonzero artist check: same first token, or one name contains the other —
// still forgiving of romanization/format differences (the reason a loose tier exists at
// all) without accepting an artist match with NO resemblance whatsoever.
function artistLooseMatch(a: string, b: string): boolean {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const fa = na.split(' ')[0], fb = nb.split(' ')[0];
  return !!fa && fa === fb;
}

function pickAlbum(results: any[], title: string, artist: string): ItunesAlbum | null {
  const nt = albumKey(title), na = norm(artist);
  const cols = results.filter(r => r.wrapperType === 'collection' || r.collectionId);
  const hit =
    cols.find(r => albumKey(r.collectionName ?? '') === nt && norm(r.artistName ?? '') === na) ??
    cols.find(r => albumKey(r.collectionName ?? '') === nt && artistLooseMatch(r.artistName ?? '', artist)) ??
    null;
  return hit ? (hit as ItunesAlbum) : null;
}

/** Find the best-matching album for (title, artist), trying US then the store rotation. */
export async function searchAlbum(title: string, artist: string, nativeLang: string | null, maxStores = Infinity): Promise<ItunesAlbum | null> {
  const term = encodeURIComponent(`${title} ${artist}`);
  // maxStores: the RECENCY lane caps this (store-agnostic + the native store) — each throttled URL can
  // cost ~70s in retries, and a full 6-store rotation over several seeds stalled one artist for 10 min.
  for (const store of [null, ...orderedStores(nativeLang)].slice(0, maxStores)) {
    const c = store ? `&country=${store}` : '';
    const data = await itunesGet(`${ITUNES_BASE}/search?term=${term}&entity=album&limit=5${c}`);
    const hit = data && pickAlbum(data.results ?? [], title, artist);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve an artist by name → iTunes artistId (exact-name match preferred).
 *
 * `artistLinkUrl` is returned because it carries the romanization Apple publishes for the act
 * ("와비사비룸" → /artist/wavisabiroom/964403996). That slug is the only authoritative Hangul→Latin
 * mapping we get for free: Revised Romanization yields "wabisabirum", which does not match the
 * label's own "Wavisabiroom", and guessing the difference is what fuzzy matching would do.
 */
export async function searchArtist(name: string): Promise<{ artistId: number; artistName: string; artistLinkUrl: string | null } | null> {
  const data = await itunesGet(`${ITUNES_BASE}/search?term=${encodeURIComponent(name)}&entity=musicArtist&limit=5`);
  const results: any[] = data?.results ?? [];
  const nn = norm(name);
  const best = results.find(r => r.wrapperType === 'artist' && norm(r.artistName ?? '') === nn)
    ?? results.find(r => r.wrapperType === 'artist');
  return best ? { artistId: best.artistId, artistName: best.artistName, artistLinkUrl: best.artistLinkUrl ?? null } : null;
}

const NOISE_RE = /\b(sped[- ]up|slowed|remix(?:es)?|instrumental|karaoke|off[- ]vocal|mr\.?|inst\.?)\b/i;
/** An artist's albums (filters obvious noise editions). */
const isAlbum = (r: any) =>
  r.wrapperType === 'collection' && r.collectionType === 'Album' &&
  !(NOISE_RE.test(r.collectionName ?? '') && (r.trackCount ?? 0) <= 3);

export async function fetchDiscography(itunesArtistId: number): Promise<ItunesAlbum[]> {
  const data = await itunesGet(`${ITUNES_BASE}/lookup?id=${itunesArtistId}&entity=album&limit=200`);
  return (data?.results ?? []).filter(isAlbum) as ItunesAlbum[];
}

/** For the RECENCY lane: the artist's NEWEST albums (`sort=recent`, so the 200 cap can never drop a new
 *  release), plus the artist's own Apple name (the lookup's `artist` row). Apple lists joint releases
 *  ("Panda Gomm & Young B") under every credited artist, so the caller needs that name to tell a joint
 *  credit from a feature. */
export async function fetchRecentDiscography(itunesArtistId: number): Promise<{ artistName: string | null; albums: ItunesAlbum[] }> {
  const data = await itunesGet(`${ITUNES_BASE}/lookup?id=${itunesArtistId}&entity=album&limit=200&sort=recent`);
  const results: any[] = data?.results ?? [];
  const artistRow = results.find(r => r.wrapperType === 'artist' && r.artistId === itunesArtistId);
  return { artistName: artistRow?.artistName ?? null, albums: results.filter(isAlbum) as ItunesAlbum[] };
}

/** For the RECENCY lane: collections that hold this artist's recent TRACKS but are filed under a
 *  different album artist: label/crew compilations ("The Ship Of Theseus", Apple: Various Artists;
 *  "AP Melodies", Apple: 에이피 알케미) and OSTs. The album lookup above never lists these, because
 *  Apple scopes it to collections whose album artist is this artist. Apple only sets
 *  `collectionArtistName` on a song when the album artist differs from the track artist, so that
 *  field is the filter. One call; `sort=recent` keeps new releases inside the 50-song window. */
export interface CompilationAppearance {
  collectionId: number; collectionName: string; collectionArtistName: string; releaseDate: string; tracks: number;
}
export async function fetchRecentCompilationAppearances(itunesArtistId: number): Promise<CompilationAppearance[]> {
  const data = await itunesGet(`${ITUNES_BASE}/lookup?id=${itunesArtistId}&entity=song&limit=50&sort=recent`);
  const byId = new Map<number, CompilationAppearance>();
  for (const r of (data?.results ?? []) as any[]) {
    if (r.wrapperType !== 'track' || !r.collectionArtistName || !r.collectionId) continue;
    const c = byId.get(r.collectionId);
    if (c) { c.tracks++; continue; }
    byId.set(r.collectionId, {
      collectionId: r.collectionId, collectionName: r.collectionName ?? '', collectionArtistName: r.collectionArtistName,
      releaseDate: (r.releaseDate ?? '').slice(0, 10), tracks: 1,
    });
  }
  return [...byId.values()];
}

/** Look up known collection ids (up to ~50 in one call) → their collections, in any order. Uses the
 *  lookup endpoint, which keeps answering while the search endpoint returns empty under throttling. */
export async function lookupCollections(collectionIds: number[]): Promise<ItunesAlbum[]> {
  if (!collectionIds.length) return [];
  const data = await itunesGet(`${ITUNES_BASE}/lookup?id=${collectionIds.join(',')}`);
  return (data?.results ?? []).filter((r: any) => r.wrapperType === 'collection') as ItunesAlbum[];
}

function mapTracks(results: any[]): ItunesTrack[] {
  const songs = results.filter(r => r.wrapperType === 'track' && r.kind === 'song' && r.trackName);
  if (!songs.length) return [];
  songs.sort((a, b) => ((a.discNumber ?? 1) - (b.discNumber ?? 1)) || ((a.trackNumber ?? 0) - (b.trackNumber ?? 0)));
  const multiDisc = new Set(songs.map(s => s.discNumber ?? 1)).size > 1;
  return songs.map((s, i) => ({
    position: multiDisc ? i + 1 : (s.trackNumber ?? i + 1),
    title: s.trackName, durationMs: s.trackTimeMillis ?? null, artists: s.artistName ?? '',
  }));
}

/** Tracklist for a collection, trying US then the store rotation (song lookups are store-scoped). */
export async function fetchAlbumTracks(collectionId: number, nativeLang: string | null): Promise<ItunesTrack[]> {
  for (const store of [null, ...orderedStores(nativeLang)]) {
    const c = store ? `&country=${store}` : '';
    const data = await itunesGet(`${ITUNES_BASE}/lookup?id=${collectionId}&entity=song&limit=300${c}`);
    const tracks = data && mapTracks(data.results ?? []);
    if (tracks && tracks.length) return tracks;
  }
  return [];
}
