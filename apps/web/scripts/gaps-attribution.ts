/**
 * Per-release attribution for the `gaps` lane: is THIS Deezer release by OUR artist?
 *
 * WHY (2026-12-24). coverage.ts proves a Deezer artist PAGE (a shared title or record), and the
 * 12-14 gap fill imported everything on a proven page that we didn't hold. Deezer merges same-name
 * acts onto one page (Beige, BUNNY, 심규선 = "Lucia"), so 1,643 of 1,722 imports were other acts.
 * A proven page only says our artist is somewhere on it. Each release needs its own evidence.
 *
 * Evidence comes from the page itself: the releases we already hold (anchors) give the artist's
 * fingerprint (labels, ISRC registrants, collaborators); a missing release is attributed when it
 * shares that fingerprint. Read-only. Probe:
 *   npx tsx --env-file=.env.local scripts/gaps-attribution.ts --artist="Beige" [--artist=...] [--out=file.json]
 */
import * as fs from 'node:fs';
import { getDB, type DB } from './itunes-ingest-core';
import { scoreArtist, type PageView } from './coverage';
import type { DzAlbum } from './deezer-client';

const BASE = 'https://api.deezer.com';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function dz(path: string): Promise<any | null> {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(BASE + path).catch(() => null);
    if (res?.ok) { const j = await res.json(); if (j?.error?.code === 4) { await sleep(1500 * (i + 1)); continue; } return j?.error ? null : j; }
    await sleep(1000 * (i + 1));
  }
  return null;
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const HANGUL = /[가-힣]/;

export interface Facts {
  id: number; title: string; type: string; date: string | null;
  label: string; registrant: string | null; isrcCountry: string | null; upcPrefix: string | null;
  collaborators: string[]; hangul: boolean; pageArtist: string;
}

/** Album facts: one /album call plus one /track call (first track's ISRC). */
export async function albumFacts(x: DzAlbum, selfNames: Set<string>): Promise<Facts | null> {
  const a = await dz(`/album/${x.id}`);
  if (!a) return null;
  const tracks: any[] = a.tracks?.data ?? [];
  let isrc: string | null = null;
  if (tracks[0]?.id) isrc = (await dz(`/track/${tracks[0].id}`))?.isrc ?? null;
  const names = new Set<string>();
  selfNames = new Set([...selfNames, norm(a.artist?.name)]); // the page's own name ("Lucia" for 심규선) is not a collaborator
  for (const c of a.contributors ?? []) if (c?.name) names.add(c.name);
  for (const t of tracks) if (t?.artist?.name) names.add(t.artist.name);
  return {
    id: x.id, title: x.title, type: x.recordType, date: x.releaseDate,
    label: norm(a.label), registrant: isrc ? isrc.slice(0, 5).toUpperCase() : null,
    isrcCountry: isrc ? isrc.slice(0, 2).toUpperCase() : null,
    upcPrefix: a.upc ? String(a.upc).slice(0, 7) : null,
    collaborators: [...names].map(norm).filter(n => n && !selfNames.has(n)),
    pageArtist: norm(a.artist?.name),
    hangul: HANGUL.test(`${a.title} ${tracks.map(t => t.title).join(' ')}`),
  };
}

// Labels that say nothing about who the artist is (aggregator defaults, placeholders).
// Registrants of open aggregators (DistroKid, TuneCore, CD Baby…) are shared by thousands of acts.
const AGGREGATOR_REG = /^(QZ|QT|QM|TC|GX|US-?RC)/;

// Korea issues ISRCs under both KR and KS (이상웅, Lyn: KS on Korean labels).
const KOREAN_CC = new Set(['KR', 'KS']);

// A label named after the artist ("izstudio" on IZ's page, "noel" on 노을's) is a self-release, and on a
// merged page it is as likely a same-name act's as ours: never identity evidence.
const selfLabel = (label: string, selfNames: Set<string>) => [...selfNames].some(n => n.length >= 2 && label.startsWith(n));

const GENERIC_LABEL = new Set(['', 'independent', 'selfreleased', 'nolabel', 'distrokid', 'tunecore', 'cdbaby', 'routenote', 'amuse', 'unitedmasters', 'recordjet', 'ditto', 'dittomusic', 'onerpm', 'believe', 'symphonicdistribution', 'awal', 'spinnup', 'soundon', 'imusician']);

/** strong = safe to import; weak = plausible, goes to a review list; rejected = not ours or unknown. */
export interface Verdict { facts: Facts; attributed: boolean; tier: 'strong' | 'weak' | 'rejected'; evidence: string[]; against: string[] }

