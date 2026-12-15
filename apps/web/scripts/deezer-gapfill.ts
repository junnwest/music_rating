/**
 * Fill an artist's proven gaps from Deezer: the releases coverage.ts found on the artist's
 * identity-proven Deezer page that we don't hold.
 *
 * WHY (2026-12-14). The gaps lane first tries the Apple backfill, which proves identity on its own and
 * needs at least 2 titles in common. An artist with one or two releases held can never pass it (its
 * first refusal was Perry: 1 held release), so their gaps stayed open forever. coverage.ts has
 * already proven the Deezer artist (shared title or record, with evidence proportional to the gap),
 * so this writes exactly the releases that score lists, after three duplicate checks each:
 *   1. title key not already held (re-checked here; the Apple step may just have added it),
 *   2. ISRC: no held group of this artist has the same recordings (every track) under another title,
 *   3. findDurationTwin (itunes-ingest-core.ts): no held group is the same record by track durations
 *      (Korean title vs English title).
 * Anything a check can't clear is skipped, never forced (missing > wrong). Rows are source='deezer'
 * with Deezer's ISRCs on the recordings, so MusicBrainz can be matched to them later.
 *
 *   npx tsx --env-file=.env.local scripts/deezer-gapfill.ts --artist="Uneducated Kid"          # dry run
 *   npx tsx --env-file=.env.local scripts/deezer-gapfill.ts --artist="Uneducated Kid" --write
 */
import { randomUUID } from 'node:crypto';
import { getDB, releaseGroupKey, detectLanguage, mapGenre, saneReleaseDate, findDurationTwin, type DB } from './itunes-ingest-core';
import { albumWithTracks } from './deezer-client';
import { albumKey } from './itunes-client';
import { scoreArtist, saveScore } from './coverage';

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const keysOf = (t: string) => [norm(albumKey(t)), releaseGroupKey(t)].filter(Boolean);
const NO_GROUP = '00000000-0000-0000-0000-000000000000'; // findDurationTwin's selfId before an insert
const now = () => new Date().toISOString();

export interface DeezerFill { added: number; skipped: Record<string, number>; titles: string[] }

/** Held groups whose recordings carry every one of these ISRCs (same recordings = same record). */
async function isrcTwin(db: DB, artistId: string, isrcs: string[]): Promise<boolean> {
  if (!isrcs.length) return false;
  const { data } = await db.from('recordings').select('id, isrc, release_tracks(releases(release_group_id, release_groups(primary_artist_id)))').in('isrc', isrcs).limit(500);
  const perGroup = new Map<string, Set<string>>();
  for (const r of (data ?? []) as any[])
    for (const rt of r.release_tracks ?? []) {
      const g = rt.releases?.release_group_id, p = rt.releases?.release_groups?.primary_artist_id;
      if (!g || p !== artistId) continue;
      if (!perGroup.has(g)) perGroup.set(g, new Set());
      perGroup.get(g)!.add(r.isrc);
    }
  return [...perGroup.values()].some(s => isrcs.every(i => s.has(i)));
}

