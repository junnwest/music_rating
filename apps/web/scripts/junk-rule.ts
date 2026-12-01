/**
 * Which MusicBrainz "Promotion" and no-label groups to remove (decided with Jun 2026-11-30).
 *
 * WHY. The bootleg cleanup deletes only groups whose editions are Bootleg / Pseudo-Release and kept
 * 6,249 groups whose only editions are Promotion: radio promo CDs, store/label samplers, advance
 * copies of real albums. Spotify and Apple list none of those, because they only show what can be
 * streamed or bought. So the test is the one they apply: is it on a streaming service? A sampler
 * title ("Christmas Sampler", "Coalition of Independent Music Stores Sampler") is not an album
 * whatever streaming says, and a promo group sharing its title with another group we hold is the
 * advance copy of that record (Feist's "Let It Die" promo). Singles are KEPT: a promo single is
 * often a real song people know, and singles sit low on the artist page.
 *
 * NO-LABEL "OFFICIAL" COMPILATIONS (Ye's "Unreleased Joints" white-label vinyl). MusicBrainz marks
 * them Official, but no edition has a label or barcode, and no streaming service carries them. All
 * three must hold. A labelled budget compilation is kept.
 *
 * Used by audit-junk-rgs.ts (the one-time cleanup) and by mb-ingest.ts's re-poll retire, so a
 * group judged here is judged the same way whichever path sees it. New groups like these never get
 * in: the ingest's official-edition gate already skips promo-only groups.
 */
import { releaseGroupKey, type DB } from './itunes-ingest-core';
import { searchAlbum, albumKey, fetchDiscography } from './itunes-client';
import { searchAlbums as dzSearchAlbums, searchAlbumsByTitle as dzSearchByTitle } from './deezer-client';
import type { MbArtistRelease } from './mb-client';

export type JunkKind = 'promo' | 'nolabel';
export interface JunkVerdict { remove: boolean; reason: string }

/** Titles that name a giveaway, not a record. Word-bounded: "Radio" and "Exclusive" are real titles. */
export const SAMPLER_TITLE = /\b(sampler|promo(tional)?\s+(cd|ep|only|copy|sampler)|advance\s+(cd|copy|promo)|in-store\s+play)\b/i;

const known = (eds: MbArtistRelease[]) => eds.map(e => e.status).filter((s): s is string => !!s);

/** Every edition with a real status is Promotion and none is Official. */
export function isPromoOnly(eds: MbArtistRelease[]): boolean {
  const k = known(eds);
  return k.length > 0 && k.every(s => s === 'Promotion');
}

/** Has editions, none unofficial, and no edition carries a label or a barcode. */
export function isNoLabel(eds: MbArtistRelease[]): boolean {
  return eds.length > 0 && eds.every(e => (!e.status || e.status === 'Official') && e.labels.length === 0 && !e.barcode);
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const sameArtist = (a: string, names: string[]) => { const x = norm(a); return !!x && names.some(n => { const y = norm(n); return !!y && (x === y || (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x)))); }); }; // short names: exact only

/** Title key for "same record": edition suffixes stripped (albumKey), then punctuation dropped, so
 *  "Summer Break!" (Deezer) = "Summer Break" (MB). */
const titleKey = (t: string) => norm(albumKey(t));

export interface StreamingArtist { names: string[]; nativeLang: string | null; itunesArtistId: number | null }

/** Every name we hold for the artist: name, native name, aliases. Apple and Deezer often file a
 *  Korean act under its romanized name (박정현 → "Lena Park"), which only the aliases carry. */
export async function streamingArtist(db: DB, artistId: string): Promise<StreamingArtist> {
  const { data: a } = await db.from('artists').select('name, name_native, native_language, itunes_artist_id').eq('id', artistId).maybeSingle();
  const { data: al } = await db.from('artist_aliases').select('alias').eq('artist_id', artistId).limit(40);
  const seen = new Set<string>(); const names: string[] = [];
  for (const n of [a?.name, a?.name_native, ...((al ?? []).map((x: any) => x.alias))]) {
    const k = norm(n); if (!n || !k || seen.has(k)) continue; seen.add(k); names.push(n);
  }
  return { names: names.slice(0, 6), nativeLang: a?.native_language ?? null, itunesArtistId: a?.itunes_artist_id ?? null };
}

