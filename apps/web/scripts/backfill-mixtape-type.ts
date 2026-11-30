/**
 * Re-type existing release groups that MusicBrainz tags "Mixtape/Street" as 'mixtape'.
 *
 * mb-ingest maps the tag from now on (migration 20261125000000), and re-types on re-poll, but a re-poll
 * reaches an artist only every few weeks to months. This asks MusicBrainz's search for every
 * Mixtape/Street group (~19,000), one year at a time because the search API does not page deeply, and
 * updates the rows we hold by MBID.
 *
 * Same precedence as mbTypeToGroupType: a group also tagged Soundtrack, Compilation or Live keeps that
 * type. Only rows currently album/ep/other are touched. Report-only without --apply.
 *
 *   npx tsx --env-file=.env.local scripts/backfill-mixtape-type.ts            # report
 *   npx tsx --env-file=.env.local scripts/backfill-mixtape-type.ts --apply
 */
import { getDB } from './itunes-ingest-core';
import { mbTypeToGroupType } from './mb-ingest';

const APPLY = process.argv.includes('--apply');
const UA = 'sillajuku/1.0 ( admin@sillajuku.com )';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const db = getDB();

async function search(query: string, offset: number): Promise<{ count: number; groups: any[] } | null> {
  const url = `https://musicbrainz.org/ws/2/release-group?query=${encodeURIComponent(query)}&fmt=json&limit=100&offset=${offset}`;
  for (let t = 0; t < 8; t++) {
    await sleep(1100);
    const res = await fetch(url, { headers: { 'User-Agent': UA } }).catch(() => null);
    if (res?.ok) { const j = await res.json(); return { count: j.count ?? 0, groups: j['release-groups'] ?? [] }; }
    await sleep(5000 * (t + 1)); // 503 throttle (shared with any other MB client on this IP)
  }
  // A page we couldn't read only means those groups keep their current type; never fatal.
  console.warn(`  [mixtape] gave up on ${query} @${offset}`);
  return null;
}

async function main() {
  const mbids = new Set<string>();
  const year = new Date().getFullYear();
  // Per-year slices, plus everything without a date.
  const slices = [...Array.from({ length: year - 1949 }, (_, i) => `firstreleasedate:${1950 + i}`), 'NOT firstreleasedate:[* TO *]', 'firstreleasedate:[* TO 1949]'];
  // MB search stops paging at offset 500 (every busy year failed there on the first run), so a slice
  // with more than 500 hits is re-run one month at a time.
  const runSlice = async (s: string): Promise<number> => {
    const q = `secondarytype:"mixtape/street" AND ${s}`;
    let offset = 0, count = Infinity;
    while (offset < count && offset < 500) {
      const r = await search(q, offset);
      if (!r) break;
      count = r.count;
      for (const g of r.groups) {
        const t = mbTypeToGroupType(g['primary-type'] ?? null, g['secondary-types'] ?? []);
        if (t === 'mixtape') mbids.add(g.id);
      }
      if (!r.groups.length) break;
      offset += r.groups.length;
    }
    return count;
  };
  for (const s of slices) {
    const count = await runSlice(s);
    const y = s.match(/^firstreleasedate:(\d{4})$/)?.[1];
    if (count > 500 && y) {
      for (let m = 1; m <= 12; m++) {
        const mm = String(m).padStart(2, '0');
        const last = new Date(Number(y), m, 0).getDate();
        await runSlice(`firstreleasedate:[${y}-${mm}-01 TO ${y}-${mm}-${last}]`);
      }
    } else if (count > 500) console.warn(`  [mixtape] ${s}: ${count} hits, only the first 500 reachable`);
  }
  console.log(`[mixtape] MusicBrainz Mixtape/Street groups (mixtape by our precedence): ${mbids.size}`);

  const ids = [...mbids];
  let held = 0, updated = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data, error } = await db.from('release_groups').select('id, release_group_type')
      .in('mb_release_group_id', chunk).in('release_group_type', ['album', 'ep', 'other']);
    if (error) throw new Error(error.message);
    held += data?.length ?? 0;
    if (APPLY && data?.length) {
      const { error: upErr, count } = await db.from('release_groups').update({ release_group_type: 'mixtape' }, { count: 'exact' })
        .in('id', data.map(r => r.id)).in('release_group_type', ['album', 'ep', 'other']);
      if (upErr) throw new Error(upErr.message);
      updated += count ?? 0;
    }
  }
  console.log(`[mixtape] held as album/ep/other: ${held}${APPLY ? ` · re-typed ${updated}` : ' (report only — re-run with --apply)'}`);
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
