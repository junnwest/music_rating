/**
 * export-encoder-sample.ts — the data for design B's prototype
 * (docs/TASTE_MODEL_PLAN.md §3 B): a sample of catalog albums/EPs with their
 * own genre labels, the artist prior WITHOUT the album, the jina vector and the
 * cover URL. The Python side (lab/encoder/) embeds the covers and fits probes.
 *
 * READ-ONLY (selects only; service key so the sample isn't limited by RLS).
 *
 *   npx tsx --env-file=.env.local scripts/export-encoder-sample.ts [--albums=20000] [--per-artist=8] [--seed=11]
 *
 * SAMPLING: random seeks into tagged albums/EPs with a cover give artist ids;
 * each artist contributes up to --per-artist of its tagged albums/EPs with a
 * cover. Sampling by artist lets the probe split train/test BY ARTIST — jina
 * embeds "title by ARTIST. tags", so a random split would leak the artist.
 *
 * PER ALBUM:
 *   labels    taxonomy closure of the album's own tags (resolved ids + ancestors)
 *   prior     artist prior over taxonomy ids (+ ancestors): the mean over sources
 *             (catalog = the artist's OTHER tagged albums/EPs, MusicBrainz, Last.fm,
 *             Wikidata, iTunes) of each source's normalized tag weights.
 *             Exactly the evidence placement.ts uses, minus the album itself.
 *   breaking       the album's families share none of the prior's main families
 *                  (≥ 25% of prior mass): the "parent echo" slice. Rare (<1%).
 *   breakingGenre  none of the album's genres is near (equal / ancestor / descendant)
 *                  a main prior genre (≥ 0.15 mass). The usable slice.
 *
 * OUTPUT (gitignored): lab/data/encoder-sample.jsonl, lab/data/encoder-jina.f32
 * (N × 1024 float32, row order = jsonl order, zeros where hasJina is false).
 */
import { createClient } from '@supabase/supabase-js';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGenre, ancestorsOf } from '../lib/genres/resolver';
import { catalogEvidence, familiesOf, resolveEvidenceTag, type ArtistEvidence } from '../lib/genres/placement';
import { toArtistEvidence, type StoredGenreEvidence } from '../lib/genres/artistEvidence';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from environment');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false } });
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const N_ALBUMS = Number(arg('albums') ?? 20000);
const PER_ARTIST = Number(arg('per-artist') ?? 8);
const SEED = Number(arg('seed') ?? 11);
const OUT = join(__dirname, '..', '..', '..', 'lab', 'data');
const DIM = 1024;
const PRIOR_FAMILY_SHARE = 0.25;
const PRIOR_GENRE_MASS = 0.15;

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const randomUuid = () =>
  Array.from({ length: 32 }, () => Math.floor(rng() * 16).toString(16)).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
