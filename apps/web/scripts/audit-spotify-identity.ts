/**
 * Cleanup for the Spotify recency lane's wrong-artist ingests (found 2026-12-01: a Spanish-language
 * "Jul" put 9 singles on the French rapper Jul's page). The lane now checks identity before ingesting
 * (discover-spotify-recency.ts, IDENTITY GATE); this re-checks the Spotify rows it added before that.
 *
 * CHECKED THROUGH DEEZER, NOT SPOTIFY. Spotify blocks this app for 24 h after ~15 requests, and that
 * block is shared with the live site (2026-12-02), so a 292-artist audit via Spotify is not possible.
 * Deezer is the stand-in for "which artist is this release by":
 *   1. each Spotify-sourced title (up to 4 per artist) is looked up on Deezer; hits with the same title
 *      credited to a name we hold for the artist (name, native name, aliases) give candidate Deezer artists,
 *   2. each candidate's Deezer discography goes through the same evidence rule as the Apple lanes
 *      (itunes-identity.ts) against the groups we hold from OTHER sources: a shared non-self-titled
 *      title, or a shared record (date ±3 d, track count),
 *   3. any candidate proven → keep. Candidates found but none proven → the artist's Spotify-sourced
 *      groups are marked remove. Not on Deezer under our names, or no non-Spotify groups → kept, reported.
 * Conservative by design: a Deezer page mixing two same-name acts proves itself, so this can miss bad
 * rows, but it doesn't remove an artist's real releases on a guess.
 *
 * TWO STEPS, so Jun sees the list first:
 *   npx tsx --env-file=.env.local scripts/audit-spotify-identity.ts                 # report → --out
 *   npx tsx --env-file=.env.local scripts/audit-spotify-identity.ts --apply-from=scripts/data/spotify-identity-report.jsonl
 * Apply deletes only groups with no user data (rating, review, list/mix item, pin, save), backing
 * each up to scripts/data/spotify-identity-backup-<date>.jsonl first.
 */
import * as fs from 'node:fs';
import { getDB } from './spotify-ingest-core';
import { searchAlbumsByTitle, searchAlbums, artistAlbums } from './deezer-client';
import { appleIdentityEvidence, identityProven } from './itunes-identity';
import { hasNoUserData, streamingArtist } from './junk-rule';
import { albumKey } from './itunes-client';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const OUT = arg('--out') ?? 'scripts/data/spotify-identity-report.jsonl';
const APPLY_FROM = arg('--apply-from');
const LIMIT = Number(arg('--limit') ?? Infinity);
const db = getDB();

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const titleKey = (t: string) => norm(albumKey(t));

interface Row {
  artistId: string; artist: string; deezerArtistIds: number[]; remove: boolean; reason: string;
  shared: string[]; byRecord: number; groups: { id: string; title: string; date: string | null }[]; at: string;
}

