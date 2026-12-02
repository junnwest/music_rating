/**
 * export-audit-siblings.ts — for branch A7's independent check (docs/TASTE_MODEL_PLAN.md §13):
 * the CS269 RYM-audit albums (../cs269-certified-labeling/data/audit-key.json) with their
 * title/artist and up to 8 other tagged albums/EPs (with a cover) by the same primary artist,
 * the same sibling rule as the design-B sample.
 *
 * READ-ONLY (selects only, ANON key from env).
 *
 *   npx tsx --env-file=.env.local scripts/export-audit-siblings.ts
 *
 * Output (gitignored): lab/data/audit-siblings.json
 *   [{ album: {id, title, artist}, siblings: [{id, title, artist}, ...] }]
 */
import { createClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY missing from environment');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false } });
const ROOT = join(__dirname, '..', '..', '..');
const DATA = join(ROOT, 'lab', 'data');

interface Rg {
  id: string;
  title: string;
  primary_artist_id: string;
  genres: string[] | null;
  cover_url: string | null;
  artists: { name: string | null } | null;
}
const SEL = 'id, title, primary_artist_id, genres, cover_url, artists!release_groups_primary_artist_id_fkey(name)';

async function main() {
  const keyRows = JSON.parse(readFileSync(join(ROOT, '..', 'cs269-certified-labeling', 'data', 'audit-key.json'), 'utf8')) as { id: string }[];
  const ids = keyRows.map((k) => k.id);
  const { data, error } = await db.from('release_groups').select(SEL).in('id', ids);
  if (error) throw new Error(error.message);
  const albums = (data ?? []) as unknown as Rg[];
  const out = [];
  for (const a of albums) {
    const { data: sib, error: e2 } = await db
      .from('release_groups')
      .select(SEL)
      .eq('primary_artist_id', a.primary_artist_id)
      .in('release_group_type', ['album', 'ep'])
      .not('genres', 'is', null)
      .not('cover_url', 'is', null)
      .neq('id', a.id)
      .order('id')
      .limit(8);
    if (e2) throw new Error(e2.message);
    const name = (r: Rg) => r.artists?.name ?? '';
    out.push({
      album: { id: a.id, title: a.title, artist: name(a) },
      siblings: ((sib ?? []) as unknown as Rg[]).map((s) => ({ id: s.id, title: s.title, artist: name(s) })),
    });
  }
  writeFileSync(join(DATA, 'audit-siblings.json'), JSON.stringify(out, null, 1));
  console.log(`wrote ${out.length}/${ids.length} audit albums, ${out.reduce((n, o) => n + o.siblings.length, 0)} siblings`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
