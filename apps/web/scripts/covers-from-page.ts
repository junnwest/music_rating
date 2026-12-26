/**
 * Fill missing covers from the artist's own Deezer page.
 *
 * WHY (2026-12-24). 114,112 groups had no cover; 89,916 had never been looked at, because the
 * GAPFILL lane checks 25 groups per 30 min (~1,200/day) and only searches iTunes by title + artist
 * name. Reported case: 박상철 "빵빵" (2010). Deezer has it, as "Bang Bang" by "Park Sang Chul":
 * a translated title and a different romanization, so every name-based search misses it. But
 * 88% of the coverless groups (100,577) belong to an artist whose Deezer page we already hold
 * (artist_external_ids, mostly proven by coverage.ts), and one page fetch serves all of that
 * artist's groups.
 *
 * Matching on the page, per group (either is enough):
 *   A. same title key AND release year within 1 (a same-name act sharing a merged page rarely
 *      has the same title in the same year);
 *   B. release date within 3 days AND the same track count (language-independent: catches
 *      빵빵 = Bang Bang, 2010-01-07, 22 tracks).
 * A Deezer album matching two of our groups, or a group matching two different albums with
 * different covers, is skipped as ambiguous.
 *
 * Dry run by default. --write updates cover_url, guarded `.is('cover_url', null)`.
 *   npx tsx --env-file=.env.local scripts/covers-from-page.ts --artists=50          # dry run
 *   npx tsx --env-file=.env.local scripts/covers-from-page.ts --artist-id=<uuid>
 *   npx tsx --env-file=.env.local scripts/covers-from-page.ts --artists=50 --write
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDB, releaseGroupKey, type DB } from './itunes-ingest-core';
import { artistAlbumsAll, albumTrackCount } from './deezer-client';
import { albumKey, fetchDiscography } from './itunes-client';
import { artworkUrl } from './itunes-ingest-core';
import { searchAlbum as spSearchAlbum, ourCredit, SpotifyBlockedError } from './spotify-client';

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const keysOf = (t: string | null | undefined) => (t ? [norm(albumKey(t)), releaseGroupKey(t)].filter(Boolean) : []);
const DAY = 86_400_000;
// Words of 3+ letters, accents stripped (Dúlamán = Dulaman), for the singles title check.
const words = (t: string | null | undefined) => new Set((t ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3 || /[가-힣]{2,}/.test(w)));
const year = (d: string | null | undefined) => (d && /^\d{4}/.test(d) ? Number(d.slice(0, 4)) : null);
const exactDate = (d: string | null | undefined) => (d && d.length >= 10 && d.slice(5) !== '01-01' ? Date.parse(d) : NaN);

/** One release on an artist page (Deezer or Apple), normalized. tracks() may cost a request. */
export interface PageAlbum { src: 'deezer' | 'apple' | 'spotify'; id: number | string; title: string; date: string | null; cover: string; tracks: () => Promise<number> }

export interface CoverMatch { groupId: string; title: string; date: string | null; src?: string; dzId: number | string; dzTitle: string; dzDate: string | null; cover: string; rule: 'title' | 'date+tracks' | 'lastfm-exact' | 'mbid' }

interface Group { id: string; title: string; native_title: string | null; first_release_date: string | null; tracks: number; mbid?: string | null }

/** Match one artist's coverless groups against their Deezer page. Read-only. */
export async function deezerPage(deezerId: number): Promise<PageAlbum[]> {
  const page = await artistAlbumsAll(deezerId);
  return (page?.albums ?? []).filter(a => a.cover).map(a => {
    let n: number | null = a.nbTracks || null;
    return { src: 'deezer' as const, id: a.id, title: a.title, date: a.releaseDate, cover: a.cover!, tracks: async () => (n ??= await albumTrackCount(a.id).catch(() => 0)) };
  });
}

