/**
 * eval-ranker.ts — offline eval for design A of docs/TASTE_MODEL_PLAN.md: a learned
 * "what will I log next" ranker vs the hand-set weights live today.
 *
 * READ-ONLY. Selects only (service key, so private accounts count); never writes
 * to the DB. Output: a table on stdout + scripts/data/ranker-eval-<date>.json.
 *
 *   npx tsx --env-file=.env.local scripts/eval-ranker.ts
 *   npx tsx --env-file=.env.local scripts/eval-ranker.ts --users=zero,junnwest,one --random=300 --seed=7
 *
 * PROTOCOL (leave-one-out, one "group" per held-out album h of user u):
 *   - u's profile is rebuilt WITHOUT h (h counts as an unrated catalog album).
 *   - Candidates = u's live "What's here?" pools (graph + tag pools, the same
 *     queries as lib/tasteMap/nearby.ts, built once from u's whole map)
 *     ∪ unrated albums/EPs by u's rated artists ∪ random catalog albums/EPs
 *     ∪ {h}, minus u's other rated albums. Albums/EPs with a cover only, and h
 *     must be one too (anything else could never be suggested, and a cover flag
 *     would leak the label).
 *   - Metric: rank of h → Recall@20, NDCG@20, MRR. Slices: all, and CROSS-ARTIST
 *     (u rated no other album by h's artist — the "parent echo" slice).
 *
 * SCORERS:
 *   popularity  prestige rank in the group
 *   nearby      the live rankNearby formula (0.55 tag + 0.35 graph + 0.10 prestige,
 *               ×0.4 on-map artist), query = all u's nodes weighted by rated count.
 *               (The live one-album-per-artist display dedup is not part of the score.)
 *   worlds      For You pass 1: max over u's liked worlds of worldAffinity, tags-only
 *               candidate placement (the live code re-places its top 40 with the
 *               artist prior and subtracts a dislike penalty; both skipped here).
 *   learned     listwise softmax (L2) over standardized features; 5 folds per user,
 *               trained on every other user's groups + u's other folds.
 *   learned-nosame  same, without the same-artist features.
 *
 * --dump writes lab/data/ranker-pairs.jsonl (per group: the held-out album and one random
 * candidate NOT by an artist the user rated, with titles and each scorer's score) and
 * lab/data/ranker-histories.json (each user's rated albums with scores) for design C's
 * pairwise eval (lab/rerank/). Gitignored; contains users' rating histories, keep local.
 */
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildQuery, candidateTagVector, tagPools, ON_MAP_FACTOR, type CandidateRow, type NearbyNode } from '../lib/tasteMap/nearby';
import { loadArtistInputs } from '../lib/tasteMap/load';
import { albumLang } from '../lib/tasteMap/eras';
import type { MapAlbumInput, MapArtistInput } from '../lib/tasteMap/types';
import { buildTasteMap, placeAlbum, worldAffinity, OTHER_WORLD, type RatedAlbum } from '../lib/taste/worlds';
import { artistInputFor, loadArtistPriors } from '../lib/taste/artistPrior';
import { eraAffinity } from '../lib/taste/albumVector';
import { releasedFilter } from '../lib/releaseWindow';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from environment');
  process.exit(1);
}
const db = createClient(url, key, { auth: { persistSession: false } });

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const REPORT_USERS = (arg('users') ?? 'zero,junnwest,one').split(',').map((s) => s.trim()).filter(Boolean);
const MIN_GROUPS = Number(arg('min') ?? 5); // users with fewer eligible rated albums are skipped
const N_RANDOM = Number(arg('random') ?? 300);
const SEED = Number(arg('seed') ?? 7);
const K = 20;
const FOLDS = 5;
const L2 = Number(arg('l2') ?? 0.01);
const BOOT = 2000;
const DUMP = process.argv.includes('--dump');
interface Meta { title: string; artist: string; year: number | null; genres: string[] }
const META = new Map<string, Meta>();
const HISTORY: Record<string, (Meta & { id: string; score: number | null })[]> = {};