export async function fillDeezerGaps(db: DB, artistId: string, opts: { write: boolean; max?: number; log?: (m: string) => void }): Promise<DeezerFill> {
  const log = opts.log ?? (() => {});
  const out: DeezerFill = { added: 0, skipped: {}, titles: [] };
  const skip = (why: string, title: string) => { out.skipped[why] = (out.skipped[why] ?? 0) + 1; log(`    ~ skip "${title}": ${why}`); };
  const row = await scoreArtist(db, artistId); // fresh: proven identity + the current missing list
  if (row.status !== 'scored' || !row.deezer_artist_id || !row.missing?.length) return out;
  const { data: a } = await db.from('artists').select('name, country').eq('id', artistId).maybeSingle();
  const display = a?.name ?? '';

  for (const m of row.missing.slice(0, opts.max ?? 40)) {
    // 1. title (the list is fresh, but re-check against rows added earlier in this loop or by Apple)
    const { data: heldNow } = await db.from('release_groups').select('title, native_title').eq('primary_artist_id', artistId);
    const heldKeys = new Set((heldNow ?? []).flatMap((g: any) => [g.title, g.native_title].filter(Boolean).flatMap((t: string) => keysOf(t))));
    if (keysOf(m.title).some(k => heldKeys.has(k))) { skip('title already held', m.title); continue; }
    const detail = await albumWithTracks(m.id, true);
    if (!detail || !detail.tracks.length) { skip('no tracklist on Deezer', m.title); continue; }
    const date = (detail.releaseDate || m.date || '').slice(0, 10) || null;
    const type = ['album', 'ep', 'single'].includes(m.type) ? m.type : 'album';
    // 2. ISRC
    const isrcs = detail.tracks.map(t => t.isrc).filter((i): i is string => !!i);
    if (isrcs.length === detail.tracks.length && await isrcTwin(db, artistId, isrcs)) { skip('same recordings as a held release (ISRC)', m.title); continue; }
    // 3. durations
    const twin = await findDurationTwin(db, artistId, NO_GROUP, m.title, type, date, detail.tracks.map(t => t.durationMs), detail.tracks.map(t => t.title));
    if (twin) { skip(`same record as "${twin.title}" (durations)`, m.title); continue; }

    out.titles.push(`${date ?? '?'} [${type}] ${m.title}`);
    if (!opts.write) { out.added++; continue; }
    const rgId = randomUUID(), relId = randomUUID();
    const genre = mapGenre(detail.genre ?? '') || null;
    const cover = detail.cover ?? null;
    const { error: rgErr } = await db.from('release_groups').insert({
      id: rgId, primary_artist_id: artistId, artist_display: display, title: m.title, release_group_type: type,
      first_release_date: saneReleaseDate(date), cover_url: cover, genres: genre ? [genre] : null,
      native_title: detectLanguage(m.title) ? m.title : null, source: 'deezer',
    });
    if (rgErr) { skip(`insert failed: ${rgErr.message}`, m.title); continue; }
    const { error: relErr } = await db.from('releases').insert({
      id: relId, release_group_id: rgId, is_canonical: true, region: a?.country ?? null, title: m.title, artist: display,
      release_date: date, release_type: type, cover_url: cover, total_tracks: detail.tracks.length, source: 'deezer', cached_at: now(),
    });
    if (relErr) { await db.from('release_groups').delete().eq('id', rgId); skip(`insert failed: ${relErr.message}`, m.title); continue; }
    const recs = detail.tracks.map(t => ({ id: randomUUID(), primary_artist_id: artistId, artist_display: t.artists || display, title: t.title, isrc: t.isrc, duration_ms: t.durationMs, source: 'deezer' }));
    const { error: recErr } = await db.from('recordings').insert(recs);
    if (recErr) { await db.from('release_groups').delete().eq('id', rgId); skip(`insert failed: ${recErr.message}`, m.title); continue; }
    const { error: rtErr } = await db.from('release_tracks').insert(detail.tracks.map((t, i) => ({ release_id: relId, recording_id: recs[i].id, position: t.position, disc_number: t.discNumber })));
    if (rtErr) log(`    ! tracks for "${m.title}": ${rtErr.message}`);
    out.added++;
    log(`    + ${date ?? '?'} [${type}] ${m.title}`);
  }
  if (opts.write && out.added) await saveScore(db, await scoreArtist(db, artistId)); // re-measure
  return out;
}

async function main() {
  const arg = (f: string) => process.argv.find(x => x.startsWith(`${f}=`))?.split('=').slice(1).join('=');
  const write = process.argv.includes('--write');
  const db = getDB();
  const name = arg('--artist'), id = arg('--artist-id');
  const q = db.from('artists').select('id, name').eq('ingest_state', 'tracks_done');
  const { data } = await (id ? q.eq('id', id) : q.ilike('name', name ?? '')).limit(1);
  const a = data?.[0];
  if (!a) { console.log('No tracks_done artist matched.'); return; }
  console.log(`${write ? '⚠ WRITING' : 'DRY RUN'} — ${a.name}`);
  const r = await fillDeezerGaps(db, a.id, { write, log: m => console.log(m) });
  if (!write) for (const t of r.titles) console.log(`    would add ${t}`);
  console.log(`=== ${write ? 'added' : 'would add'} ${r.added} · skipped ${JSON.stringify(r.skipped)}`);
}

if (process.argv[1]?.endsWith('deezer-gapfill.ts')) main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
