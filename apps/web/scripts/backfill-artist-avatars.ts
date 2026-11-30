/**
 * Work Item E — artist avatars. artists.cover_url is 0/2641 populated. Deezer exposes artist
 * pictures with no auth, so we match each artist by name and store picture_xl.
 *
 * Match guard: Deezer candidate's name must equal the artist's name OR name_native after
 * normalization (lowercase + strip non-alphanumerics, Unicode-aware so Hangul survives), AND (since
 * 2026-11-30) the candidate's Deezer discography must prove it is OUR artist: a shared title that isn't
 * self-titled, or a shared record (date within 3 days, same track count) — the rule of
 * itunes-identity.ts. Name alone put a drag performer's face on BLACKPINK's ROSÉ: Deezer has several
 * "Rosé"s and the most-followed same-name match won. Among proven candidates the most fans wins.
 * Artists with no release of their own are skipped (nothing to prove against). Unproven = left null.
 * APPEND-ONLY: only writes where cover_url IS NULL — except --recheck.
 *
 * --recheck re-verifies avatars already stored from Deezer: finds the candidate that owns the stored
 * picture, and if it isn't proven, swaps in a proven candidate's picture or clears it (null shows the
 * placeholder, which beats a stranger's face; only with --clear-unproven). Report-only with --dry-run.
 *
 *   npx tsx --env-file=.env.local scripts/backfill-artist-avatars.ts --dry-run --limit=20
 *   npx tsx --env-file=.env.local scripts/backfill-artist-avatars.ts            # full run
 *   npx tsx --env-file=.env.local scripts/backfill-artist-avatars.ts --recheck --dry-run --limit=200
 */
import { getDB } from './itunes-ingest-core';
import { searchArtists as dzSearchArtists, artistAlbums as dzArtistAlbums, type DzArtist } from './deezer-client';
import { appleIdentityEvidence, identityProven } from './itunes-identity';
import { readFileSync, writeFileSync, existsSync } from 'fs';