// live constants mirrored from lib/tasteMap/nearby.ts (not exported there)
const W_TAG = 0.55, W_GRAPH = 0.35, W_PRESTIGE = 0.1, TAG_NEUTRAL = 0.3, GRAPH_FLOOR = 0.3;
const GRAPH_ARTISTS = 40, GRAPH_POOL = 300, TAG_POOL = 150;
const MIN_WORLD_AVG = 2.75; // lib/taste/recommendations.ts
const CAND_COLS =
  'id, title, artist_display, cover_url, release_group_type, first_release_date, genres, title_language, native_title, prestige_score, primary_artist_id, is_official';
const ARTIST_JOIN = 'artists!release_groups_primary_artist_id_fkey';
const ARTIST_COLS = 'name, name_native, country, native_language, genre_evidence';

type Row = CandidateRow & { native_title?: string | null; artists?: (CandidateRow['artists'] & { native_language?: string | null }) | null };

// ── small helpers ────────────────────────────────────────────────────────────
function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const dot = (a: Map<string, number>, b: Map<string, number>) => {
  const [s, l] = a.size <= b.size ? [a, b] : [b, a];
  let x = 0;
  for (const [k, v] of s) x += v * (l.get(k) ?? 0);
  return x;
};
const yearOf = (d: string | null | undefined) => {
  const y = d ? parseInt(d.slice(0, 4), 10) : NaN;
  return Number.isFinite(y) && y >= 1900 ? y : null;
};
const eligible = (r: { release_group_type?: string | null; cover_url?: string | null; coverUrl?: string | null; type?: string | null }) =>
  ((r.release_group_type ?? r.type) === 'album' || (r.release_group_type ?? r.type) === 'ep') && !!(r.cover_url ?? r.coverUrl);
async function retry<T>(what: string, f: () => PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  for (let i = 0; ; i++) {
    const { data, error } = await f();
    if (!error) return data as T;
    if (i >= 3) throw new Error(`${what}: ${error.message}`);
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
}

// ── candidate pools (same queries as nearby.ts graphPool / tagPool) ──────────
async function graphPool(graph: Map<string, number>): Promise<Row[]> {
  const ids = [...graph].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, GRAPH_ARTISTS).map(([id]) => id);
  if (!ids.length) return [];
  return retry('graph pool', () =>
    db.from('release_groups').select(`${CAND_COLS}, ${ARTIST_JOIN}(${ARTIST_COLS})`)
      .in('primary_artist_id', ids).in('release_group_type', ['album', 'ep']).not('cover_url', 'is', null).or(releasedFilter())
      .order('prestige_score', { ascending: false, nullsFirst: false }).limit(GRAPH_POOL),
  ) as unknown as Promise<Row[]>;
}
async function tagPool(pool: ReturnType<typeof tagPools>[number]): Promise<Row[]> {
  const inner = pool.countries.length > 0 ? '!inner' : '';
  return retry('tag pool', () => {
    let q = db.from('release_groups').select(`${CAND_COLS}, ${ARTIST_JOIN}${inner}(${ARTIST_COLS})`)
      .overlaps('genres', pool.spellings).in('release_group_type', ['album', 'ep']).not('cover_url', 'is', null).or(releasedFilter());
    if (pool.countries.length > 0) q = q.in('artists.country', pool.countries);
    return q.order('prestige_score', { ascending: false, nullsFirst: false }).limit(TAG_POOL);
  }) as unknown as Promise<Row[]>;
}
function randomUuid(): string {
  const h = () => Math.floor(rng() * 16).toString(16);
  return Array.from({ length: 32 }, h).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
let RANDOM_POOL: Row[] | null = null;
async function randomPool(): Promise<Row[]> {
  if (RANDOM_POOL) return RANDOM_POOL;
  const out = new Map<string, Row>();
  for (let tries = 0; out.size < N_RANDOM && tries < N_RANDOM; tries++) {
    const rows = (await retry('random pool', () =>
      db.from('release_groups').select(`${CAND_COLS}, ${ARTIST_JOIN}(${ARTIST_COLS})`)
        .gte('id', randomUuid()).in('release_group_type', ['album', 'ep']).not('cover_url', 'is', null).or(releasedFilter())
        .order('id').limit(5),
    )) as unknown as Row[];
    for (const r of rows) out.set(r.id, r);
  }
  RANDOM_POOL = [...out.values()];
  return RANDOM_POOL;
}
/** Catalog rows for specific ids (the held-out positives, same columns as the pools). */
async function rowsByIds(ids: string[]): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  for (let i = 0; i < ids.length; i += 100) {
    const rows = (await retry('rows by id', () =>
      db.from('release_groups').select(`${CAND_COLS}, ${ARTIST_JOIN}(${ARTIST_COLS})`).in('id', ids.slice(i, i + 100)),
    )) as unknown as Row[];
    for (const r of rows) out.set(r.id, r);
  }
  return out;
}

