/**
 * Wikidata fallback for the Korean-name check (2026-12-26).
 *
 * WHY. kowiki-names.ts only knows artists that have a Korean Wikipedia article. Wikidata covers more
 * of them, and its entries carry the MusicBrainz artist ID (P434), so the match is exact: no name
 * guessing. Melon/Genie/Bugs/Vibe forbid bots in robots.txt and Namuwiki's Cloudflare blocks
 * automated clients, so they are not used.
 *
 * WHAT WIKIDATA GIVES. The Korean label (rdfs:label@ko) and the birth name (P1477). The label is NOT
 * a reliable display name on its own (12-26 probe): Lizzy → 박수아 (a later legal name), Lil Moshpit →
 * 이휘민, Agust D → 슈가 (his other name), DEAN → "딘 (가수)". Birth names are often romanized
 * ("Shin Hyo-seob"), so only Hangul ones count.
 *
 * WHAT IT WRITES. The same single case as kowiki-names: the name_native we hold IS a Hangul birth name
 * on Wikidata, and the Korean label differs from every birth name AND sounds like our Latin name
 * (soundDistance ≤ 0.2, the display threshold) or equals it. Then name_native := the label (Hangul),
 * or our Latin name when the label is Latin. Everything else that disagrees goes to the review file.
 */
import { soundDistance } from '../lib/sj/koreanName';
import type { DB } from './itunes-ingest-core';

const UA = 'sillajuku-catalog-builder/1.0 (admin@sillajuku.com)';
const ENDPOINT = 'https://query.wikidata.org/sparql';
const BATCH = 25; // 50 timed out at 60 s on the 12-26 full run
const GAP_MS = Number(process.env.WIKIDATA_GAP_MS ?? 2000);
const KOREA = 'Q884';
const MAX_SOUND = 0.2;

export interface WikidataName { qid: string; label: string | null; birth: string[]; korean: boolean }

const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
const hangulOnly = (s: string) => /[가-힣]/.test(s) && !/[A-Za-z]/.test(s.replace(/\s*JK$/, ''));

let last = 0;
async function sparql(q: string): Promise<any[]> {
  for (let i = 0; ; i++) {
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    last = Date.now();
    let res: Response;
    try {
      res = await fetch(`${ENDPOINT}?format=json&query=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': UA, Accept: 'application/sparql-results+json' }, signal: AbortSignal.timeout(60_000),
      });
    } catch (e) { if (i < 2) { await new Promise(r => setTimeout(r, 30_000)); continue; } throw e; }
    if ((res.status === 429 || res.status >= 500) && i < 2) {
      await new Promise(r => setTimeout(r, Number(res.headers.get('retry-after') ?? 60) * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`wikidata ${res.status}`);
    return (await res.json()).results.bindings;
  }
}

/** Wikidata names for MusicBrainz artist IDs. Missing MBIDs have no entry (or no entry linked). */
export async function wikidataByMbid(mbids: string[]): Promise<Map<string, WikidataName>> {
  const out = new Map<string, WikidataName>();
  const ok = mbids.filter(m => /^[0-9a-f-]{36}$/.test(m));
  for (let i = 0; i < ok.length; i += BATCH) {
    const vals = ok.slice(i, i + BATCH).map(m => `"${m}"`).join(' ');
    const rows = await sparql(`SELECT ?mbid ?item ?ko (GROUP_CONCAT(DISTINCT ?bn; separator="|") AS ?birth) (GROUP_CONCAT(DISTINCT ?c; separator="|") AS ?ctry) WHERE {
      VALUES ?mbid { ${vals} } ?item wdt:P434 ?mbid .
      OPTIONAL { ?item rdfs:label ?ko FILTER(lang(?ko) = "ko") }
      OPTIONAL { ?item wdt:P1477 ?bn }
      OPTIONAL { ?item wdt:P27|wdt:P495 ?c }
    } GROUP BY ?mbid ?item ?ko`);
    const seen = new Map<string, number>();
    for (const b of rows) seen.set(b.mbid.value, (seen.get(b.mbid.value) ?? 0) + 1);
    for (const b of rows) {
      if (seen.get(b.mbid.value)! > 1) continue; // one MBID on two entries: don't guess
      out.set(b.mbid.value, {
        qid: b.item.value.replace(/^.*\//, ''),
        // "딘 (가수)": a disambiguation suffix is not part of the name.
        label: b.ko?.value.replace(/\s*\([^)]*\)\s*$/, '').trim() || null,
        birth: (b.birth?.value ?? '').split('|').map((x: string) => x.trim()).filter(Boolean),
        korean: (b.ctry?.value ?? '').split('|').some((c: string) => c.endsWith(`/${KOREA}`)),
      });
    }
  }
  return out;
}

export type WdDecision = { action: 'set' | 'review' | 'ok' | 'skip'; value?: string; reason: string };

export function decideWikidata(latin: string, ours: string | null, w: WikidataName): WdDecision {
  if (!w.label) return { action: 'skip', reason: 'no Korean label' };
  if (!w.korean) return { action: 'skip', reason: 'not a Korean act on Wikidata' };
  const want = norm(w.label) === norm(latin) ? latin : hangulOnly(w.label) ? w.label : null;
  if (!want) return { action: 'skip', reason: `label "${w.label}" is neither Hangul nor our Latin name` };
  if (ours && norm(ours) === norm(want)) return { action: 'ok', reason: 'matches' };
  const births = w.birth.filter(hangulOnly).map(norm);
  const oursIsBirth = !!ours && births.includes(norm(ours));
  const labelIsBirth = births.includes(norm(want));
  const soundsLikeUs = want === latin || soundDistance(latin, want) <= MAX_SOUND;
  if (oursIsBirth && !labelIsBirth && soundsLikeUs)
    return { action: 'set', value: want, reason: `held birth name ${ours}; Wikidata label ${w.label}` };
  // Many Korean entries just carry the Latin name as the ko label (Colde over our 콜드): no signal.
  if (want === latin && ours && !oursIsBirth) return { action: 'ok', reason: 'label is the Latin name' };
  return { action: 'review', value: want, reason: `${ours ? `held ${ours}` : 'no Korean name held'}, Wikidata label ${w.label}${labelIsBirth ? ' (a birth name)' : soundsLikeUs ? '' : ' (does not sound like the Latin name)'}` };
}

/** MusicBrainz IDs for our artist ids. */
export async function mbidsFor(db: DB, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from('artist_external_ids').select('artist_id, external_id')
      .eq('source', 'musicbrainz').in('artist_id', ids.slice(i, i + 200));
    if (error) throw new Error(`mbids: ${error.message}`);
    for (const r of data ?? []) out.set(r.artist_id as string, r.external_id as string);
  }
  return out;
}