export async function applePage(itunesArtistId: number): Promise<PageAlbum[]> {
  const albums = await fetchDiscography(itunesArtistId).catch(() => []);
  return albums.filter(a => a.artworkUrl100).map(a => ({ src: 'apple' as const, id: a.collectionId, title: a.collectionName,
    date: a.releaseDate ? a.releaseDate.slice(0, 10) : null, cover: artworkUrl(a.artworkUrl100!, 600), tracks: async () => a.trackCount ?? 0 }));
}

const CJK = /[\u1100-\u11ff\u3040-\u30ff\u3130-\u318f\u4e00-\u9fff\uac00-\ud7af]/;
const hasCJK = (t: string | null | undefined) => !!t && CJK.test(t);
/** Numbers in a title, leading zeros dropped ("Datalog 01" = "Datalog 1"). */
const nums = (t: string) => [...new Set((t.match(/\d+/g) ?? []).map(n => String(Number(n))))].sort().join(",");
const sameNums = (x: string, y: string) => nums(x) === nums(y);
/** Version words: a "(Sped Up & Slowed)" or "instrumental" edition has its own cover (12-25: Dept, DiGiTAL WiNG). */
const VERSION = /\b(instrumental|inst\.?|sped\s*up|slowed|remix(es)?|acoustic|live|reverb|nightcore|karaoke)\b/gi;
const versions = (t: string) => [...new Set((t.match(VERSION) ?? []).map(w => w.toLowerCase().replace(/\W/g, '')))].sort().join(',');
const sameVersion = (x: string, y: string) => versions(x) === versions(y);

export async function matchArtistCovers(albums: PageAlbum[], groups: Group[]): Promise<{ matches: CoverMatch[]; ambiguous: number; page: number }> {
  if (!albums.length) return { matches: [], ambiguous: 0, page: 0 };
  const found: CoverMatch[] = [];
  for (const g of groups) {
    const gKeys = new Set([...keysOf(g.title), ...keysOf(g.native_title)]);
    const gy = year(g.first_release_date), gd = exactDate(g.first_release_date);
    const hits: { a: PageAlbum; rule: CoverMatch['rule'] }[] = [];
    for (const a of albums) {
      const ay = year(a.date);
      if (keysOf(a.title).some(k => gKeys.has(k)) && gy != null && ay != null && Math.abs(gy - ay) <= 1) { hits.push({ a, rule: 'title' }); continue; }
      const ad = exactDate(a.date);
      // Singles and 2-3 track releases share a date and track count with other singles too often
      // (2026-12-24 dry run: 4 of 13 such matches were a different song), so they also need a shared word.
      if (!Number.isNaN(gd) && !Number.isNaN(ad) && Math.abs(gd - ad) <= 3 * DAY && g.tracks > 0 && (await a.tracks()) === g.tracks) {
        const gw = new Set([...words(g.title), ...words(g.native_title)]);
        // Without a shared word, only an album-length (8+) release dated within a day (빵빵 = Bang Bang, 22
        // tracks, same day). Misses at 4 tracks: Phantom Planet "Lonely Day" vs "California - EP", same day.
        const shared = [...words(a.title)].some(w => gw.has(w));
        // 2026-12-25 500-artist dry run: 5 of 73 date+tracks matches wrong. Numbers decide most of them
        // (Bruckner Symphony 7 vs 3, Bach Gamut Vol. 2 vs 1, "Balansamba 2005" vs "Swingueira").
        const numsOk = sameNums(a.title, g.title) || (g.native_title != null && sameNums(a.title, g.native_title));
        // The no-shared-word path is only for titles in different scripts (빵빵 vs Bang Bang); same-script
        // titles with no word in common were other albums (Lil' Flip "Young Bosses" vs "Welcome II Screwston").
        const crossScript = hasCJK(a.title) !== (hasCJK(g.title) || hasCJK(g.native_title));
        if (numsOk && sameVersion(a.title, g.title) && (shared || (crossScript && g.tracks >= 8 && Math.abs(gd - ad) <= DAY))) hits.push({ a, rule: 'date+tracks' });
      }
    }
    const covers = new Set(hits.map(h => h.a.cover));
    if (hits.length && covers.size === 1) {
      const h = hits.find(x => x.rule === 'title') ?? hits[0];
      found.push({ groupId: g.id, title: g.title, date: g.first_release_date, src: h.a.src, dzId: h.a.id, dzTitle: h.a.title, dzDate: h.a.date, cover: h.a.cover, rule: h.rule });
    } else if (hits.length) found.push({ groupId: g.id, title: g.title, date: g.first_release_date, dzId: -1, dzTitle: `AMBIGUOUS ×${covers.size}`, dzDate: null, cover: '', rule: hits[0].rule });
  }
  // One Deezer album claimed by two of our groups: keep neither (we can't tell which one it is).
  const byAlbum = new Map<number | string, number>();
  for (const m of found) if (m.dzId !== -1) byAlbum.set(m.dzId, (byAlbum.get(m.dzId) ?? 0) + 1);
  const matches = found.filter(m => m.dzId !== -1 && byAlbum.get(m.dzId) === 1);
  return { matches, ambiguous: found.length - matches.length, page: albums.length };
}