// ── features ─────────────────────────────────────────────────────────────────
const FEATURES = ['tag', 'untagged', 'graph', 'prestige', 'langShare', 'era', 'onMap', 'sameArtistN', 'worlds'] as const;
const SAME_ARTIST = new Set(['onMap', 'sameArtistN']);
type Feat = Record<(typeof FEATURES)[number], number>;
interface Cand { id: string; artistId: string; pos: boolean; f: Feat; s: { popularity: number; nearby: number; worlds: number } }
interface Group { user: string; heldOut: string; crossArtist: boolean; fold: number; cands: Cand[] }

function candLang(r: Row): string | null {
  const album: MapAlbumInput = {
    id: r.id, title: r.title, artistId: r.primary_artist_id ?? '', year: yearOf(r.first_release_date), genres: r.genres ?? [],
    titleLanguage: r.title_language, type: r.release_group_type, coverUrl: r.cover_url, embedding: null, score: null, rated: false,
  };
  const artist: MapArtistInput = {
    id: album.artistId, name: r.artists?.name ?? r.artist_display, nameNative: r.artists?.name_native ?? null,
    country: r.artists?.country ?? null, genreEvidence: r.artists?.genre_evidence ?? null, similar: [], albums: [album],
  };
  return albumLang(album, artist);
}

