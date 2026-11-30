/**
 * Accent-free aliases for artists already in the catalogue ("rose" → ROSÉ, "beyonce" → Beyoncé).
 *
 * mb-ingest's upsertMbAliases writes the folded spelling for every artist it ingests or re-polls from
 * 2026-11-30 on (see foldAccents there for why it is an alias and not a change to normalize_text).
 * This fills in everyone else: every artist name and alias whose folded form differs and isn't held
 * yet becomes one more alias (source 'folded'). Additive and idempotent: safe to re-run, e.g. after
 * iTunes/Deezer-created artists, which don't pass through mb-ingest. Report-only without --apply.
 *
 *   npx tsx --env-file=.env.local scripts/backfill-folded-aliases.ts
 *   npx tsx --env-file=.env.local scripts/backfill-folded-aliases.ts --apply
 */
import { getDB, normalizeStr } from './itunes-ingest-core';
import { foldAccents, scriptOf } from './mb-ingest';

const APPLY = process.argv.includes('--apply');
const db = getDB();

async function pageAll<T>(table: string, cols: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).order('id').range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

async function main() {
  const artists = await pageAll<{ id: string; name: string | null; name_native: string | null }>('artists', 'id, name, name_native');
  const aliases = await pageAll<{ id: string; artist_id: string; alias: string }>('artist_aliases', 'id, artist_id, alias');
  const held = new Map<string, Set<string>>();
  for (const a of aliases) (held.get(a.artist_id) ?? held.set(a.artist_id, new Set()).get(a.artist_id)!).add(a.alias);

  const rows: any[] = [];
  const add = (artistId: string, src: string | null | undefined) => {
    if (!src) return;
    const f = foldAccents(src);
    if (!f || f === src) return;
    const have = held.get(artistId) ?? held.set(artistId, new Set()).get(artistId)!;
    if (have.has(f)) return;
    have.add(f);
    rows.push({ artist_id: artistId, alias: f, alias_norm: normalizeStr(f), script: scriptOf(f), source: 'folded' });
  };
  for (const a of artists) { add(a.id, a.name); add(a.id, a.name_native); }
  for (const a of aliases) add(a.artist_id, a.alias);

  console.log(`[folded] ${artists.length} artists, ${aliases.length} aliases → ${rows.length} new accent-free alias(es)`);
  console.log('  e.g. ' + rows.slice(0, 8).map(r => r.alias).join(' · '));
  if (!APPLY) { console.log('  (report only — re-run with --apply)'); return; }
  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from('artist_aliases').upsert(rows.slice(i, i + 500), { onConflict: 'artist_id,alias', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
    written += Math.min(500, rows.length - i);
  }
  console.log(`  wrote ${written}`);
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