export function attribute(anchors: Facts[], missing: Facts[], selfNames: Set<string>, korean: boolean): Verdict[] {
  // A held release can itself be a same-name act's (title collision). For a Korean artist with
  // Korean-issued anchors, only those define the fingerprint.
  // The page's own name counts as a self name: a label called "Noel" on 노을's page (= Noel) is a
  // same-name act's self-release, not 노을's label (2026-12-24 probe: 25 Finnish singles accepted).
  selfNames = new Set([...selfNames, ...anchors.map(f => f.pageArtist), ...missing.map(f => f.pageArtist)].filter(Boolean));
  const kr = anchors.filter(f => KOREAN_CC.has(f.isrcCountry ?? '') || f.hangul);
  if (korean && kr.length) anchors = kr;
  const labels = new Set(anchors.map(f => f.label).filter(l => !GENERIC_LABEL.has(l) && !selfNames.has(l) && !selfLabel(l, selfNames)));
  const regs = new Set(anchors.map(f => f.registrant).filter((r): r is string => !!r && !AGGREGATOR_REG.test(r)));
  const collabs = new Set(anchors.flatMap(f => f.collaborators));
  const anchorKR = anchors.filter(f => KOREAN_CC.has(f.isrcCountry ?? '')).length;
  return missing.map(f => {
    const evidence: string[] = [], against: string[] = [];
    if (labels.has(f.label)) evidence.push(`label ${f.label}`);
    if (f.registrant && regs.has(f.registrant)) evidence.push(`registrant ${f.registrant}`);
    const sharedCollab = f.collaborators.filter(c => collabs.has(c));
    if (sharedCollab.length) evidence.push(`collaborator ${sharedCollab[0]}`);
    // A Korean artist whose held releases are Korean-issued: a non-Korean ISRC with no Hangul is a
    // strong sign of a same-name act from elsewhere on a merged page.
    if (korean && anchorKR > 0 && f.isrcCountry && !KOREAN_CC.has(f.isrcCountry) && !f.hangul) against.push(`ISRC ${f.isrcCountry}, no Hangul`);
    // A registrant is usually a DISTRIBUTOR (KRA38, KRMIM issue for thousands of Korean acts), so on its
    // own it only says "Korean-issued" and can't tell two Korean same-name acts apart (노을's page:
    // a 2026 EP with only KRMIM). A label match is specific; a registrant needs a second signal.
    const label = evidence.some(e => e.startsWith('label'));
    const reg = evidence.some(e => e.startsWith('registrant'));
    const collab = evidence.some(e => e.startsWith('collaborator'));
    let tier: Verdict['tier'] = 'rejected';
    if (label) tier = 'strong'; // a label match outweighs the country check (Korean label via a foreign aggregator)
    else if (against.length === 0 && reg && (collab || f.hangul)) tier = 'strong';
    else if (against.length === 0 && (reg || collab)) tier = 'weak';
    // One held release is too thin a fingerprint to import on (이상웅, AFOS: 1 anchor each).
    if (tier === 'strong' && anchors.length < 2) tier = 'weak';
    return { facts: f, attributed: tier === 'strong', tier, evidence, against };
  });
}

export interface Attribution { artist: string; anchors: number; missing: number; attributed: Verdict[]; weak?: Verdict[]; rejected: Verdict[]; skipped: string | null }

/** Score the artist's page, fetch facts for anchors (≤ maxAnchors) and missing (≤ maxMissing), attribute. */
export async function attributeArtist(db: DB, artistId: string, opts: { maxAnchors?: number; maxMissing?: number } = {}): Promise<Attribution> {
  const view: Partial<PageView> = {};
  const row = await scoreArtist(db, artistId, view);
  const name = view.artistName ?? artistId;
  if (row.status !== 'scored' || !view.anchors || !view.missing) return { artist: name, anchors: 0, missing: 0, attributed: [], rejected: [], skipped: `status ${row.status}` };
  const selfNames = new Set([view.artistName, view.nameNative].map(norm).filter(Boolean));
  // Newest anchors first: the current label/distributor is the likeliest to issue the missing releases.
  const byDate = (xs: DzAlbum[]) => [...xs].sort((p, q) => (q.releaseDate ?? '').localeCompare(p.releaseDate ?? ''));
  const anchors = (await Promise.all(byDate(view.anchors).slice(0, opts.maxAnchors ?? 12).map(x => albumFacts(x, selfNames)))).filter(Boolean) as Facts[];
  if (!anchors.length) return { artist: name, anchors: 0, missing: view.missing.length, attributed: [], rejected: [], skipped: 'no anchor facts' };
  const missing: Facts[] = [];
  for (const x of byDate(view.missing).slice(0, opts.maxMissing ?? 60)) { const f = await albumFacts(x, selfNames); if (f) missing.push(f); }
  const v = attribute(anchors, missing, selfNames, row.korean);
  return { artist: name, anchors: anchors.length, missing: view.missing.length, attributed: v.filter(x => x.tier === 'strong'), weak: v.filter(x => x.tier === 'weak'), rejected: v.filter(x => x.tier === 'rejected'), skipped: null };
}

async function main() {
  const args = process.argv.filter(x => x.startsWith('--artist=')).map(x => x.slice(9));
  const out = process.argv.find(x => x.startsWith('--out='))?.slice(6);
  const db = getDB();
  const all: any[] = [];
  for (const n of args) {
    const { data } = await db.from('artists').select('id, name').eq('ingest_state', 'tracks_done').ilike('name', n).limit(2);
    for (const a of data ?? []) {
      const r = await attributeArtist(db, a.id);
      all.push({ id: a.id, ...r });
      console.log(`\n## ${r.artist}  anchors ${r.anchors} · missing ${r.missing} · strong ${r.attributed.length} · weak ${r.weak?.length ?? 0} · rejected ${r.rejected.length}${r.skipped ? ` · SKIPPED ${r.skipped}` : ''}`);
      for (const x of [...r.attributed, ...(r.weak ?? []), ...r.rejected]) {
        const f = x.facts;
        console.log(`  ${x.tier === 'strong' ? '+' : x.tier === 'weak' ? '?' : '-'} ${f.date ?? '?'} [${f.type}] ${f.title.slice(0, 50)} | ${f.isrcCountry ?? '--'} ${f.registrant ?? ''} | ${f.label.slice(0, 24)} | ${x.evidence.join('; ')}${x.against.length ? ' ✗ ' + x.against.join('; ') : ''}`);
      }
    }
  }
  if (out) fs.writeFileSync(out, JSON.stringify(all, null, 1));
}

if (process.argv[1]?.endsWith('gaps-attribution.ts')) main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