// ── per user ─────────────────────────────────────────────────────────────────
async function groupsFor(userId: string, username: string): Promise<Group[]> {
  const ratedRows = (await retry('ratings', () =>
    db.from('ratings').select('release_group_id, score, release_groups(primary_artist_id)').eq('user_id', userId).not('score', 'is', null).limit(1000),
  )) as unknown as { release_group_id: string; score: number; release_groups: { primary_artist_id: string | null } | null }[];
  const artistIds = [...new Set(ratedRows.map((r) => r.release_groups?.primary_artist_id).filter((x): x is string => !!x))];
  const artists = await loadArtistInputs(db, artistIds, { userId, embeddings: false });
  const ratedAlbums = artists.flatMap((a) => a.albums.filter((al) => al.rated).map((al) => ({ al, artist: a })));
  const ratedIds = new Set(ratedRows.map((r) => r.release_group_id));
  const positives = ratedAlbums.filter(({ al }) => eligible(al));
  if (positives.length < MIN_GROUPS) {
    console.log(`  ${username}: ${positives.length} eligible rated albums < ${MIN_GROUPS}, skipped`);
    return [];
  }

  // Shared pools from the whole map (built once per user; see protocol).
  const nodesAll: NearbyNode[] = artists
    .map((a) => ({ key: `a:${a.id}`, w: a.albums.filter((al) => al.rated).length }))
    .filter((n) => n.w > 0);
  const qAll = buildQuery(nodesAll, artists);
  const pools = await Promise.all([graphPool(qAll.graph), ...tagPools(qAll.tags).map(tagPool), randomPool()]);
  const posRows = await rowsByIds(positives.map((p) => p.al.id));
  // Unrated albums/EPs by the user's rated artists (what "From Your Taste" draws on).
  const sameArtistIds = artists.flatMap((a) => a.albums.filter((al) => !al.rated && eligible(al)).map((al) => al.id));
  const sameArtistRows = await rowsByIds(sameArtistIds.slice(0, 600));
  const poolById = new Map<string, Row>();
  for (const r of [...pools.flat(), ...sameArtistRows.values()]) if (r.is_official !== false && r.primary_artist_id) poolById.set(r.id, r);
  if (DUMP) {
    for (const r of [...poolById.values(), ...posRows.values()])
      META.set(r.id, { title: r.title, artist: r.artists?.name ?? r.artist_display, year: yearOf(r.first_release_date), genres: r.genres ?? [] });
    HISTORY[username] = ratedAlbums.map(({ al, artist }) => ({ id: al.id, title: al.title, artist: artist.name, year: al.year, genres: al.genres, score: al.score }));
  }

  // Placements of rated albums with the artist prior (as recommendations.ts does).
  const priors = await loadArtistPriors(db, artistIds);
  const ratedPlaced = new Map<string, RatedAlbum>();
  for (const { al, artist } of ratedAlbums) {
    const row = posRows.get(al.id);
    ratedPlaced.set(al.id, {
      id: al.id, score: al.score ?? 3, year: al.year, country: artist.country,
      placement: placeAlbum({
        genres: al.genres, title: al.title, nativeTitle: row?.native_title ?? null, artistCountry: artist.country,
        artistNativeLanguage: row?.artists?.native_language ?? null, titleLanguage: al.titleLanguage, artistName: artist.name,
        ...artistInputFor(priors, artist.id, al.id, artist.country),
      }),
    });
  }
  const candPlacement = new Map<string, ReturnType<typeof placeAlbum>>();
  const placeCand = (r: Row) => {
    let p = candPlacement.get(r.id);
    if (!p) {
      p = placeAlbum({
        genres: r.genres, title: r.title, nativeTitle: r.native_title ?? null, artistCountry: r.artists?.country ?? null,
        artistNativeLanguage: r.artists?.native_language ?? null, titleLanguage: r.title_language,
      });
      candPlacement.set(r.id, p);
    }
    return p;
  };
  const tagVecCache = new Map<string, Map<string, number>>();
  const tagVec = (r: Row) => {
    let v = tagVecCache.get(r.id);
    if (!v) tagVecCache.set(r.id, (v = candidateTagVector(r)));
    return v;
  };
  const langCache = new Map<string, string | null>();
  const langOf = (r: Row) => {
    if (!langCache.has(r.id)) langCache.set(r.id, candLang(r));
    return langCache.get(r.id)!;
  };

  const order = positives.map((p) => p.al.id).sort(() => rng() - 0.5);
  const groups: Group[] = [];
  for (const [gi, { al: h, artist: hArtist }] of positives.entries()) {
    const hRow = posRows.get(h.id);
    if (!hRow) continue;
    // Profile without h: h becomes an unrated catalog album of its artist.
    const artistsLoo = artists.map((a) =>
      a.id === hArtist.id ? { ...a, albums: a.albums.map((x) => (x.id === h.id ? { ...x, rated: false, score: null } : x)) } : a,
    );
    const nodes: NearbyNode[] = artistsLoo
      .map((a) => ({ key: `a:${a.id}`, w: a.albums.filter((x) => x.rated).length }))
      .filter((n) => n.w > 0);
    const q = buildQuery(nodes, artistsLoo);
    const ratedByArtist = new Map<string, number>();
    for (const a of artistsLoo) ratedByArtist.set(a.id, a.albums.filter((x) => x.rated).length);
    const crossArtist = (ratedByArtist.get(hArtist.id) ?? 0) === 0;

    const looRated = ratedAlbums.filter(({ al }) => al.id !== h.id);
    const langCount = new Map<string | null, number>();
    for (const { al, artist } of looRated) {
      const l = albumLang(al, artist);
      langCount.set(l, (langCount.get(l) ?? 0) + 1);
    }
    const years = looRated.map(({ al }) => al.year).filter((y): y is number => y != null);
    const meanYear = years.length ? years.reduce((s, y) => s + y, 0) / years.length : null;
    const sdYears = years.length > 1 ? Math.sqrt(years.reduce((s, y) => s + (y - meanYear!) ** 2, 0) / (years.length - 1)) : null;
    const tm = buildTasteMap([...ratedPlaced.values()].filter((r) => r.id !== h.id));
    const liked = tm.worlds.filter((w) => w.key !== OTHER_WORLD && w.centroid && w.avg >= MIN_WORLD_AVG);

    const rows = [...poolById.values()].filter((r) => !ratedIds.has(r.id) || r.id === h.id);
    if (!rows.some((r) => r.id === h.id)) rows.push(hRow);
    const maxGraph = Math.max(GRAPH_FLOOR, ...rows.map((r) => q.graph.get(r.primary_artist_id!) ?? 0));
    const byPrestige = [...rows].sort((a, b) => (b.prestige_score ?? -1) - (a.prestige_score ?? -1));
    const prestigeRank = new Map(byPrestige.map((r, i) => [r.id, rows.length > 1 ? 1 - i / (rows.length - 1) : 1]));

    const cands: Cand[] = rows.map((r) => {
      const aid = r.primary_artist_id!;
      const v = tagVec(r);
      const tag = v.size ? Math.max(0, dot(v, q.tags)) : TAG_NEUTRAL;
      const graph = Math.min(1, (q.graph.get(aid) ?? 0) / maxGraph);
      const prestige = r.prestige_score != null ? prestigeRank.get(r.id)! : 0;
      const sameN = ratedByArtist.get(aid) ?? 0;
      let nearby = W_TAG * tag + W_GRAPH * graph + W_PRESTIGE * prestige;
      if (sameN > 0) nearby *= ON_MAP_FACTOR;
      const pl = placeCand(r);
      const year = yearOf(r.first_release_date);
      const worlds = liked.reduce((m, w) => Math.max(m, worldAffinity(pl, year, w)), 0);
      const f: Feat = {
        tag, untagged: v.size ? 0 : 1, graph, prestige,
        langShare: (langCount.get(langOf(r)) ?? 0) / Math.max(1, looRated.length),
        era: eraAffinity(year, { meanYear, sdYears }),
        onMap: sameN > 0 ? 1 : 0, sameArtistN: Math.log1p(sameN), worlds,
      };
      return { id: r.id, artistId: aid, pos: r.id === h.id, f, s: { popularity: prestige, nearby, worlds } };
    });
    groups.push({ user: username, heldOut: h.id, crossArtist, fold: order.indexOf(h.id) % FOLDS, cands });
    if (gi % 10 === 0) process.stdout.write('.');
  }
  process.stdout.write('\n');
  return groups;
}

