/**
 * "Similar albums" on the album page (2026-12-24), rendered on the server so crawlers read it.
 *
 * Why it exists: an unrated album page held only title, year and tracklist, the same as Discogs,
 * Spotify and MusicBrainz, so Google had no reason to rank it above them. A list of related albums
 * picked by our own model is content nobody else has, and it links the catalog together.
 *
 * Same model as the taste map's "What's here?" (lib/tasteMap/nearby.ts), seeded by one album instead
 * of a point on a user's map:
 *   tags  - the album's own tags plus its artist's genre prior, mixed with the artist's whole
 *           discography (0.7 / 0.3), so a one-off detour still finds the artist's usual neighbours;
 *   graph - the artist's Last.fm / ListenBrainz similar-artist lists.
 * Candidates are two to three indexed reads (albums by the most similar artists, albums carrying the
 * leading tags, prestige-first); ranking is in Node. The artist's own albums are left out (the page
 * already links to the artist), and one album per artist. No Jina embeddings: they cluster on title
 * words (see get_taste_similar_releases) and a lookup costs seconds.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadArtistInputs } from '../tasteMap/load';
import {
  addInto, ARTIST_COLS, ARTIST_JOIN, CAND_COLS, candidateTagVector, graphPool, nodeAlbums, nodeTagVector,
  rankNearby, similarOf, tagPool, tagPools, unitSparse, type CandidateRow, type Sparse,
} from '../tasteMap/nearby';

export interface SimilarAlbum {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  coverUrl: string | null;
  /** Shared genre labels in the page's language, strongest first. */
  tags: string[];
}

export const SIMILAR_LIMIT = 8;

/**
 * Many non-Asian artists carry a Japanese or Korean transliteration as name_native (Radiohead
 * "レディオヘッド", Lana Del Rey "라나 델 레이"), and the language ladder (lib/genres/language.ts,
 * step 3) trusts that script over the artist's country, so their albums read as J-Rock / K-Pop.
 * Here a native name only counts for an artist from Korea or Japan, or of unknown country.
 */
function trustedNative(nameNative: string | null | undefined, country: string | null | undefined): string | null {
  const c = country?.toUpperCase();
  return !c || c === 'KR' || c === 'JP' ? nameNative ?? null : null;
}
const cleanRow = (row: CandidateRow): CandidateRow => row.artists
  ? { ...row, artists: { ...row.artists, name_native: trustedNative(row.artists.name_native, row.artists.country) } }
  : row;
const ALBUM_WEIGHT = 0.7;

export async function similarAlbums(db: SupabaseClient, releaseGroupId: string,
  { lang = 'en', limit = SIMILAR_LIMIT }: { lang?: 'en' | 'ko'; limit?: number } = {}): Promise<SimilarAlbum[]> {
  const { data: row, error } = await db.from('release_groups')
    .select(`${CAND_COLS}, ${ARTIST_JOIN}(${ARTIST_COLS})`).eq('id', releaseGroupId).maybeSingle();
  if (error) throw new Error(`[similarAlbums] album: ${error.message}`);
  const album = row ? cleanRow(row as unknown as CandidateRow) : null;
  if (!album?.primary_artist_id) return [];
  const artistId = album.primary_artist_id;

  const [loaded] = await loadArtistInputs(db, [artistId], { embeddings: false });
  const artist = loaded && { ...loaded, nameNative: trustedNative(loaded.nameNative, loaded.country) };
  const tags: Sparse = new Map();
  addInto(tags, candidateTagVector(album), ALBUM_WEIGHT);
  if (artist) addInto(tags, nodeTagVector(artist, nodeAlbums(artist, `a:${artistId}`)), 1 - ALBUM_WEIGHT);
  const query = {
    tags: unitSparse(tags),
    graph: artist ? similarOf(artist) : new Map<string, number>(),
    nodes: [{ key: `a:${artistId}`, w: 1, label: artist?.name ?? album.artist_display, artistId,
      tags: unitSparse(tags), similar: artist ? similarOf(artist) : new Map<string, number>() }],
  };
  if (!query.tags.size && !query.graph.size) return [];

  const pools = await Promise.all([graphPool(db, query.graph), ...tagPools(query.tags).map(p => tagPool(db, p))]);
  // Broad tags like "electronic" carry no scene, so idol pop tagged with them would turn up next to
  // Western house records. A Korean or Japanese act only appears for a Korean or Japanese album; the
  // other way round stays open (Korean hip-hop sits fine next to US hip-hop).
  const asian = (c: string | null | undefined) => c?.toUpperCase() === 'KR' || c?.toUpperCase() === 'JP';
  const seedAsian = asian(album.artists?.country);
  const candidates = pools.flat()
    .filter(c => c.primary_artist_id !== artistId && (seedAsian || !asian(c.artists?.country)))
    .map(cleanRow);
  return rankNearby({ query, candidates, ratedIds: new Set([releaseGroupId]), onMapArtists: new Set(), limit, labelLang: lang })
    .map(({ id, title, artist: name, year, coverUrl, tags: shared }) => ({ id, title, artist: name, year, coverUrl, tags: shared }));
}