async function coverlessGroups(db: DB, artistId: string): Promise<Group[]> {
  const { data, error } = await db.from('release_groups').select('id, title, native_title, first_release_date, mb_release_group_id, releases(total_tracks)')
    .eq('primary_artist_id', artistId).is('cover_url', null).limit(500);
  if (error) throw new Error(error.message);
  return (data ?? []).map((g: any) => ({ id: g.id, title: g.title, native_title: g.native_title, first_release_date: g.first_release_date,
    tracks: Math.max(0, ...((g.releases ?? []) as any[]).map(r => r.total_tracks ?? 0)), mbid: g.mb_release_group_id ?? null }));
}

// ── Fallback 0: Cover Art Archive, release-group level ────────────────────────────────────
// An exact lookup by our own MusicBrainz release-group id, so no matching guesses: CAA answers
// 307 (redirect to the image) when the group has front art, 404 when not. Ingest only checked the
// one release we took, and art is added to CAA over time (12-26 probe: the first coverless group
// tried had art). Stored as the stable coverartarchive.org front-500 URL, like the existing rows.
// Runs before Spotify: exact, and it saves the capped Spotify searches. COVERS_CAA=0 disables.
let caaBlockedUntil = 0;
async function caaCovers(groups: Group[]): Promise<{ matches: CoverMatch[] }> {
  const matches: CoverMatch[] = [];
  let fails = 0;
  for (const g of groups) {
    if (!g.mbid || Date.now() < caaBlockedUntil) continue;
    await new Promise(r => setTimeout(r, 400));
    const url = `https://coverartarchive.org/release-group/${g.mbid}/front-500`;
    const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res || res.status >= 500 || res.status === 429) { if (++fails >= 5) caaBlockedUntil = Date.now() + 30 * 60_000; continue; }
    fails = 0;
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      matches.push({ groupId: g.id, title: g.title, date: g.first_release_date, src: 'caa', dzId: g.mbid, dzTitle: g.title, dzDate: g.first_release_date, cover: url, rule: 'mbid' });
    }
  }
  return { matches };
}

