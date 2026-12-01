/**
 * export-encoder-texts.ts — titles and artist names for the design B sample
 * (lab/data/encoder-sample.jsonl), for the leak-free text test in
 * docs/TASTE_MODEL_PLAN.md §7: does "title by artist" WITHOUT the genre tags carry
 * genre signal beyond the artist prior? jina's stored vectors embedded the tags
 * too, so they can't answer that.
 *
 * READ-ONLY (selects only, service key from env).
 *
 *   npx tsx --env-file=.env.local scripts/export-encoder-texts.ts
 *
 * Output (gitignored): lab/data/encoder-texts.jsonl, one row per sample row, same order:
 *   { id, clean: "title by artist[ / native title by native artist]", leaky: clean + ". genres",
 *     title, artist, year }   (the last three feed the Deezer preview match in lab/audio/)
 * `leaky` mirrors scripts/backfill-embeddings.ts's passage text, so the same encoder
 * run on both measures how much of the text signal is the tags themselves.
 */
import { createClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from environment');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false } });
const DATA = join(__dirname, '..', '..', '..', 'lab', 'data');

interface Row {
  id: string;
  title: string;
  native_title: string | null;
  artist_display: string | null;
  genres: string[] | null;
  first_release_date: string | null;
  artists: { name: string | null; name_native: string | null } | null;
}

async function main() {
  const ids = readFileSync(join(DATA, 'encoder-sample.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { id: string }).id);
  const byId = new Map<string, Row>();
  for (let i = 0; i < ids.length; i += 200) {
    for (let attempt = 0; ; attempt++) {
      const { data, error } = await db
        .from('release_groups')
        .select('id, title, native_title, artist_display, genres, first_release_date, artists!release_groups_primary_artist_id_fkey(name, name_native)')
        .in('id', ids.slice(i, i + 200));
      if (!error) {
        for (const r of (data ?? []) as unknown as Row[]) byId.set(r.id, r);
        break;
      }
      if (attempt >= 4) throw new Error(error.message);
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    if (i % 4000 === 0) process.stdout.write(`\r  ${i}/${ids.length}`);
  }
  const lines = ids.map((id) => {
    const r = byId.get(id);
    if (!r) return JSON.stringify({ id, clean: '', leaky: '' });
    const artist = r.artists?.name ?? r.artist_display ?? '';
    let clean = `${r.title} by ${artist}`;
    if ((r.native_title && r.native_title !== r.title) || (r.artists?.name_native && r.artists.name_native !== artist)) {
      clean += ` / ${r.native_title ?? r.title} by ${r.artists?.name_native ?? artist}`;
    }
    const leaky = r.genres?.length ? `${clean}. ${r.genres.join(', ')}` : clean;
    return JSON.stringify({ id, clean, leaky, title: r.title, artist, year: r.first_release_date?.slice(0, 4) ?? null });
  });
  writeFileSync(join(DATA, 'encoder-texts.jsonl'), lines.join('\n') + '\n');
  console.log(`\nwrote ${lines.length} texts (${byId.size} found)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
