/**
 * Completeness score per artist: which of the artist's Deezer releases don't we hold?
 *
 * WHY (2026-12-14). Gaps were found only when Jun stumbled on them: J-Tong, 최성, Uneducated Kid,
 * D-Hack (4 of 41 releases). Each fallback lane picks artists by its own selector (country = 'KR',
 * hot/active tier, a name match), and an artist that fails one is never looked at, with nothing
 * reporting it. D-Hack failed two: MusicBrainz never set his country, and he sits in the `known` tier.
 * The fix is to measure the gap for every artist directly and work the biggest gaps first.
 *
 * Deezer is the yardstick: open API, generous rate limit, and its artist pages list albums, EPs and
 * singles. Per artist:
 *   1. find the Deezer artist (stored id, else name search over every name we hold) and PROVE it is
 *      ours with the same evidence rule as the Apple lanes (itunes-identity.ts): a shared title that
 *      isn't the artist's own name, or a shared record (date ±3 d + track count). Unproven → no score.
 *   2. a Deezer release is HELD when its title matches a group on the artist's page (primary or
 *      credited; title or native title; edition suffixes and punctuation ignored), or when one of our
 *      groups has the same release date ±1 day (covers Korean title vs English title).
 *   3. live albums and compilations are not counted (live albums are skipped by policy; Deezer
 *      "compile" is mostly label/various-artists sets).
 * Stored in artist_coverage. gap_score = 3 × missing albums/EPs + missing singles, which is the order
 * the `gaps` lane works in.
 *
 *   npx tsx --env-file=.env.local scripts/coverage.ts --artist="D-Hack"     # score one, print the gap
 *   npx tsx --env-file=.env.local scripts/coverage.ts --limit=200          # score the next 200 unscored
 */