// ── Fallback 1: Spotify search, one request per group ──────────────────────────────────────
// First built on the artist's Spotify page, but /artists/{id}/albums answered 429 with Retry-After
// 60814 s (12-26) while search kept working. So: search "album:<title> artist:<name>" and accept a
// hit only when the title key is ours, a credited artist has our name exactly (ourCredit), the year
// is within 1, track counts agree when both are known, and version words agree. A cover claimed by
// two of our groups is dropped. The Spotify credentials are shared with the live site and the shared
// 429 breaker lives in Upstash (over its limit since 12-15), so searches are capped per hour.
let spotifyOff = false;
const SPOTIFY_PER_HOUR = Number(process.env.COVERS_SPOTIFY_PER_HOUR ?? 120);
let spotifyWindow = { start: 0, n: 0 };
async function spotifyCovers(db: DB, artistId: string, groups: Group[]): Promise<{ matches: CoverMatch[]; ambiguous: number }> {
  if (spotifyOff || !process.env.SPOTIFY_CLIENT_ID) return { matches: [], ambiguous: 0 };
  const { data: a } = await db.from('artists').select('name, name_native').eq('id', artistId).maybeSingle();
  if (!a?.name) return { matches: [], ambiguous: 0 };
  const found: CoverMatch[] = [];
  try {
    for (const g of groups) {
      if (Date.now() - spotifyWindow.start > 3_600_000) spotifyWindow = { start: Date.now(), n: 0 };
      if (spotifyWindow.n >= SPOTIFY_PER_HOUR) break;
      spotifyWindow.n++;
      const hit = await spSearchAlbum(g.title, a.name);
      if (!hit?.images?.length) continue;
      const gKeys = new Set([...keysOf(g.title), ...keysOf(g.native_title)]);
      if (!keysOf(hit.name).some(k => gKeys.has(k))) continue;
      if (!ourCredit(hit.artists, [a.name, a.name_native])) continue;
      const gy = year(g.first_release_date), hy = year(hit.release_date);
      if (gy == null || hy == null || Math.abs(gy - hy) > 1) continue;
      if (g.tracks > 0 && hit.total_tracks > 0 && g.tracks !== hit.total_tracks) continue;
      if (!sameVersion(hit.name, g.title)) continue;
      const cover = [...hit.images].sort((x, y) => y.width - x.width)[0].url;
      found.push({ groupId: g.id, title: g.title, date: g.first_release_date, src: 'spotify', dzId: hit.id, dzTitle: hit.name, dzDate: hit.release_date, cover, rule: 'title' });
    }
  } catch (e) {
    if (e instanceof SpotifyBlockedError) { spotifyOff = true; setTimeout(() => { spotifyOff = false; }, 2 * 3_600_000).unref?.(); }
    else throw e;
  }
  const byCover = new Map<string, number>();
  for (const m of found) byCover.set(m.cover, (byCover.get(m.cover) ?? 0) + 1);
  const matches = found.filter(m => byCover.get(m.cover) === 1);
  return { matches, ambiguous: found.length - matches.length };
}

