/**
 * Cleanup for the Spotify recency lane's wrong-artist ingests (found 2026-12-01: a Spanish-language
 * "Jul" put 9 singles on the French rapper Jul's page). The lane now checks identity before ingesting
 * (discover-spotify-recency.ts, IDENTITY GATE); this re-checks the Spotify rows it added before that.
 *
 * Per artist holding source='spotify' groups:
 *   1. the Spotify artist id those groups came from (album lookup of a held releases.spotify_id;
 *      the majority primary artist when they disagree),
 *   2. that artist's Spotify discography,
 *   3. the same evidence rule as the Apple lanes (itunes-identity.ts) against the groups we hold from
 *      OTHER sources: a shared non-self-titled title, or a shared record (date ±3 d, track count).
 * Not proven → the artist's Spotify-sourced groups are marked remove. An artist with no
 * non-Spotify groups can't be checked and is kept (reported as "no base").
 *
 * TWO STEPS, so Jun sees the list first:
 *   npx tsx --env-file=.env.local scripts/audit-spotify-identity.ts                 # report → --out
 *   npx tsx --env-file=.env.local scripts/audit-spotify-identity.ts --apply-from=scripts/data/spotify-identity-report.jsonl
 * Apply deletes only groups with no user data (rating, review, list/mix item, pin, save), backing
 * each up to scripts/data/spotify-identity-backup-<date>.jsonl first.
 *
 * Spotify throttles this app hard and shares its circuit with the live site: the run stops (and
 * resumes from --out next time) as soon as the circuit opens, so a blocked call never reads as "unproven".
 */
import * as fs from 'node:fs';
import { getDB } from './spotify-ingest-core';
import { fetchAlbum, fetchDiscography, SpotifyBlockedError } from './spotify-client';
import { spotifyCircuitRemainingMs } from './spotify-circuit';
import { appleIdentityEvidence, identityProven } from './itunes-identity';
import { hasNoUserData } from './junk-rule';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const OUT = arg('--out') ?? 'scripts/data/spotify-identity-report.jsonl';
const APPLY_FROM = arg('--apply-from');
const LIMIT = Number(arg('--limit') ?? Infinity);
const db = getDB();

interface Row {
  artistId: string; artist: string; spotifyArtistId: string | null; remove: boolean; reason: string;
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

async function report() {
  const done = new Set(fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).artistId) : []);
  const sp = await allPages<any>(from => db.from('release_groups').select('id, title, first_release_date, primary_artist_id, releases(spotify_id)')
    .eq('source', 'spotify').order('id').range(from, from + 999));
  const byArtist = new Map<string, any[]>();
  for (const g of sp) byArtist.set(g.primary_artist_id, [...(byArtist.get(g.primary_artist_id) ?? []), g]);
  const todo = [...byArtist.keys()].filter(id => !done.has(id)).slice(0, LIMIT);
  console.log(`[spotify-identity] ${todo.length} artist(s) to check (${done.size} already in ${OUT})`);
  const tally: Record<string, number> = {};
  for (const artistId of todo) {
    if ((await spotifyCircuitRemainingMs()) > 0) { console.log('[spotify-identity] Spotify circuit open — stopping; re-run later to resume'); break; }
    const groups = byArtist.get(artistId)!;
    const { data: a } = await db.from('artists').select('name, name_native').eq('id', artistId).maybeSingle();
    const { data: base } = await db.from('release_groups').select('title, native_title, first_release_date, source, releases(total_tracks)')
      .eq('primary_artist_id', artistId).or('source.is.null,source.neq.spotify');
    const rec = (remove: boolean, reason: string, spotifyArtistId: string | null, shared: string[] = [], byRecord = 0): Row => ({
      artistId, artist: a?.name ?? '', spotifyArtistId, remove, reason, shared, byRecord,
      groups: groups.map(g => ({ id: g.id, title: g.title, date: g.first_release_date })), at: new Date().toISOString(),
    });
    let row: Row;
    if (!base?.length) row = rec(false, 'no base (no non-Spotify groups to compare)', null);
    else {
      // Which Spotify artist the rows came from: look up up to 3 held albums, take the majority.
      const ids = [...new Set(groups.flatMap(g => (g.releases ?? []).map((r: any) => r.spotify_id)).filter(Boolean))].slice(0, 3) as string[];
      const tally2 = new Map<string, number>();
      for (const id of ids) { const al = await fetchAlbum(id); const x = al?.artists?.[0]?.id; if (x) tally2.set(x, (tally2.get(x) ?? 0) + 1); }
      const spId = [...tally2.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
      if ((await spotifyCircuitRemainingMs()) > 0) { console.log('[spotify-identity] Spotify circuit open — stopping; re-run later to resume'); break; }
      if (!spId) row = rec(false, 'Spotify album lookup failed (kept)', null);
      else {
        const disc = (await fetchDiscography(spId)).filter(al => al.artists.some(x => x.id === spId));
        if ((await spotifyCircuitRemainingMs()) > 0) { console.log('[spotify-identity] Spotify circuit open — stopping; re-run later to resume'); break; }
        const ev = appleIdentityEvidence([a?.name, a?.name_native], base.map((o: any) => ({
          titles: [o.title, o.native_title].filter(Boolean), date: o.first_release_date,
          tracks: Math.max(0, ...((o.releases ?? []) as { total_tracks: number | null }[]).map(x => x.total_tracks ?? 0)),
        })), disc.map(al => ({ title: al.name, date: al.release_date_precision === 'day' ? al.release_date : null, tracks: al.total_tracks ?? 0 })));
        row = !disc.length ? rec(false, 'empty Spotify discography (kept)', spId)
            : identityProven(ev) ? rec(false, 'proven', spId, ev.shared, ev.byRecord)
            : rec(true, ev.selfTitledOnly ? 'not proven (self-titled match only)' : 'not proven: no shared title or record', spId, ev.shared, ev.byRecord);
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

(APPLY_FROM ? apply(APPLY_FROM) : report()).then(() => process.exit(0)).catch(e => {
  if (e instanceof SpotifyBlockedError) { console.log('[spotify-identity] Spotify blocked — stopping; re-run later to resume'); process.exit(0); }
  console.error(e); process.exit(1);
});