const db = getDB();
const STATE = `${__dirname}/backfill-artist-avatars-state.json`;
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const RECHECK = args.includes('--recheck');
// Clearing is opt-in: "no Deezer candidate proven" is not proof the face is wrong (a 150-artist sample
// had 16 such, several plainly right: 楊宗緯, Ungu, whose Deezer titles just don't match ours).
const CLEAR_UNPROVEN = args.includes('--clear-unproven');
const ONLY = (() => { const x = args.find(v => v.startsWith('--artist=')); return x ? x.slice('--artist='.length) : null; })();
const LIMIT = (() => { const a = args.find(x => x.startsWith('--limit=')); return a ? parseInt(a.split('=')[1], 10) : Infinity; })();
// Optional pre-ordered id list. The default ordering below sorts by `popularity`, which is
// 0/68,153 populated (a dead Spotify column — Spotify was retired from data collection), so it is
// effectively random and has never actually put famous artists first. An ids file lets the caller
// supply a real priority order; scripts/data/avatar-priority.json is built from critic scores,
// user ratings and discography size, and excludes the 45,319 artists with no releases at all
// (credit stubs, where an exact-name Deezer match is most likely to attach the wrong face).
const IDS_FILE = (() => { const a = args.find(x => x.startsWith('--ids-file=')); return a ? a.split('=').slice(1).join('=') : null; })();

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function loadState(): Set<string> { try { return new Set(existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')).done : []); } catch { return new Set(); } }
function saveState(s: Set<string>) { writeFileSync(STATE, JSON.stringify({ done: [...s] }, null, 0)); }

/** Our own releases, as identity evidence. Empty = nothing to prove against. */
async function ourReleases(artistId: string) {
  const { data } = await db.from('release_groups')
    .select('title, native_title, first_release_date, releases(total_tracks)').eq('primary_artist_id', artistId);
  return (data ?? []).map((g: any) => ({
    titles: [g.title, g.native_title].filter(Boolean) as string[], date: g.first_release_date as string | null,
    tracks: Math.max(0, ...((g.releases ?? []) as any[]).map(r => r.total_tracks ?? 0)),
  }));
}
/** Is this Deezer artist ours? Same evidence rule as Apple ids (itunes-identity.ts). */
async function provenDeezer(a: { name: string; name_native: string | null }, ours: Awaited<ReturnType<typeof ourReleases>>, c: DzArtist): Promise<boolean> {
  if (!ours.length) return false;
  const albums = await dzArtistAlbums(c.id, 100);
  await sleep(150);
  const ev = appleIdentityEvidence([a.name, a.name_native], ours, albums.map(x => ({ title: x.title, date: x.releaseDate, tracks: x.nbTracks })));
  return identityProven(ev);
}
const picKey = (u: string | null | undefined) => (u ?? '').match(/images\/artist\/([0-9a-f]+)\//)?.[1] ?? null;

async function recheck() {
  const rows: { id: string; name: string; name_native: string | null; cover_url: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('artists').select('id, name, name_native, cover_url')
      .like('cover_url', '%dzcdn.net/images/artist/%').eq(ONLY ? 'name' : 'ingest_state', ONLY ?? 'tracks_done')
      .order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as any[]));
    if (!data || data.length < 1000) break;
  }
  const todo = Number.isFinite(LIMIT) ? rows.slice(0, LIMIT) : rows;
  console.log(`[avatars] recheck ${todo.length} of ${rows.length} Deezer avatars${DRY ? '  [DRY RUN]' : ''}`);
  let ok = 0, swapped = 0, cleared = 0, unknown = 0, n = 0;
  for (const a of todo) {
    n++;
    await sleep(150);
    const targets = [norm(a.name), norm(a.name_native)].filter(Boolean);
    const cands = (await dzSearchArtists(a.name, 10).catch(() => [])).filter(c => c.picture && targets.includes(norm(c.name)));
    const ours = await ourReleases(a.id);
    if (!ours.length || !cands.length) { unknown++; continue; }
    // Work from the PROVEN candidate, not the stored picture's owner: Deezer search may no longer
    // surface whoever owns the stored picture (ROSÉ's came from an act that has since dropped out of
    // the results), and the proven artist's current picture is what belongs here either way.
    let proven: DzArtist | null = null;
    for (const c of [...cands].sort((x, y) => y.nbFan - x.nbFan)) {
      if (await provenDeezer(a, ours, c)) { proven = c; break; }
    }
    const owner = cands.find(c => picKey(c.picture) === picKey(a.cover_url)) ?? null;
    if (proven && picKey(proven.picture) === picKey(a.cover_url)) { ok++; continue; }
    if (!proven && !owner) { unknown++; continue; } // can't tell whose the stored picture is: leave it
    if (!proven && !CLEAR_UNPROVEN) { unknown++; console.log(`  ? ${a.name}: no Deezer candidate proven; kept (--clear-unproven to clear)`); continue; }
    let replacement: DzArtist | null = proven;
    if (replacement) swapped++; else cleared++;
    console.log(`  ✗ ${a.name}: stored picture ${owner ? `is Deezer "${owner.name}" (${owner.id})` : 'belongs to no proven candidate'} → ${replacement ? `swap to proven ${replacement.id} (${replacement.nbFan} fans)` : 'clear (no candidate proven)'}`);
    if (!DRY) {
      const { error } = await db.from('artists').update({ cover_url: replacement?.picture ?? null }).eq('id', a.id).eq('cover_url', a.cover_url);
      if (error) console.warn(`  ! ${a.name}: ${error.message}`);
    }
    if (n % 100 === 0) console.log(`  ${n}/${todo.length} ok=${ok} swapped=${swapped} cleared=${cleared} unknown=${unknown}`);
  }
  console.log(`[avatars] recheck DONE — ${n} checked: ok ${ok}, swapped ${swapped}, cleared ${cleared}, unverifiable ${unknown}`);
}

async function main() {
  if (RECHECK) return recheck();
  const done = loadState();
  const PAGE = 1000;
  let artists: { id: string; name: string; name_native: string | null }[] = [];
  if (IDS_FILE) {
    // Preserve the file's order exactly — it IS the priority. Fetch in batches of 100 (a few
    // hundred UUIDs overflows the PostgREST request URL and returns nothing), then re-sort back
    // into file order, since the DB returns each batch in arbitrary order.
    const ids: string[] = JSON.parse(readFileSync(IDS_FILE, 'utf8'));
    const pending = ids.filter(id => !done.has(id));
    const rank = new Map(pending.map((id, i) => [id, i]));
    const want = Number.isFinite(LIMIT) ? pending.slice(0, LIMIT) : pending;
    for (let i = 0; i < want.length; i += 100) {
      const { data, error } = await db.from('artists')
        .select('id, name, name_native').is('cover_url', null).in('id', want.slice(i, i + 100));
      if (error) { console.error(`fetch error: ${error.message}`); break; }
      artists.push(...(data as any[] ?? []));
    }
    artists.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  } else {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('artists')
        .select('id, name, name_native')
        .is('cover_url', null)
        .order('popularity', { ascending: false, nullsFirst: false })
        // STABLE TIE-BREAK -- popularity is NULL or equal across most rows, and an .order() that
        // does not uniquely determine the sort lets Postgres return ties in a different order per
        // page, so .range() skips some rows and repeats others. The CAA cover pass shipped with this
        // bug and left ~47,000 release groups never fetched while reporting them processed.
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) { console.error('fetch error:', error.message); break; }
      if (!data?.length) break;
      artists.push(...(data as any[]));
      if (data.length < PAGE) break;
    }
  }
  artists = artists.filter(a => !done.has(a.id));
  if (artists.length > LIMIT) artists = artists.slice(0, LIMIT);
  console.log(`[avatars] ${artists.length} artists missing a cover${DRY ? '  [DRY RUN]' : ''}`);

  let matched = 0, miss = 0, processed = 0;
  for (const a of artists) {
    await sleep(150);
    const targets = [norm(a.name), norm(a.name_native)].filter(Boolean);
    let pic: string | null = null, picName = '';
    try {
      const cands = await dzSearchArtists(a.name, 5);
      const hits = cands.filter(c => c.picture && targets.includes(norm(c.name)))
                        .sort((x, y) => y.nbFan - x.nbFan);
      const ours = hits.length ? await ourReleases(a.id) : [];
      for (const h of hits) {
        if (await provenDeezer(a, ours, h)) { pic = h.picture; picName = h.name; break; }
      }
    } catch { /* network blip → treat as miss, retry next run */ }
    processed++;
    if (pic) {
      matched++;
      if (DRY) console.log(`  ✓ ${a.name.padEnd(24)} → Deezer "${picName}"`);
      else {
        const { error } = await db.from('artists').update({ cover_url: pic }).eq('id', a.id).is('cover_url', null);
        if (error) console.warn(`  ! ${a.name}: ${error.message}`);
      }
    } else { miss++; if (DRY) console.log(`  ✗ ${a.name}`); }
    done.add(a.id);
    if (processed % 100 === 0) { if (!DRY) saveState(done); console.log(`  ${processed}/${artists.length}  matched=${matched} miss=${miss} (${(100*matched/processed).toFixed(0)}%)`); }
  }
  if (!DRY) saveState(done);
  console.log(`[avatars] DONE — processed ${processed}, matched ${matched}, miss ${miss} (${(100*matched/Math.max(processed,1)).toFixed(0)}%)`);
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
