/**
 * Branch A8 (docs/TASTE_MODEL_PLAN.md §15): map MAEST's top Discogs styles to one family
 * with the same mapping CS269 used for RateYourMusic genres (src/audit-rym.ts):
 * sillajuku's chooseWorld with the names as the album's only genres (the `agent` source).
 *
 * Run from ../cs269-certified-labeling (its bridge loads apps/web/lib/genres/placement.ts):
 *   npx tsx ../music_rating/lab/audio/a8_family.mts [variant]
 *
 * In:  lab/data/maest-audit-top.json  { albums: {id: [style names, best first]}, styles: [400 names] }
 * Out: lab/data/maest-audit-family.json { albums: {id: family|null}, styles: {name: family|null} }
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Source } from '../../../cs269-certified-labeling/src/certificate.ts';
import { loadPlacement, type GoldenAlbum } from '../../../cs269-certified-labeling/src/sillajuku.ts';

const DATA = resolve(import.meta.dirname, '..', 'data');
const CS = resolve(import.meta.dirname, '..', '..', '..', 'cs269-certified-labeling', 'data');
const { oracle } = await loadPlacement();
const V = process.argv[2] ? `-${process.argv[2]}` : '';
const inp = JSON.parse(readFileSync(resolve(DATA, `maest-audit-top${V}.json`), 'utf8')) as { albums: Record<string, string[]>; styles: string[] };
const sample = new Map(
  (JSON.parse(readFileSync(resolve(CS, 'sweep-sample.json'), 'utf8')) as { albums: (GoldenAlbum & { id: string })[] }).albums.map((a) => [a.id, a]),
);
const S = new Set<Source>(['agent']);
const fam = (a: GoldenAlbum, tags: string[]) => {
  const f = tags.length ? oracle.family({ ...a, agentTags: tags }, S) : null;
  return f && f !== 'unknown' ? f : null;
};
const neutral = { album: { title: '', genres: [], itunesGenre: null }, artistEvidence: {} } as unknown as GoldenAlbum;
const albums: Record<string, string | null> = {};
for (const [id, tags] of Object.entries(inp.albums)) albums[id] = fam(sample.get(id) ?? neutral, tags);
const styles: Record<string, string | null> = {};
for (const s of inp.styles) styles[s] = fam(neutral, [s]);
writeFileSync(resolve(DATA, `maest-audit-family${V}.json`), JSON.stringify({ albums, styles }, null, 1));
console.log(`families for ${Object.keys(albums).length} albums; ${Object.values(styles).filter(Boolean).length}/${inp.styles.length} styles map to a family alone`);