/**
 * Does Apple or Deezer carry this title under this artist? Tried in order, stopping at the first hit:
 * the artist's stored Apple discography; Apple search per name; Deezer fielded search per name; Deezer
 * plain title search (the fielded form returns nothing for many real titles, see deezer-client).
 * A miss here deletes, so every path is tried before saying no. Found 2026-11-30: the first version
 * searched only name + native name with the fielded Deezer query and missed 박정현 "Gift" (Deezer:
 * Lena Park) and 박정민 "Summer Break!".
 */
export async function onStreaming(title: string, artist: StreamingArtist, opts: { appleNames?: string[] } = {}): Promise<boolean> {
  const key = titleKey(title), names = artist.names;
  if (!key || !names.length) return false;
  // Deezer first: generous rate limit, so every held name is tried, plus the plain title search.
  for (const n of names) {
    const hits = await dzSearchAlbums(n, title, 10).catch(() => []);
    if (hits.some(h => titleKey(h.title) === key && sameArtist(h.artist, names))) return true;
  }
  const plain = await dzSearchByTitle(title, 100).catch(() => []);
  if (plain.some(h => titleKey(h.title) === key && sameArtist(h.artistName, names))) return true;
  if (artist.itunesArtistId) {
    const disc = await fetchDiscography(artist.itunesArtistId).catch(() => []);
    if (disc.some(d => titleKey(d.collectionName) === key)) return true;
  }
  // Apple search is rate-limited hard (~20/min), so at most two names: the main one, and for a
  // non-Latin main name the first romanized alias (박정현 → Lena Park).
  const appleNames = opts.appleNames ?? [names[0], /\p{Script=Latin}/u.test(names[0]) ? null : names.find(n => /^[\p{Script=Latin}\d\s\p{P}]+$/u.test(n))].filter((n): n is string => !!n);
  for (const n of appleNames) {
    const hit = await searchAlbum(title, n, artist.nativeLang, 2).catch(() => null); // store-agnostic + native store
    if (hit && titleKey(hit.collectionName) === key && sameArtist(hit.artistName, names)) return true;
  }
  return false;
}

/**
 * The decision for one held group. `eds` must be the group's FULL edition list (per-group request,
 * not truncated); the caller proves that. Cheap checks first; streaming only when they don't decide.
 */
export async function judgeJunk(db: DB, group: { id: string; title: string; type: string | null; artistId: string }, eds: MbArtistRelease[], kind: JunkKind): Promise<JunkVerdict> {
  if (kind === 'promo') {
    if (!isPromoOnly(eds)) return { remove: false, reason: 'not promo-only' };
    if (group.type === 'single') return { remove: false, reason: 'promo single (kept by policy)' };
    if (SAMPLER_TITLE.test(group.title)) return { remove: true, reason: 'promo sampler' };
  } else {
    if (group.type !== 'compilation') return { remove: false, reason: 'not a compilation' };
    if (!isNoLabel(eds)) return { remove: false, reason: 'has a label or barcode' };
  }
  const artist = await streamingArtist(db, group.artistId);
  if (kind === 'promo') {
    const { data: sibs } = await db.from('release_groups').select('id, title').eq('primary_artist_id', group.artistId).neq('id', group.id);
    const k = releaseGroupKey(group.title);
    if ((sibs ?? []).some(s => releaseGroupKey(s.title) === k)) return { remove: true, reason: 'promo copy of a held release' };
  }
  if (!artist.names.length) return { remove: false, reason: 'artist unknown' };
  if (await onStreaming(group.title, artist)) return { remove: false, reason: 'on streaming' };
  return { remove: true, reason: kind === 'promo' ? 'promo-only, not on Apple or Deezer' : 'no label, no barcode, not on Apple or Deezer' };
}

export const USER_DATA_TABLES = ['ratings', 'reviews', 'list_items', 'mix_items', 'pinned_albums', 'saved_releases'];

/** True only when every user-data table answers and none references the group. */
export async function hasNoUserData(db: DB, groupId: string): Promise<boolean> {
  for (const t of USER_DATA_TABLES) {
    const { count, error } = await db.from(t).select('release_group_id', { count: 'exact', head: true }).eq('release_group_id', groupId);
    if (error || (count ?? 0) > 0) return false;
  }
  return true;
}