// ── Fallback 2: Last.fm album.getInfo, exact ────────────────────────────────────────────────
// Last.fm has no release dates and merges same-name artists, so: no autocorrect; the returned
// album and artist names must equal ours (normalized); track counts must agree when both known;
// generic titles ("Greatest Hits", "Best of") are skipped; the placeholder star is rejected and the
// image must load; an image claimed by two of our groups is dropped.
const LFM_PLACEHOLDER = '2a96cbd8b46e442fc41c2b86b821562f';
const GENERIC_TITLE = /(best|hits|greatest|collection|anthology|essentials?|gold|platinum|complete|selected|works|singles|demo|untitled)/i;
let lastfmBlockedUntil = 0;
async function lastfmCovers(db: DB, artistId: string, groups: Group[]): Promise<{ matches: CoverMatch[]; ambiguous: number }> {
  if (Date.now() < lastfmBlockedUntil) return { matches: [], ambiguous: 0 };
  const { data: a } = await db.from('artists').select('name, name_native').eq('id', artistId).maybeSingle();
  const names = [...new Set([a?.name, a?.name_native].filter(Boolean) as string[])];
  const found: CoverMatch[] = [];
  for (const g of groups) {
    if (GENERIC_TITLE.test(g.title) || (norm(g.title).length < 4 && !/[가-힣]{2,}/.test(g.title))) continue;
    const gKeys = new Set([...keysOf(g.title), ...keysOf(g.native_title)]);
    for (const name of names) {
      const u = new URL('https://ws.audioscrobbler.com/2.0/');
      for (const [k, v] of Object.entries({ method: 'album.getInfo', artist: name, album: g.title, api_key: process.env.LASTFM_API_KEY!, format: 'json', autocorrect: '0' })) u.searchParams.set(k, v);
      await new Promise(r => setTimeout(r, 260));
      const res = await fetch(u, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (res?.status === 429) { lastfmBlockedUntil = Date.now() + 15 * 60_000; return { matches: found, ambiguous: 0 }; }
      const d: any = res ? await res.json().catch(() => null) : null;
      // 12-26: error 33 "Pro Required": Last.fm now wants a paid subscription on the key's owner. Off until restart.
      if (d?.error === 33 || d?.error === 26 || d?.error === 10) { lastfmBlockedUntil = Infinity; console.log(`  [covers] Last.fm off: ${d.message}`); return { matches: found, ambiguous: 0 }; }
      const al = d?.album;
      if (!al || !keysOf(al.name).some(k => gKeys.has(k)) || norm(al.artist) !== norm(name)) continue;
      const tr = al.tracks?.track, lfTracks = Array.isArray(tr) ? tr.length : tr ? 1 : 0;
      if (g.tracks > 0 && lfTracks > 0 && g.tracks !== lfTracks) continue;
      const img = ['mega', 'extralarge', 'large'].map(sz => (al.image ?? []).find((i: any) => i.size === sz)?.['#text'] as string | undefined).find(x => x && !x.includes(LFM_PLACEHOLDER));
      if (!img) continue;
      const cover = img.replace('lastfm-img.freetls.fastly.net', 'lastfm.freetls.fastly.net');
      const live = await fetch(cover, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then(r => r.ok, () => false);
      if (!live) continue;
      found.push({ groupId: g.id, title: g.title, date: g.first_release_date, src: 'lastfm', dzId: al.url ?? cover, dzTitle: al.name + ' — ' + al.artist, dzDate: null, cover, rule: 'lastfm-exact' });
      break;
    }
  }
  const byCover = new Map<string, number>();
  for (const m of found) byCover.set(m.cover, (byCover.get(m.cover) ?? 0) + 1);
  const matches = found.filter(m => byCover.get(m.cover) === 1);
  return { matches, ambiguous: found.length - matches.length };
}

/** Process one artist: match, and with write=true set the covers. */
export async function coversForArtist(db: DB, artistId: string, write: boolean): Promise<{ groups: number; matches: CoverMatch[]; ambiguous: number; written: number; writtenMatches: CoverMatch[] }> {
  const groups = await coverlessGroups(db, artistId);
  if (!groups.length) return { groups: 0, matches: [], ambiguous: 0, written: 0, writtenMatches: [] };
  const { data: ext } = await db.from('artist_external_ids').select('external_id').eq('artist_id', artistId).eq('source', 'deezer').limit(3);
  const { data: art } = await db.from('artists').select('itunes_artist_id').eq('id', artistId).maybeSingle();
  // Pages in order: Apple (one call, stable 600px art), then each stored Deezer page. A later page
  // only sees the groups the earlier ones didn't match. Ambiguity is judged within one page.
  const pages: (() => Promise<PageAlbum[]>)[] = [];
  if (art?.itunes_artist_id) pages.push(() => applePage(Number(art.itunes_artist_id)));
  for (const e of ext ?? []) pages.push(() => deezerPage(Number(e.external_id)));
  let matches: CoverMatch[] = [], ambiguous = 0;
  for (const p of pages) {
    const left = groups.filter(g => !matches.some(m => m.groupId === g.id));
    if (!left.length) break;
    const r = await matchArtistCovers(await p(), left);
    matches = matches.concat(r.matches); ambiguous += r.ambiguous;
  }
  // Fallbacks for what the Apple/Deezer pages did not match (12-26): a strict Spotify search,
  // then an exact Last.fm lookup per group. COVERS_FALLBACKS=0 turns both off.
  if (process.env.COVERS_FALLBACKS !== '0') {
    let left = groups.filter(g => !matches.some(m => m.groupId === g.id));
    if (left.length && process.env.COVERS_CAA !== '0') {
      const r = await caaCovers(left);
      matches = matches.concat(r.matches);
      left = groups.filter(g => !matches.some(m => m.groupId === g.id));
    }
    if (left.length) {
      const r = await spotifyCovers(db, artistId, left);
      matches = matches.concat(r.matches); ambiguous += r.ambiguous;
    }
    left = groups.filter(g => !matches.some(m => m.groupId === g.id));
    // OFF by default since 12-26: the key now gets error 33 (Last.fm Pro required). COVERS_LASTFM=1 to opt in.
    if (left.length && process.env.COVERS_LASTFM === '1' && process.env.LASTFM_API_KEY) {
      const r = await lastfmCovers(db, artistId, left);
      matches = matches.concat(r.matches); ambiguous += r.ambiguous;
    }
  }
  const writtenMatches: CoverMatch[] = [];
  if (write) for (const m of matches) {
    const { data, error } = await db.from('release_groups').update({ cover_url: m.cover }).eq('id', m.groupId).is('cover_url', null).select('id');
    if (!error && data?.length) writtenMatches.push(m);
  }
  return { groups: groups.length, matches, ambiguous, written: writtenMatches.length, writtenMatches };
}

// ── Pipeline sweep ───────────────────────────────────────────────────────────────────────
// Every artist with a coverless group and an Apple or Deezer page, Korean artists first, each
// one re-checked after COVERS_RECHECK_DAYS. Progress lives in a state file (no migration);
// every write is appended to a JSONL log with prev=null, so any batch can be reverted.
const STATE = path.resolve('scripts/data/covers-lane-state.json');
export const COVERS_LOG = path.resolve('scripts/data/covers-lane-writes.jsonl');
const RECHECK_DAYS = Number(process.env.COVERS_RECHECK_DAYS ?? 30);
type SweepState = { done: Record<string, string> };
const loadState = (): SweepState => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { done: {} }; } };