// ── learned scorer: listwise softmax, L2, standardized features ──────────────
interface Model { w: number[]; mu: number[]; sd: number[]; feats: string[] }
function fit(train: Group[], feats: string[]): Model {
  const all = train.flatMap((g) => g.cands);
  const mu = feats.map((k) => all.reduce((s, c) => s + c.f[k as keyof Feat], 0) / Math.max(1, all.length));
  const sd = feats.map((k, j) => Math.sqrt(all.reduce((s, c) => s + (c.f[k as keyof Feat] - mu[j]) ** 2, 0) / Math.max(1, all.length)) || 1);
  const X = train.map((g) => ({ x: g.cands.map((c) => feats.map((k, j) => (c.f[k as keyof Feat] - mu[j]) / sd[j])), p: g.cands.findIndex((c) => c.pos) }));
  const w = new Array(feats.length).fill(0);
  const m = new Array(feats.length).fill(0), v = new Array(feats.length).fill(0);
  const lr = 0.05, b1 = 0.9, b2 = 0.999;
  for (let it = 1; it <= 400; it++) {
    const grad = w.map((wj) => 2 * L2 * wj);
    for (const { x, p } of X) {
      const z = x.map((row) => row.reduce((s, xj, j) => s + xj * w[j], 0));
      const zmax = Math.max(...z);
      const e = z.map((zi) => Math.exp(zi - zmax));
      const Z = e.reduce((s, x2) => s + x2, 0);
      for (let i = 0; i < x.length; i++) {
        const coef = e[i] / Z - (i === p ? 1 : 0);
        if (coef !== 0) for (let j = 0; j < w.length; j++) grad[j] += (coef * x[i][j]) / X.length;
      }
    }
    for (let j = 0; j < w.length; j++) {
      m[j] = b1 * m[j] + (1 - b1) * grad[j];
      v[j] = b2 * v[j] + (1 - b2) * grad[j] ** 2;
      w[j] -= (lr * (m[j] / (1 - b1 ** it))) / (Math.sqrt(v[j] / (1 - b2 ** it)) + 1e-8);
    }
  }
  return { w, mu, sd, feats };
}
const scoreWith = (mdl: Model, c: Cand) => mdl.feats.reduce((s, k, j) => s + mdl.w[j] * ((c.f[k as keyof Feat] - mdl.mu[j]) / mdl.sd[j]), 0);