async function retry<T>(what: string, f: () => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T> {
  for (let i = 0; ; i++) {
    const { data, error } = await f();
    if (!error) return data as T;
    if (i >= 4) throw new Error(`${what}: ${error.message}`);
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
}

interface Rg { id: string; primary_artist_id: string; genres: string[] | null; release_group_type: string | null; cover_url: string | null; title: string; first_release_date: string | null }

const closure = (id: string) => [id, ...ancestorsOf(id)];
function labelsOf(genres: string[] | null): string[] {
  const s = new Set<string>();
  for (const g of genres ?? []) {
    const id = resolveGenre(g);
    if (id) for (const x of closure(id)) s.add(x);
  }
  return [...s].sort();
}
/** Prior over taxonomy ids: leaf mass (for families) and closure mass (the feature). */
function priorOf(ev: ArtistEvidence): { leaf: Map<string, number>; full: Map<string, number>; sources: number } {
  const leaf = new Map<string, number>(), full = new Map<string, number>();
  let sources = 0;
  for (const tags of [ev.catalog, ev.musicbrainz, ev.lastfm, ev.wikidata, ev.itunes]) {
    const resolved = (tags ?? []).map((t) => ({ id: resolveEvidenceTag(t.tag), w: t.weight ?? 1 })).filter((t) => t.id && t.w > 0) as { id: string; w: number }[];
    const tot = resolved.reduce((s, t) => s + t.w, 0);
    if (!(tot > 0)) continue;
    sources++;
    for (const { id, w } of resolved) {
      leaf.set(id, (leaf.get(id) ?? 0) + w / tot);
      for (const x of closure(id)) full.set(x, (full.get(x) ?? 0) + w / tot);
    }
  }
  if (sources > 0) for (const m of [leaf, full]) for (const [k, v] of m) m.set(k, v / sources);
  return { leaf, full, sources };
}
function families(ids: Iterable<string>, weight?: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of ids) {
    const fams = familiesOf(id);
    for (const f of fams) out.set(f, (out.get(f) ?? 0) + (weight?.get(id) ?? 1) / fams.length);
  }
  return out;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const artistIds: string[] = [];
  const seen = new Set<string>();
  const wantArtists = Math.ceil(N_ALBUMS / 3);
  while (artistIds.length < wantArtists) {
    const rows = await retry<{ primary_artist_id: string | null }[]>('seek', () =>
      db.from('release_groups').select('primary_artist_id').gte('id', randomUuid()).not('genres', 'is', null)
        .in('release_group_type', ['album', 'ep']).not('cover_url', 'is', null).order('id').limit(3),
    );
    for (const r of rows) if (r.primary_artist_id && !seen.has(r.primary_artist_id)) { seen.add(r.primary_artist_id); artistIds.push(r.primary_artist_id); }
    if (artistIds.length % 500 < 3) process.stdout.write(`\r  artists ${artistIds.length}/${wantArtists}`);
  }
  console.log();

  const lines: string[] = [];
  let nBreaking = 0, nBreakingGenre = 0;
  for (let i = 0; i < artistIds.length && lines.length < N_ALBUMS; i += 50) {
    const chunk = artistIds.slice(i, i + 50);
    const [ev, rgs] = await Promise.all([
      retry<{ id: string; genre_evidence: StoredGenreEvidence | null }[]>('evidence', () => db.from('artists').select('id, genre_evidence').in('id', chunk)),
      (async () => {
        const out: Rg[] = [];
        for (let page = 0; page < 8; page++) {
          const rows = await retry<Rg[]>('catalog', () =>
            db.from('release_groups').select('id, primary_artist_id, genres, release_group_type, cover_url, title, first_release_date')
              .in('primary_artist_id', chunk).in('release_group_type', ['album', 'ep']).order('id').range(page * 1000, page * 1000 + 999),
          );
          out.push(...rows);
          if (rows.length < 1000) break;
        }
        return out;
      })(),
    ]);
    const stored = new Map(ev.map((r) => [r.id, r.genre_evidence]));
    const byArtist = new Map<string, Rg[]>();
    for (const r of rgs) byArtist.set(r.primary_artist_id, [...(byArtist.get(r.primary_artist_id) ?? []), r]);
    for (const aid of chunk) {
      const all = byArtist.get(aid) ?? [];
      const tagged = all.filter((r) => r.genres?.length);
      const picks = tagged.filter((r) => r.cover_url && labelsOf(r.genres).length).sort(() => rng() - 0.5).slice(0, PER_ARTIST);
      for (const r of picks) {
        const others = tagged.filter((o) => o.id !== r.id);
        const { artist } = toArtistEvidence(stored.get(aid), catalogEvidence(others), r.id);
        const p = priorOf(artist);
        const labels = labelsOf(r.genres);
        const leafIds = (r.genres ?? []).map(resolveGenre).filter((x): x is string => !!x);
        const fa = families(leafIds);
        const fp = families(p.leaf.keys(), p.leaf);
        const fpTot = [...fp.values()].reduce((s, x) => s + x, 0);
        const mainFp = [...fp].filter(([, v]) => fpTot > 0 && v / fpTot >= PRIOR_FAMILY_SHARE).map(([f]) => f);
        const breaking = p.sources > 0 && fa.size > 0 && mainFp.length > 0 && !mainFp.some((f) => fa.has(f));
        // Genre level: none of the album's own genres is, contains or sits under a
        // main prior genre (≥ PRIOR_GENRE_MASS). Finer than families: k-pop vs rap.
        const mainLeaf = [...p.leaf].filter(([, v]) => v >= PRIOR_GENRE_MASS).map(([id]) => id);
        const near = (a: string, b: string) => a === b || ancestorsOf(a).has(b) || ancestorsOf(b).has(a);
        const breakingGenre = p.sources > 0 && leafIds.length > 0 && mainLeaf.length > 0 && !leafIds.some((a) => mainLeaf.some((b) => near(a, b)));
        if (breaking) nBreaking++;
        if (breakingGenre) nBreakingGenre++;
        lines.push(JSON.stringify({
          id: r.id, artist: aid, cover: r.cover_url, year: r.first_release_date?.slice(0, 4) ?? null, labels,
          prior: Object.fromEntries([...p.full].map(([k, v]) => [k, Math.round(v * 1e4) / 1e4])), priorSources: p.sources, breaking, breakingGenre,
        }));
        if (lines.length >= N_ALBUMS) break;
      }
      if (lines.length >= N_ALBUMS) break;
    }
    process.stdout.write(`\r  albums ${lines.length} (breaking family ${nBreaking}, genre ${nBreakingGenre}) after ${Math.min(i + 50, artistIds.length)} artists`);
  }
  console.log();

  // jina vectors, same order
  const ids = lines.map((l) => (JSON.parse(l) as { id: string }).id);
  const buf = Buffer.alloc(ids.length * DIM * 4);
  const has = new Set<string>();
  const index = new Map(ids.map((id, i) => [id, i]));
  for (let i = 0; i < ids.length; i += 100) {
    const rows = await retry<{ id: string; embedding: string | number[] | null }[]>('embedding', () =>
      db.from('release_groups').select('id, embedding').in('id', ids.slice(i, i + 100)).not('embedding', 'is', null),
    );
    for (const r of rows) {
      const v = typeof r.embedding === 'string' ? (JSON.parse(r.embedding) as number[]) : r.embedding;
      if (!v || v.length !== DIM) continue;
      const row = index.get(r.id)!;
      for (let k = 0; k < DIM; k++) buf.writeFloatLE(v[k], (row * DIM + k) * 4);
      has.add(r.id);
    }
    if (i % 2000 === 0) process.stdout.write(`\r  jina ${i}/${ids.length}`);
  }
  console.log();
  const ws = createWriteStream(join(OUT, 'encoder-sample.jsonl'));
  for (const l of lines) {
    const o = JSON.parse(l) as { id: string };
    ws.write(JSON.stringify({ ...o, hasJina: has.has(o.id) }) + '\n');
  }
  ws.end();
  writeFileSync(join(OUT, 'encoder-jina.f32'), buf);
  console.log(`wrote ${lines.length} albums (${nBreaking} breaking, ${has.size} with jina) from ${new Set(lines.map((l) => JSON.parse(l).artist)).size} artists → ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