import * as fs from 'node:fs';
import { getDB, releaseGroupKey, type DB } from './itunes-ingest-core';
import { searchArtists, artistAlbumsAll, albumTrackCount, type DzAlbum } from './deezer-client';
import { appleIdentityEvidence, identityProven } from './itunes-identity';
import { albumKey } from './itunes-client';
import { streamingArtist } from './junk-rule';

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const keysOf = (t: string) => [norm(albumKey(t)), releaseGroupKey(t)].filter(Boolean);
const LIVE = /\(live\b|\blive (at|in|from)\b|\bunplugged\b|ライブ|라이브/i;
const DAY = 86_400_000;
export const RESCORE_DAYS = 30;

export interface CoverageRow {
  artist_id: string; status: 'scored' | 'unproven' | 'unresolved' | 'no-base'; deezer_artist_id: number | null;
  streaming_count: number | null; held_count: number | null; missing_count: number | null; missing_singles: number | null;
  gap_score: number | null; missing: { id: number; title: string; date: string | null; type: string }[] | null; checked_at: string;
  korean: boolean;
}

/** Every group on the artist's page: primary groups plus groups crediting them. */
async function heldGroups(db: DB, artistId: string) {
  const sel = 'id, title, native_title, first_release_date, source, releases(total_tracks)';
  const { data: own } = await db.from('release_groups').select(sel).eq('primary_artist_id', artistId);
  const { data: cr } = await db.from('release_group_artists').select(`release_groups(${sel})`).eq('artist_id', artistId).limit(500);
  const byId = new Map<string, any>();
  for (const g of [...(own ?? []), ...((cr ?? []).map((r: any) => r.release_groups).filter(Boolean))]) byId.set(g.id, g);
  return [...byId.values()];
}

/** Optional out-param: the proven page split into held (anchors) and missing, for per-release checks. */
export interface PageView { anchors: DzAlbum[]; missing: DzAlbum[]; artistName: string; nameNative: string | null }

export async function scoreArtist(db: DB, artistId: string, view?: Partial<PageView>): Promise<CoverageRow> {
  const at = new Date().toISOString();
  const base: CoverageRow = { artist_id: artistId, status: 'no-base', deezer_artist_id: null, streaming_count: null, held_count: null,
    missing_count: null, missing_singles: null, gap_score: null, missing: null, checked_at: at, korean: false };
  const { data: a } = await db.from('artists').select('name, name_native, country, native_language').eq('id', artistId).maybeSingle();
  const held = await heldGroups(db, artistId);
  base.held_count = held.length;
  // Korean-scene: the gaps lane works these first. Hangul in a title counts (D-Hack had no country).
  base.korean = a?.country === 'KR' || a?.native_language === 'ko' || /[가-힣]/.test(`${a?.name ?? ''} ${a?.name_native ?? ''}`)
    || held.some(g => /[가-힣]/.test(`${g.title ?? ''} ${g.native_title ?? ''}`));
  if (!a || !held.length) return base;

  // Evidence base: groups from sources other than Spotify (a wrong Spotify ingest must not prove itself).
  const ours = held.filter(g => g.source !== 'spotify').map(g => ({
    titles: [g.title, g.native_title].filter(Boolean) as string[], date: g.first_release_date as string | null,
    tracks: Math.max(0, ...((g.releases ?? []) as { total_tracks: number | null }[]).map(x => x.total_tracks ?? 0)),
  }));
  if (!ours.length) return base;

  // Candidate Deezer artists: the stored id first, then name search over every name we hold.
  const names = (await streamingArtist(db, artistId)).names;
  const want = new Set(names.map(norm).filter(Boolean));
  const cands: number[] = [];
  const { data: ext } = await db.from('artist_external_ids').select('external_id').eq('artist_id', artistId).eq('source', 'deezer');
  for (const e of ext ?? []) cands.push(Number(e.external_id));
  for (const n of names.slice(0, 3)) {
    const all = await searchArtists(n, 5).catch(() => []);
    const hits = all.filter(h => want.has(norm(h.name))).sort((x, y) => y.nbFan - x.nbFan);
    // A non-Latin name often comes back romanized ("정채연" → "Jung Chae Yeon"), so the top hit is a
    // candidate too. Safe: no candidate is used until the discography evidence below proves it.
    if (!/\p{Script=Latin}/u.test(n) && all[0] && !hits.some(h => h.id === all[0].id)) hits.push(all[0]);
    for (const h of hits) if (!cands.includes(h.id)) cands.push(h.id);
    if (cands.length >= 3) break;
  }
  if (!cands.length) return { ...base, status: 'unresolved' };

  let proven: { id: number; albums: DzAlbum[]; strength: number } | null = null;
  for (const id of cands.slice(0, 3)) {
    const r = await artistAlbumsAll(id);
    if (!r) continue;
    // Deezer's artist-albums list carries no track counts, which disables the language-independent
    // "same record" check (date ±3 d + track count; Korean title vs English title). Fetch the count
    // for the few albums dated near one of ours (at most 6 lookups).
    const ourDates = ours.map(o => o.date).filter((d): d is string => !!d && d.length >= 10 && d.slice(5) !== '01-01').map(d => Date.parse(d));
    const near = r.albums.filter(x => x.releaseDate && ourDates.some(d => Math.abs(d - Date.parse(x.releaseDate!)) <= 3 * DAY)).slice(0, 6);
    for (const x of near) x.nbTracks = await albumTrackCount(x.id).catch(() => 0);
    const ev = appleIdentityEvidence([a.name, a.name_native], ours, r.albums.map(x => ({ title: x.title, date: x.releaseDate, tracks: x.nbTracks })));
    if (identityProven(ev)) { proven = { id, albums: r.albums, strength: ev.shared.length + ev.byRecord }; break; }
  }
  if (!proven) return { ...base, status: 'unproven' };

  const heldKeys = new Set(held.flatMap(g => [g.title, g.native_title].filter(Boolean).flatMap((t: string) => keysOf(t))));
  const heldDates = held.map(g => g.first_release_date).filter((d: string | null) => d && d.length >= 10 && d.slice(5) !== '01-01').map((d: string) => Date.parse(d));
  const counted = proven.albums.filter(x => x.recordType !== 'compile' && !LIVE.test(x.title));
  const missing = counted.filter(x => {
    if (keysOf(x.title).some(k => heldKeys.has(k))) return false;
    const d = x.releaseDate ? Date.parse(x.releaseDate) : NaN;
    if (!Number.isNaN(d) && heldDates.some(h => Math.abs(h - d) <= DAY)) return false;
    return true;
  });
  if (view) { const m = new Set(missing.map(x => x.id)); view.anchors = counted.filter(x => !m.has(x.id)); view.missing = missing; view.artistName = a.name; view.nameNative = a.name_native ?? null; }
  const singles = missing.filter(x => x.recordType === 'single').length;
  const albums = missing.length - singles;
  // A big claim needs evidence in proportion. A Deezer page mixing same-name acts passes on a shared
  // title or two and then "misses" everything the other acts released (EUGENE: 59 albums + 235 singles
  // against 3 held, 2026-12-14; our "EUGENE" and "Eugene" both landed on that one page). When the gap
  // dwarfs what we hold, ask for one piece of evidence per 40 missing releases (at least 2).
  if (missing.length > 3 * held.length + 10 && proven.strength < Math.max(2, Math.ceil(missing.length / 40)))
    return { ...base, status: 'unproven', deezer_artist_id: proven.id };
  return {
    ...base, status: 'scored', deezer_artist_id: proven.id, streaming_count: counted.length,
    missing_count: albums, missing_singles: singles, gap_score: albums * 3 + singles,
    missing: missing.slice(0, 60).map(x => ({ id: x.id, title: x.title, date: x.releaseDate, type: x.recordType })), // id: deezer-gapfill fetches these
  };
}

export async function saveScore(db: DB, row: CoverageRow): Promise<void> {
  const { error } = await db.from('artist_coverage').upsert(row, { onConflict: 'artist_id' });
  if (error) throw new Error(`artist_coverage upsert: ${error.message}`);
  if (row.status === 'scored' && row.deezer_artist_id) // proven, so worth keeping; UNIQUE conflicts are ignored
    await db.from('artist_external_ids').upsert({ source: 'deezer', external_id: String(row.deezer_artist_id), artist_id: row.artist_id },
      { onConflict: 'source,external_id', ignoreDuplicates: true });
}

// ── Sweep: unscored artists first (id cursor), then re-score anything older than RESCORE_DAYS. ──
// Two phases per sweep: Korean artists (country KR or native language ko) first, so the gaps lane has
// the app's audience to work on within hours, then everyone (already-fresh rows are skipped).
const STATE = 'scripts/data/coverage-state.json';
type Phase = 'kr' | 'all';
const readState = (): { phase: Phase; afterId: string } => { try { const s = JSON.parse(fs.readFileSync(STATE, 'utf8')); return { phase: s.phase === 'all' ? 'all' : 'kr', afterId: s.afterId ?? '' }; } catch { return { phase: 'kr', afterId: '' }; } };
const saveState = (phase: Phase, afterId: string) => { try { fs.writeFileSync(STATE, JSON.stringify({ phase, afterId })); } catch { /* best-effort */ } };

/** Score up to `n` artists that have no fresh score. Returns how many were scored and a tally. */
export async function scoreBatch(db: DB, n: number): Promise<{ scored: number; tally: Record<string, number>; wrapped: boolean }> {
  const tally: Record<string, number> = {};
  let scored = 0, wrapped = false;
  const fresh = new Date(Date.now() - RESCORE_DAYS * DAY).toISOString();
  while (scored < n) {
    const { phase, afterId: after } = readState();
    let q = db.from('artists').select('id').eq('ingest_state', 'tracks_done').order('id').limit(200);
    if (phase === 'kr') q = q.or('country.eq.KR,native_language.eq.ko');
    if (after) q = q.gt('id', after);
    const { data, error } = await q;
    if (error) throw new Error(`coverage artists: ${error.message}`);
    if (!data?.length) {
      if (phase === 'kr') { saveState('all', ''); continue; }
      saveState('kr', ''); wrapped = true; break;
    }
    const ids = data.map(r => r.id as string);
    const { data: done } = await db.from('artist_coverage').select('artist_id').in('artist_id', ids).gte('checked_at', fresh);
    const skip = new Set((done ?? []).map(r => r.artist_id));
    for (const id of ids) {
      if (scored >= n) break;
      saveState(phase, id);
      if (skip.has(id)) continue;
      const row = await scoreArtist(db, id);
      await saveScore(db, row);
      tally[row.status] = (tally[row.status] ?? 0) + 1;
      scored++;
    }
  }
  return { scored, tally, wrapped };
}

async function main() {
  const arg = (f: string) => process.argv.find(x => x.startsWith(`${f}=`))?.split('=').slice(1).join('=');
  const db = getDB();
  const name = arg('--artist');
  if (name) {
    const { data } = await db.from('artists').select('id, name').eq('ingest_state', 'tracks_done').ilike('name', name).limit(3);
    for (const a of data ?? []) {
      const row = await scoreArtist(db, a.id);
      await saveScore(db, row);
      console.log(`${a.name}: ${row.status} · Deezer ${row.deezer_artist_id ?? '-'} · held ${row.held_count} · Deezer ${row.streaming_count ?? '-'} · missing ${row.missing_count ?? '-'} albums/EPs + ${row.missing_singles ?? '-'} singles`);
      for (const m of row.missing ?? []) console.log(`   - ${m.date ?? '?'} [${m.type}] ${m.title}`);
    }
    return;
  }
  const r = await scoreBatch(db, Number(arg('--limit') ?? 100));
  console.log(`[coverage] scored ${r.scored} ${JSON.stringify(r.tally)}${r.wrapped ? ' (sweep wrapped)' : ''}`);
}

if (process.argv[1]?.endsWith('coverage.ts')) main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