/** Artists with coverless groups and an Apple/Deezer page, not checked in RECHECK_DAYS. Korean first. */
export async function coversQueue(db: DB): Promise<string[]> {
  const coverless = new Map<string, number>();
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { data, error } = await db.from('release_groups').select('id, primary_artist_id').is('cover_url', null).gt('id', after).order('id').limit(1000);
    if (error) throw new Error(`covers queue: ${error.message}`);
    if (!data?.length) break;
    for (const r of data as any[]) if (r.primary_artist_id) coverless.set(r.primary_artist_id, (coverless.get(r.primary_artist_id) ?? 0) + 1);
    after = (data as any[])[data.length - 1].id;
    if (data.length < 1000) break;
  }
  const ids = [...coverless.keys()], withPage = new Set<string>(), korean = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data: a } = await db.from('artists').select('id, itunes_artist_id, country, native_language').in('id', chunk);
    for (const r of (a ?? []) as any[]) {
      if (r.itunes_artist_id) withPage.add(r.id);
      // native_language=ko alone is not enough: Western acts carry ko + a transliteration (Maroon 5 → 마룬 5).
      if (r.country === 'KR' || (!r.country && r.native_language === 'ko')) korean.add(r.id);
    }
    const { data: e } = await db.from('artist_external_ids').select('artist_id').eq('source', 'deezer').in('artist_id', chunk);
    for (const r of (e ?? []) as any[]) withPage.add(r.artist_id);
  }
  const done = loadState().done, cutoff = Date.now() - RECHECK_DAYS * 86_400_000;
  return ids.filter(id => withPage.has(id) && !(done[id] && Date.parse(done[id]) > cutoff))
    .sort((x, y) => Number(korean.has(y)) - Number(korean.has(x)) || (coverless.get(y)! - coverless.get(x)!));
}

/** Process up to `limit` artists from the queue; writes covers and logs each write. */
export async function coversSweep(db: DB, queue: string[], limit: number, opts: { write: boolean; paceMs?: number; stop?: () => boolean }) {
  const st = loadState();
  let artists = 0, matched = 0, written = 0;
  while (queue.length && artists < limit && !opts.stop?.()) {
    const id = queue.shift()!;
    const r = await coversForArtist(db, id, opts.write);
    artists++; matched += r.matches.length; written += r.written;
    for (const m of r.writtenMatches) fs.appendFileSync(COVERS_LOG, JSON.stringify({ at: new Date().toISOString(), artist: id, group: m.groupId, prev: null, cover: m.cover, src: m.src, rule: m.rule, title: m.title, pageTitle: m.dzTitle }) + '\n');
    if (opts.write) st.done[id] = new Date().toISOString();
    if (opts.paceMs) await new Promise(res => setTimeout(res, opts.paceMs));
  }
  if (opts.write) fs.writeFileSync(STATE, JSON.stringify(st));
  return { artists, matched, written };
}