// ── metrics ──────────────────────────────────────────────────────────────────
/** Rank of the positive (1 = top); ties count pessimistically half (average rank). */
function rankOf(scores: number[], posIdx: number): number {
  const sp = scores[posIdx];
  let above = 0, ties = 0;
  for (let i = 0; i < scores.length; i++) {
    if (i === posIdx) continue;
    if (scores[i] > sp) above++;
    else if (scores[i] === sp) ties++;
  }
  return 1 + above + ties / 2;
}
const recall = (r: number) => (r <= K ? 1 : 0);
const ndcg = (r: number) => (r <= K ? 1 / Math.log2(r + 1) : 0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
function bootDiff(a: number[], b: number[]): [number, number] {
  const r = mulberry32(SEED + 1), d: number[] = [];
  for (let t = 0; t < BOOT; t++) {
    let s = 0;
    for (let i = 0; i < a.length; i++) { const j = Math.floor(r() * a.length); s += a[j] - b[j]; }
    d.push(s / a.length);
  }
  d.sort((x, y) => x - y);
  return [d[Math.floor(0.05 * BOOT)], d[Math.floor(0.95 * BOOT)]];
}

async function main() {
  const t0 = Date.now();
  const profiles = (await retry('profiles', () => db.from('profiles').select('id, username, is_bot').eq('is_bot', false).limit(1000))) as {
    id: string; username: string;
  }[];
  const counts = (await retry('rating counts', () => db.from('ratings').select('user_id').not('score', 'is', null).limit(10000))) as { user_id: string }[];
  const n = new Map<string, number>();
  for (const r of counts) n.set(r.user_id, (n.get(r.user_id) ?? 0) + 1);
  const users = profiles.filter((p) => (n.get(p.id) ?? 0) >= MIN_GROUPS).sort((a, b) => (n.get(b.id) ?? 0) - (n.get(a.id) ?? 0));
  console.log(`users with ≥${MIN_GROUPS} ratings: ${users.length} (${users.map((u) => `${u.username} ${n.get(u.id)}`).join(', ')})`);

  const groups: Group[] = [];
  for (const u of users) {
    console.log(`loading ${u.username}…`);
    groups.push(...(await groupsFor(u.id, u.username)));
  }
  console.log(`groups: ${groups.length}, cross-artist: ${groups.filter((g) => g.crossArtist).length}, mean candidates/group: ${Math.round(mean(groups.map((g) => g.cands.length)))}`);

  const FULL = [...FEATURES];
  const NOSAME = FULL.filter((f) => !SAME_ARTIST.has(f));
  const learned = new Map<Group, { full: number[]; nosame: number[] }>();
  // fit once per (user, fold) — groups in the same fold share a model
  const folds = new Map<string, Group[]>();
  for (const g of groups) folds.set(`${g.user}|${g.fold}`, [...(folds.get(`${g.user}|${g.fold}`) ?? []), g]);
  const weightsLog: { fold: string; full: Record<string, number> }[] = [];
  for (const [fk, test] of folds) {
    const train = groups.filter((t) => `${t.user}|${t.fold}` !== fk);
    const mFull = fit(train, FULL), mNo = fit(train, NOSAME);
    weightsLog.push({ fold: fk, full: Object.fromEntries(FULL.map((k, j) => [k, Math.round(mFull.w[j] * 1000) / 1000])) });
    for (const g of test) learned.set(g, { full: g.cands.map((c) => scoreWith(mFull, c)), nosame: g.cands.map((c) => scoreWith(mNo, c)) });
  }

  if (DUMP) {
    const lab = join(__dirname, '..', '..', '..', 'lab', 'data');
    mkdirSync(lab, { recursive: true });
    const prng = mulberry32(SEED + 5);
    const lines: string[] = [];
    for (const g of groups) {
      const pi = g.cands.findIndex((c) => c.pos);
      const negIdx = g.cands.map((c, i) => i).filter((i) => !g.cands[i].pos && g.cands[i].f.sameArtistN === 0 && META.has(g.cands[i].id));
      if (pi < 0 || !negIdx.length) continue;
      const ni = negIdx[Math.floor(prng() * negIdx.length)];
      const side = (i: number) => ({ id: g.cands[i].id, ...META.get(g.cands[i].id), scores: { ...g.cands[i].s, learnedNosame: learned.get(g)!.nosame[i] } });
      lines.push(JSON.stringify({ user: g.user, heldOut: g.heldOut, crossArtist: g.crossArtist, pos: side(pi), neg: side(ni) }));
    }
    writeFileSync(join(lab, 'ranker-pairs.jsonl'), lines.join('\n') + '\n');
    writeFileSync(join(lab, 'ranker-histories.json'), JSON.stringify(HISTORY));
    // A4 (TASTE_MODEL_PLAN §8): each group's top 100 by the live nearby score, plus the held-out album
    const topk = groups.map((g) => {
      const order = g.cands.map((c, i) => i).sort((a, b) => g.cands[b].s.nearby - g.cands[a].s.nearby);
      const keepIdx = new Set(order.slice(0, 100));
      keepIdx.add(g.cands.findIndex((c) => c.pos));
      return JSON.stringify({ user: g.user, heldOut: g.heldOut, crossArtist: g.crossArtist,
        cands: [...keepIdx].map((i) => ({ id: g.cands[i].id, pos: g.cands[i].pos, nearby: g.cands[i].s.nearby, worlds: g.cands[i].s.worlds,
          title: META.get(g.cands[i].id)?.title, artist: META.get(g.cands[i].id)?.artist })) });
    });
    writeFileSync(join(lab, 'ranker-topk.jsonl'), topk.join('\n') + '\n');
    console.log(`dumped ${lines.length} pairs + ${Object.keys(HISTORY).length} histories → ${lab}`);
  }

  const SCORERS = ['popularity', 'nearby', 'worlds', 'learned', 'learned-nosame'] as const;
  const ranks = (g: Group) => {
    const p = g.cands.findIndex((c) => c.pos);
    return {
      popularity: rankOf(g.cands.map((c) => c.s.popularity), p),
      nearby: rankOf(g.cands.map((c) => c.s.nearby), p),
      worlds: rankOf(g.cands.map((c) => c.s.worlds), p),
      learned: rankOf(learned.get(g)!.full, p),
      'learned-nosame': rankOf(learned.get(g)!.nosame, p),
    };
  };
  const R = new Map(groups.map((g) => [g, ranks(g)]));
  const table = (sel: Group[]) =>
    Object.fromEntries(
      SCORERS.map((s) => {
        const rs = sel.map((g) => R.get(g)![s]);
        return [s, { n: rs.length, recall20: mean(rs.map(recall)), ndcg20: mean(rs.map(ndcg)), mrr: mean(rs.map((r) => 1 / r)), medianRank: rs.sort((a, b) => a - b)[Math.floor(rs.length / 2)] }];
      }),
    );
  const slices: Record<string, Group[]> = {
    'all users · all': groups,
    'all users · cross-artist': groups.filter((g) => g.crossArtist),
  };
  for (const u of REPORT_USERS) {
    slices[`${u} · all`] = groups.filter((g) => g.user === u);
    slices[`${u} · cross-artist`] = groups.filter((g) => g.user === u && g.crossArtist);
  }
  const results: Record<string, unknown> = {};
  for (const [name, sel] of Object.entries(slices)) {
    if (!sel.length) continue;
    const t = table(sel);
    results[name] = t;
    console.log(`\n${name}  (n=${sel.length}, mean pool ${Math.round(mean(sel.map((g) => g.cands.length)))})`);
    console.log('  scorer           R@20   NDCG@20  MRR    median rank');
    for (const s of SCORERS) {
      const r = (t as Record<string, { recall20: number; ndcg20: number; mrr: number; medianRank: number }>)[s];
      console.log(`  ${s.padEnd(15)}  ${r.recall20.toFixed(3)}  ${r.ndcg20.toFixed(3)}    ${r.mrr.toFixed(3)}  ${r.medianRank}`);
    }
  }
  // Ship gate: learned vs nearby and vs worlds, NDCG@20, cross-artist, 90% bootstrap
  const cross = groups.filter((g) => g.crossArtist);
  const gate: Record<string, [number, number]> = {};
  for (const base of ['nearby', 'worlds'] as const)
    for (const mdl of ['learned', 'learned-nosame'] as const)
      gate[`${mdl} − ${base} (NDCG@20, cross-artist, 90% CI)`] = bootDiff(cross.map((g) => ndcg(R.get(g)![mdl])), cross.map((g) => ndcg(R.get(g)![base])));
  console.log('\nship gate:');
  for (const [k, [lo, hi]] of Object.entries(gate)) console.log(`  ${k}: [${lo.toFixed(3)}, ${hi.toFixed(3)}]${lo > 0 ? '  ✅ clears 0' : ''}`);
  const all = fit(groups, FULL);
  const allWeights = Object.fromEntries(FULL.map((k, j) => [k, Math.round((all.w[j] / all.sd[j]) * 1000) / 1000]));
  console.log('\nweights fit on all groups (per raw feature unit):', allWeights);

  const out = {
    builtAt: new Date().toISOString(), seed: SEED, nRandom: N_RANDOM, l2: L2, k: K, folds: FOLDS,
    users: users.map((u) => ({ username: u.username, ratings: n.get(u.id) })), groups: groups.length,
    crossArtistGroups: cross.length, results, gate, allWeights, foldWeights: weightsLog, secs: Math.round((Date.now() - t0) / 1000),
  };
  const dir = join(__dirname, 'data');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `ranker-eval-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(out, null, 1));
  console.log(`\nwrote ${file} (${out.secs}s)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