async function allPages<T>(q: (from: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

/** Spotify-sourced groups by artist. Starts from releases.spotify_id (UNIQUE, so indexed): filtering
 *  release_groups by `source` scans all ~840k rows and times out under pipeline load (2026-12-02). */
async function spotifyGroupsByArtist() {
  const rels = await allPages<any>(from => db.from('releases').select('release_group_id')
    .not('spotify_id', 'is', null).order('spotify_id').range(from, from + 999));
  const gids = [...new Set(rels.map(r => r.release_group_id).filter(Boolean))] as string[];
  const byArtist = new Map<string, any[]>();
  for (let i = 0; i < gids.length; i += 100) {
    const { data, error } = await db.from('release_groups').select('id, title, first_release_date, primary_artist_id')
      .in('id', gids.slice(i, i + 100)).eq('source', 'spotify');
    if (error) throw new Error(error.message);
    for (const g of data ?? []) byArtist.set(g.primary_artist_id, [...(byArtist.get(g.primary_artist_id) ?? []), g]);
  }
  return byArtist;
}

async function report() {
  const done = new Set(fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).artistId) : []);
  const byArtist = await spotifyGroupsByArtist();
  const todo = [...byArtist.keys()].filter(id => !done.has(id)).slice(0, LIMIT);
  console.log(`[spotify-identity] ${todo.length} artist(s) to check (${done.size} already in ${OUT})`);
  const tally: Record<string, number> = {};
  for (const artistId of todo) {
    const groups = byArtist.get(artistId)!;
    const { data: a } = await db.from('artists').select('name, name_native').eq('id', artistId).maybeSingle();
    const { data: base } = await db.from('release_groups').select('title, native_title, first_release_date, source, releases(total_tracks)')
      .eq('primary_artist_id', artistId).or('source.is.null,source.neq.spotify');
    const rec = (remove: boolean, reason: string, deezerArtistIds: number[] = [], shared: string[] = [], byRecord = 0): Row => ({
      artistId, artist: a?.name ?? '', deezerArtistIds, remove, reason, shared, byRecord,
      groups: groups.map(g => ({ id: g.id, title: g.title, date: g.first_release_date })), at: new Date().toISOString(),
    });
    let row: Row;
    if (!base?.length) row = rec(false, 'no base (no non-Spotify groups to compare)');
    else {
      const names = (await streamingArtist(db, artistId)).names;
      const want = new Set(names.map(norm).filter(Boolean));
      const cands = new Set<number>();
      for (const g of groups.slice(0, 4)) {
        const k = titleKey(g.title);
        for (const h of await searchAlbumsByTitle(g.title, 100).catch(() => []))
          if (titleKey(h.title) === k && want.has(norm(h.artistName)) && h.artistId) cands.add(h.artistId);
        if (cands.size) continue;
        for (const n of names.slice(0, 3)) { // the fielded form finds some the plain one ranks away
          for (const h of await searchAlbums(n, g.title, 10).catch(() => []))
            if (titleKey(h.title) === k && want.has(norm(h.artist))) {
              for (const x of await searchAlbumsByTitle(h.title, 100).catch(() => [])) if (x.id === h.id && x.artistId) cands.add(x.artistId);
            }
        }
      }
      if (!cands.size) row = rec(false, 'undetermined: not on Deezer under our names (kept)');
      else {
        const ours = base.map((o: any) => ({
          titles: [o.title, o.native_title].filter(Boolean), date: o.first_release_date,
          tracks: Math.max(0, ...((o.releases ?? []) as { total_tracks: number | null }[]).map(x => x.total_tracks ?? 0)),
        }));
        let best: { shared: string[]; byRecord: number; selfTitledOnly: boolean } | null = null, proven = false;
        for (const id of cands) {
          const albums = await artistAlbums(id, 100).catch(() => null);
          if (!albums) continue;
          const ev = appleIdentityEvidence([a?.name, a?.name_native], ours, albums.map(x => ({ title: x.title, date: x.releaseDate, tracks: x.nbTracks })));
          if (!best || ev.shared.length + ev.byRecord > best.shared.length + best.byRecord) best = ev;
          if (identityProven(ev)) { proven = true; break; }
        }
        row = !best ? rec(false, 'Deezer discography lookup failed (kept)', [...cands])
            : proven ? rec(false, 'proven (Deezer)', [...cands], best.shared, best.byRecord)
            : rec(true, best.selfTitledOnly ? 'not proven (self-titled match only)' : 'not proven: no shared title or record', [...cands], best.shared, best.byRecord);
      }
    }
    fs.appendFileSync(OUT, JSON.stringify(row) + '\n');
    tally[`${row.remove ? 'REMOVE' : 'keep'}: ${row.reason}`] = (tally[`${row.remove ? 'REMOVE' : 'keep'}: ${row.reason}`] ?? 0) + 1;
    if (row.remove) console.log(`  - ${row.artist}: ${row.groups.length} group(s) e.g. ${row.groups.slice(0, 3).map(g => `"${g.title}"`).join(', ')}`);
  }
  console.log(`[spotify-identity] ${JSON.stringify(tally, null, 1)}\n  report → ${OUT}  (delete with --apply-from=${OUT})`);
}

async function apply(file: string) {
  const latest = new Map(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Row).map(r => [r.artistId, r]));
  const rm = [...latest.values()].filter(r => r.remove).flatMap(r => r.groups.map(g => ({ r, g }))).slice(0, LIMIT);
  const backup = `scripts/data/spotify-identity-backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`;
  console.log(`[spotify-identity] APPLY: ${rm.length} group(s); backup ${backup}`);
  let deleted = 0, kept = 0;
  for (const { r, g } of rm) {
    const { data: row } = await db.from('release_groups').select('*, releases(*)').eq('id', g.id).maybeSingle();
    if (!row) continue;
    if (row.source !== 'spotify') { kept++; console.log(`  ~ kept "${g.title}" (${r.artist}): no longer Spotify-sourced`); continue; }
    if (!(await hasNoUserData(db, g.id))) { kept++; console.log(`  ~ kept "${g.title}" (${r.artist}): has user data`); continue; }
    fs.appendFileSync(backup, JSON.stringify({ at: new Date().toISOString(), verdict: { ...r, groups: undefined }, row }) + '\n');
    const { error } = await db.from('release_groups').delete().eq('id', g.id);
    if (error) console.warn(`  ! ${g.title}: ${error.message}`); else deleted++;
  }
  console.log(`[spotify-identity] done: DELETED ${deleted}, kept ${kept}, backup ${backup}`);
}

(APPLY_FROM ? apply(APPLY_FROM) : report()).then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
