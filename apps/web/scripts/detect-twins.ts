/**
 * Detect duplicate release groups catalogue-wide with the twin rule (twin-match.ts), for the pipeline's
 * daily dedup lane (DEDUP_AUTO_APPLY=1 merges them; decided 2026-11-24).
 *
 * Ingest now prevents most twins (mb-ingest pickTwin / pickMbDuplicate, itunes-ingest-core
 * foldIntoDurationTwin). This catches what still slips through: paths without durations at write
 * time, rows written before the guards existed, and MusicBrainz adding a group after we hold Apple's.
 *
 * Pairs: same primary artist, same track count, compatible dates (±45 d, or the same year when one is
 * a year-only `-01-01`), neither a compilation; then in code: durations agree both ways, sameRecordEvidence
 * (translation across scripts, or tracklists line up), no edition word on one side only, and each row in
 * exactly one pair. The same rule merged ~2,800 pairs on 2026-11-24 after measurement and review.
 *
 * Writes the merge list (one "keepCandidate,other" pair per line, for dedup-by-duration --ids-file,
 * which picks the actual survivor, moves ratings and records dropped MBIDs) and a JSON backup of
 * every row in it, BEFORE anything is merged.
 *
 *   npx tsx --env-file=.env.local scripts/detect-twins.ts                  # writes the list + backup
 *   npx tsx --env-file=.env.local scripts/detect-twins.ts --since-days=3   # only pairs touching recent rows
 */
import * as fs from 'node:fs';
import { getDB } from './itunes-ingest-core';
import { durationsMatch, sameRecordEvidence, editionMismatch } from './twin-match';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const SINCE_DAYS = arg('--since-days') ? Number(arg('--since-days')) : null;
const OUT = arg('--out') ?? 'scripts/data/twins-to-merge.txt';
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const BACKUP = arg('--backup') ?? `scripts/data/twins-backup-${stamp}.json`;
const db = getDB();

async function sql<T>(query: string, attempt = 0): Promise<T[]> {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  const ref = process.env.NEXT_PUBLIC_SUPABASE_URL?.match(/https:\/\/([a-z0-9]+)\.supabase\.co/)?.[1];
  if (!token || !ref) throw new Error('SUPABASE_ACCESS_TOKEN / NEXT_PUBLIC_SUPABASE_URL required');
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 6) {
    await new Promise(r => setTimeout(r, 5_000 * 2 ** attempt));
    return sql<T>(query, attempt + 1);
  }
  if (!res.ok) throw new Error(`query failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as T[];
}

async function main() {
  const recent = SINCE_DAYS ? `and (i.created_at > now() - interval '${SINCE_DAYS} days' or m.created_at > now() - interval '${SINCE_DAYS} days')` : '';
  // RELEASE-DAY CLUSTERS are excluded: an artist with 3+ releases of the same length on one date
  // (初星学園 ships one "-Solo Version Album-" per member over identical backing tracks) matches on
  // every signal while each release is distinct. A sampled false positive, 2026-11-25.
  const pairs = await sql<{ a: string; b: string; ta: string; tb: string; da: string; db: string }>(`
    set statement_timeout = '300s';
    with g as (
      select g.id, g.primary_artist_id art, g.first_release_date d, g.title, g.created_at,
             (select max(total_tracks) from releases r where r.release_group_id = g.id) n
        from release_groups g
       where g.first_release_date is not null and g.release_group_type <> 'compilation'),
    cl as (select art, d, n from g group by art, d, n having count(*) >= 3)
    select i.id a, m.id b, i.title ta, m.title tb, i.d::text da, m.d::text db
      from g i join g m on m.art = i.art and m.id > i.id and i.n = m.n and i.n >= 1
       and not exists (select 1 from cl where cl.art = i.art and cl.n = i.n and (cl.d = i.d or cl.d = m.d))
       and (abs(m.d - i.d) <= 45
            or (extract(year from m.d) = extract(year from i.d)
                and (to_char(m.d, 'MM-DD') = '01-01' or to_char(i.d, 'MM-DD') = '01-01')))
     ${recent}`);
  console.log(`[twins] ${pairs.length} candidate pair(s)`);

  const ids = [...new Set(pairs.flatMap(p => [p.a, p.b]))];
  const tracks = new Map<string, { d: (number | null)[]; t: string[] }[]>();
  for (let i = 0; i < ids.length; i += 40) {
    const { data, error } = await db.from('releases')
      .select('release_group_id, release_tracks(position, recordings(duration_ms, title))').in('release_group_id', ids.slice(i, i + 40));
    if (error) throw new Error(error.message);
    for (const r of data as any[]) {
      const tr = [...(r.release_tracks ?? [])].sort((x: any, y: any) => x.position - y.position);
      const list = tracks.get(r.release_group_id) ?? [];
      list.push({ d: tr.map((x: any) => x.recordings?.duration_ms ?? null), t: tr.map((x: any) => x.recordings?.title ?? '') });
      tracks.set(r.release_group_id, list);
    }
  }
  const ok = pairs.filter(p => {
    if (editionMismatch(p.ta, p.tb)) return false;
    const A = tracks.get(p.a) ?? [], B = tracks.get(p.b) ?? [];
    return A.some(x => B.some(y => durationsMatch(x.d, y.d) && sameRecordEvidence(p.ta, p.tb, x.t, y.t, p.da, p.db)));
  });
  const n = new Map<string, number>();
  for (const p of ok) for (const id of [p.a, p.b]) n.set(id, (n.get(id) ?? 0) + 1);
  const final = ok.filter(p => n.get(p.a) === 1 && n.get(p.b) === 1);
  console.log(`[twins] confirmed ${ok.length} · one-to-one ${final.length}`);

  if (final.length) {
    const rows = await sql<any>(`select rg.*, (select json_agg(r) from releases r where r.release_group_id = rg.id) releases
      from release_groups rg where rg.id in (${final.flatMap(p => [p.a, p.b]).map(i => `'${i}'`).join(',')})`);
    fs.writeFileSync(BACKUP, JSON.stringify(rows, null, 1));
  }
  fs.writeFileSync(OUT, final.map(p => `${p.a},${p.b}`).join('\n'));
  console.log(`[twins] ${final.length} set(s) → ${OUT}${final.length ? ` · backup ${BACKUP}` : ''}`);
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
