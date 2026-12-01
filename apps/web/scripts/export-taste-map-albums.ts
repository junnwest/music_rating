/**
 * export-taste-map-albums.ts — one user's stored taste-map layout plus the rated
 * albums behind each node, for design B branch A6 (docs/TASTE_MODEL_PLAN.md §8):
 * does audio distance agree with how the user's map is laid out?
 *
 * READ-ONLY (selects only, service key from env). Writes rating data to
 * lab/data/ (gitignored); keep it local.
 *
 *   npx tsx --env-file=.env.local scripts/export-taste-map-albums.ts [--user=zero]
 *
 * Output: lab/data/map-<user>.json
 *   { user, version, solvedAt, pinned: [nodeKey], positions: {nodeKey: [x,y,z]},
 *     albums: [{ id, artistId, title, artist, year, score, labels }] }
 * labels = taxonomy closure of the album's own tags (the tags comparator).
 */
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ancestorsOf, resolveGenre } from '../lib/genres/resolver';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from environment');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false } });
const USER = process.argv.find((a) => a.startsWith('--user='))?.slice(7) ?? 'zero';

async function main() {
  const { data: prof, error: pe } = await db.from('profiles').select('id').eq('username', USER).single();
  if (pe || !prof) throw new Error(`profile ${USER}: ${pe?.message}`);
  const uid = (prof as { id: string }).id;
  const [layout, pins, ratings] = await Promise.all([
    db.from('taste_map_layouts').select('positions, version, solved_at, lens').eq('user_id', uid),
    db.from('taste_map_pins').select('*').eq('user_id', uid),
    db
      .from('ratings')
      .select('release_group_id, score, release_groups(id, title, first_release_date, genres, primary_artist_id, artist_display, artists!release_groups_primary_artist_id_fkey(name))')
      .eq('user_id', uid)
      .not('score', 'is', null)
      .limit(1000),
  ]);
  for (const r of [layout, pins, ratings]) if (r.error) throw new Error(r.error.message);
  const rows = (layout.data ?? []) as { positions: Record<string, number[]>; version: number; solved_at: string; lens: string }[];
  const L = rows.find((r) => r.lens === 'sound') ?? rows[0];
  if (!L) throw new Error(`${USER} has no stored layout`);
  type RG = { id: string; title: string; first_release_date: string | null; genres: string[] | null; primary_artist_id: string | null; artist_display: string | null; artists: { name: string | null } | null };
  const albums = ((ratings.data ?? []) as unknown as { score: number; release_groups: RG | null }[])
    .filter((r) => r.release_groups?.primary_artist_id)
    .map((r) => {
      const g = r.release_groups!;
      const labels = new Set<string>();
      for (const t of g.genres ?? []) {
        const id = resolveGenre(t);
        if (id) for (const x of [id, ...ancestorsOf(id)]) labels.add(x);
      }
      return {
        id: g.id, artistId: g.primary_artist_id!, title: g.title, artist: g.artists?.name ?? g.artist_display ?? '',
        year: g.first_release_date?.slice(0, 4) ?? null, score: r.score, labels: [...labels].sort(),
      };
    });
  const pinnedKeys = ((pins.data ?? []) as { node_key?: string }[]).map((p) => p.node_key).filter(Boolean);
  const out = { user: USER, version: L.version, solvedAt: L.solved_at, lens: L.lens, pinned: pinnedKeys, positions: L.positions, albums };
  const dir = join(__dirname, '..', '..', '..', 'lab', 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `map-${USER}.json`), JSON.stringify(out));
  console.log(`${USER}: layout v${L.version} (${L.lens}, solved ${L.solved_at}), ${Object.keys(L.positions).length} nodes, ${pinnedKeys.length} pins, ${albums.length} rated albums`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
