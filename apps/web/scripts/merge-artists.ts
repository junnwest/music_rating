/**
 * Merge one artist row into another (same act held twice), in ONE transaction.
 *
 * WHY. MusicBrainz sometimes holds the same act as two entities with no relation between them: the
 * rapper J-Tong is "J-Tong" (Busan, 5 groups) and "JTONG" (1 group, the 2012 debut 모히칸과 맨발).
 * Each became its own artist row, so his page was split and the debut showed twice (found 2026-11-30).
 * Persona pairs (한국사람 / 최성) are NOT this: they are linked through artist_relations instead.
 *
 * What moves from --drop to --keep: release groups, recordings, releases, credits
 * (release_group_artists; a credit the keep row already has on the same group is dropped), MB/other
 * external ids (so a re-poll of either MBID lands on --keep), aliases (plus --drop's own name),
 * relations, similar-artist and taste-map rows (where --keep has none), ig_detected_releases. Then the
 * --drop row is deleted. Duplicate release groups that now sit side by side are left to the dedup
 * lane / dedup-by-duration.ts. Backs up both rows and every moved id first. Report-only without --apply.
 *
 *   npx tsx --env-file=.env.local scripts/merge-artists.ts --keep=<uuid> --drop=<uuid>
 *   npx tsx --env-file=.env.local scripts/merge-artists.ts --keep=<uuid> --drop=<uuid> --apply
 */
import * as fs from 'node:fs';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const KEEP = arg('--keep'), DROP = arg('--drop');
const APPLY = process.argv.includes('--apply');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function sql<T = any>(query: string): Promise<T[]> {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  const ref = process.env.NEXT_PUBLIC_SUPABASE_URL?.match(/https:\/\/([a-z0-9]+)\.supabase\.co/)?.[1];
  if (!token || !ref) throw new Error('SUPABASE_ACCESS_TOKEN / NEXT_PUBLIC_SUPABASE_URL required');
  for (let t = 0; t < 6; t++) {
    if (t) await new Promise(r => setTimeout(r, 5000 * 2 ** (t - 1)));
    const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    }).catch(() => null);
    if (!res) continue;
    if (res.ok) return (await res.json()) as T[];
    const body = await res.text();
    if (res.status < 500 && res.status !== 429) throw new Error(`query failed: ${res.status} ${body}`);
  }
  throw new Error('query failed after retries');
}

async function main() {
  if (!KEEP || !DROP || !UUID.test(KEEP) || !UUID.test(DROP) || KEEP === DROP) {
    console.error('Usage: --keep=<artist uuid> --drop=<artist uuid> [--apply]'); process.exit(1);
  }
  const rows = await sql(`select id, name, name_native, country, itunes_artist_id, cover_url from artists where id in ('${KEEP}','${DROP}')`);
  const keep = rows.find(r => r.id === KEEP), drop = rows.find(r => r.id === DROP);
  if (!keep || !drop) throw new Error('both artists must exist');
  const counts = (await sql(`select
      (select count(*) from release_groups where primary_artist_id='${DROP}') rgs,
      (select count(*) from recordings where primary_artist_id='${DROP}') recs,
      (select count(*) from releases where artist_id='${DROP}') rels,
      (select count(*) from release_group_artists where artist_id='${DROP}') credits,
      (select count(*) from artist_external_ids where artist_id='${DROP}') ext,
      (select count(*) from artist_aliases where artist_id='${DROP}') aliases,
      (select count(*) from taste_map_eras where artist_id='${DROP}') eras`))[0];
  console.log(`[merge-artists] "${drop.name}" (${DROP}) → "${keep.name}" (${KEEP})${APPLY ? '  *** APPLY ***' : '  (report only)'}`);
  console.log(`  moves: ${JSON.stringify(counts)}`);
  if (!APPLY) { console.log('  re-run with --apply'); return; }

  const backup = {
    at: new Date().toISOString(), keep, drop, counts,
    release_groups: await sql(`select id from release_groups where primary_artist_id='${DROP}'`),
    external_ids: await sql(`select * from artist_external_ids where artist_id='${DROP}'`),
    aliases: await sql(`select * from artist_aliases where artist_id='${DROP}'`),
  };
  const file = `scripts/data/merge-artists-backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`;
  fs.appendFileSync(file, JSON.stringify(backup) + '\n');

  const K = `'${KEEP}'`, D = `'${DROP}'`;
  await sql(`begin;
    update release_groups set primary_artist_id=${K} where primary_artist_id=${D};
    update recordings set primary_artist_id=${K} where primary_artist_id=${D};
    update releases set artist_id=${K} where artist_id=${D};
    delete from release_group_artists d where d.artist_id=${D}
      and exists (select 1 from release_group_artists k where k.release_group_id=d.release_group_id and k.artist_id=${K});
    update release_group_artists set artist_id=${K} where artist_id=${D};
    update artist_external_ids set artist_id=${K} where artist_id=${D};
    insert into artist_aliases (artist_id, alias, alias_norm, locale, script, primary_for_locale, source)
      select ${K}, alias, alias_norm, locale, script, false, source from artist_aliases where artist_id=${D}
      on conflict (artist_id, alias) do nothing;
    insert into artist_aliases (artist_id, alias, alias_norm, source)
      select ${K}, name, lower(name), 'merged' from artists where id=${D}
      on conflict (artist_id, alias) do nothing;
    insert into artist_relations (artist_id, related_artist_id, relation_type)
      select ${K}, related_artist_id, relation_type from artist_relations where artist_id=${D} and related_artist_id<>${K}
      on conflict do nothing;
    insert into artist_relations (artist_id, related_artist_id, relation_type)
      select artist_id, ${K}, relation_type from artist_relations where related_artist_id=${D} and artist_id<>${K}
      on conflict do nothing;
    update artist_similar set artist_id=${K} where artist_id=${D}
      and not exists (select 1 from artist_similar k where k.artist_id=${K} and k.source=artist_similar.source);
    update taste_map_eras set artist_id=${K} where artist_id=${D}
      and not exists (select 1 from taste_map_eras k where k.artist_id=${K} and k.user_id=taste_map_eras.user_id);
    update ig_detected_releases set famous_artist_id=${K} where famous_artist_id=${D};
    -- Fill keep's empty fields from drop. itunes_artist_id is UNIQUE, so drop releases it first.
    create temp table _drop on commit drop as
      select itunes_artist_id i, cover_url c, name_native n, country co from artists where id=${D};
    update artists set itunes_artist_id=null where id=${D};
    update artists k set itunes_artist_id=coalesce(k.itunes_artist_id, _drop.i),
                         cover_url=coalesce(k.cover_url, _drop.c),
                         name_native=coalesce(k.name_native, _drop.n),
                         country=coalesce(k.country, _drop.co)
      from _drop where k.id=${K};
    delete from artists where id=${D};
    commit;`);
  const left = (await sql(`select (select count(*) from artists where id=${D}) drop_left, (select count(*) from release_groups where primary_artist_id=${K}) keep_rgs`))[0];
  console.log(`  done: ${JSON.stringify(left)} · backup ${file}`);
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