async function main() {
  const arg = (f: string) => process.argv.find(x => x.startsWith(`${f}=`))?.split('=').slice(1).join('=');
  const WRITE = process.argv.includes('--write');
  const db = getDB();
  // --apply=<dry-run json> [--skip=groupId,...]: write exactly the reviewed matches, null-guarded, logged.
  if (arg('--apply')) {
    const skip = new Set((arg('--skip') ?? '').split(',').filter(Boolean));
    const rows = JSON.parse(fs.readFileSync(arg('--apply')!, 'utf8')) as { matches: CoverMatch[] }[];
    const log = arg('--log') ?? arg('--apply')!.replace(/\.json$/, '') + '-writes.jsonl';
    let n = 0, w = 0;
    for (const m of rows.flatMap(r => r.matches)) {
      if (skip.has(m.groupId)) continue;
      n++;
      const { data, error } = await db.from('release_groups').update({ cover_url: m.cover }).eq('id', m.groupId).is('cover_url', null).select('id');
      if (error) { console.error(m.groupId, error.message); continue; }
      if (data?.length) { w++; fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), group: m.groupId, prev: null, cover: m.cover, src: m.src, rule: m.rule }) + '\n'); }
    }
    console.log(`apply: ${n} matches · written ${w} · skipped ${skip.size} · log ${log}`);
    return;
  }
  let ids: string[] = [];
  if (arg('--artist-id')) ids = [arg('--artist-id')!];
  else {
    // A random sample of artists that have coverless groups and a stored Deezer page.
    const n = Number(arg('--artists') ?? 50);
    const seen = new Set<string>();
    const { data: ext } = await db.from('artist_external_ids').select('artist_id').eq('source', 'deezer').limit(20000);
    const { data: ap } = await db.from('artists').select('id').not('itunes_artist_id', 'is', null).limit(20000);
    const pool = [...new Set([...(ext ?? []).map((r: any) => r.artist_id as string), ...(ap ?? []).map((r: any) => r.id as string)])].sort(() => Math.random() - 0.5);
    for (const id of pool) {
      if (ids.length >= n) break;
      const { count } = await db.from('release_groups').select('id', { count: 'exact', head: true }).eq('primary_artist_id', id).is('cover_url', null);
      if ((count ?? 0) > 0 && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
  }
  const out: any[] = [];
  let tg = 0, tm = 0, ta = 0, tw = 0;
  for (const id of ids) {
    const { data: a } = await db.from('artists').select('name').eq('id', id).maybeSingle();
    const r = await coversForArtist(db, id, WRITE);
    tg += r.groups; tm += r.matches.length; ta += r.ambiguous; tw += r.written;
    console.log(`## ${a?.name ?? id}: coverless ${r.groups} · matched ${r.matches.length} · ambiguous ${r.ambiguous}${WRITE ? ` · written ${r.written}` : ''}`);
    for (const m of r.matches) console.log(`   ${(m.src ?? '').padEnd(6)} ${m.rule.padEnd(11)} ${m.date ?? '?'} ${m.title.slice(0, 40)}  ⇐  ${m.dzDate ?? '?'} ${m.dzTitle.slice(0, 40)} (dz ${m.dzId})`);
    out.push({ artist: a?.name, id, ...r });
  }
  console.log(`\nTOTAL artists ${ids.length} · coverless ${tg} · matched ${tm} (${tg ? Math.round(100 * tm / tg) : 0}%) · ambiguous ${ta}${WRITE ? ` · written ${tw}` : ' (dry run)'}`);
  const f = arg('--out'); if (f) fs.writeFileSync(f, JSON.stringify(out, null, 1));
}

if (process.argv[1]?.endsWith('covers-from-page.ts')) main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
