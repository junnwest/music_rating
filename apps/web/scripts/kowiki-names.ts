/**
 * Korean display names from Korean Wikipedia (2026-12-26).
 *
 * WHY. Korean mode shows artists.name_native when it is Hangul. For Latin-named Korean artists that
 * value often held the person's LEGAL name (Crush → 신효섭, Agust D → 민윤기, Lil Moshpit → 이휘민),
 * because the name backfills followed English-Wikipedia redirects and MusicBrainz marks legal names
 * as primary ko aliases. A 12-26 review settled 36 by hand from Korean Wikipedia + Melon and showed
 * the reliable signal: a Korean Wikipedia music article opens with the name Korean sources use,
 *     크러쉬(Crush, 본명: 신효섭, 1992년 …)는 대한민국의 가수이다.
 *     T.O.P(본명: 최승현, …)은 대한민국의 래퍼이자 …
 *     권민식(…)은 예명 '식케이'(Sik-K)로 더 잘 알려진 대한민국의 래퍼이다.
 * The LEAD name (or the 예명 '…' in the third form) is the display name; 본명/한국명 is the legal name.
 * The article TITLE is not used: Lizzy's is 박수아 (a later name) while the intro leads with 리지.
 *
 * IDENTITY. An article is ours only if its intro names our Latin name (in the leading brackets, or as
 * the lead itself) and it is about a musician. Searching "Crush" also returns CL and 유경.
 *
 * WHAT IT WRITES. Only one case: the name_native we hold IS the legal name the article gives, and the
 * article's display name differs. Then name_native := the display name: Hangul (크러쉬), or our Latin
 * name when Korean Wikipedia leads with Latin (T.O.P), which pickHangulName treats as "no Korean name".
 * Everything else (no name held, other disagreements) goes to a review file, never written.
 * Writes are guarded on the old value and logged with prev for revert.
 *
 *   npx tsx --env-file=.env.local scripts/kowiki-names.ts --limit=50            # dry run
 *   npx tsx --env-file=.env.local scripts/kowiki-names.ts --artist=Crush
 *   npx tsx --env-file=.env.local scripts/kowiki-names.ts --limit=50 --write
 *   npx tsx --env-file=.env.local scripts/kowiki-names.ts --suspects            # re-check legal-name suspects (dry)
 *   npx tsx --env-file=.env.local scripts/kowiki-names.ts --wikidata            # Wikidata only, all (dry)
 *
 * FALLBACK. Artists with no Korean Wikipedia article are checked on Wikidata by MusicBrainz ID
 * (wikidata-names.ts), under the same write-only-when-we-hold-the-legal-name rule.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDB, type DB } from './itunes-ingest-core';
import { soundDistance } from '../lib/sj/koreanName';
import { wikidataByMbid, decideWikidata, mbidsFor } from './wikidata-names';

const UA = 'sillajuku-catalog-builder/1.0 (admin@sillajuku.com)'; // same as backfill-phonetic-ko (Wikimedia UA policy)
const GAP_MS = Number(process.env.KOWIKI_GAP_MS ?? 1500); // 12-26: ~2 req/s got "too many requests"
const RECHECK_DAYS = Number(process.env.KOWIKI_RECHECK_DAYS ?? 90);
const STATE = path.resolve('scripts/data/kowiki-names-state.json');
export const KOWIKI_LOG = path.resolve('scripts/data/kowiki-names-writes.jsonl');
export const KOWIKI_REVIEW = path.resolve('scripts/data/kowiki-names-review.jsonl');

export class WikiRateLimited extends Error {}
let last = 0;
async function api(params: Record<string, string>): Promise<any> {
  // A burst gets "too many requests" for a while (12-26): wait a minute and retry, 3 times.
  for (let i = 0; ; i++) {
    try { return await apiOnce(params); }
    catch (e) { if (!(e instanceof WikiRateLimited) || i >= 2) throw e; await new Promise(r => setTimeout(r, 60_000)); }
  }
}
async function apiOnce(params: Record<string, string>): Promise<any> {
  const wait = last + GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  const u = new URL('https://ko.wikipedia.org/w/api.php');
  for (const [k, v] of Object.entries({ format: 'json', formatversion: '2', ...params })) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (res.status === 429 || /too many requests/i.test(text.slice(0, 200))) throw new WikiRateLimited('ko.wikipedia rate limit');
  try { return JSON.parse(text); } catch { throw new Error(`ko.wikipedia: non-JSON (${res.status})`); }
}

const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[‐‑–—]/g, '-').replace(/[^\p{L}\p{N}]/gu, '');
const isHangul = (s: string) => /[가-힣]/.test(s) && !/[A-Za-z]/.test(s.replace(/\s*JK$/, ''));
const MUSIC = /가수|래퍼|음악가|프로듀서|싱어송라이터|작곡가|작사가|그룹|밴드|아이돌|DJ|보컬|멤버|뮤지션|힙합/;

export interface KowikiName { pageid: number; title: string; lead: string; display: string; legal: string[]; first: string }

/** Parse the first sentence of an intro. Null when it does not look like a person/act intro. */
export function parseIntro(title: string, pageid: number, first: string): KowikiName | null {
  const m = first.match(/^([^(（]{1,40}?)\s*[(（]([^)）]*)[)）]/);
  if (!m) return null;
  // "엔시티드림은 (NCT DREAM) 대한민국의…": a topic particle before a spaced bracket is not part of the name.
  const spaced = /\s[(（]/.test(first.slice(m[1].length, m[1].length + 3)) || /\s$/.test(m[1]);
  const lead = spaced ? m[1].trim().replace(/(은|는)$/, '') : m[1].trim();
  // Not an act: an album/single article (《…》, "…") or a sentence ("D-DAY는 대한민국 래퍼 …").
  if (/^[《〈「『"“]/.test(lead) || /[은는이가]\s/.test(lead) || lead.split(/\s+/).length > 4) return null;
  // Legal-name markers are read from the whole opening, not just the first brackets: Tiger JK's
  // "(Tiger JK, 본명: 제이케이 서 (Jaykay Seo), 한국명: 서정권, …)" nests brackets.
  const head = first.slice(0, 220);
  const legal: string[] = [];
  for (const re of [/본명\s*[:：]?\s*([^,，;()（）]+)/g, /한국명\s*[:：]?\s*([^,，;()（）]+)/g])
    for (const x of head.matchAll(re)) legal.push(x[1].trim());
  // Quoted (예명 '식케이') or bare before a bracket (복현은 예명 쿤디판다(Khundi Panda)로 …, missed until 12-26).
  const alias = first.match(/예명\s*['‘"“]([^'’"”]+)['’"”]/) ?? first.match(/예명\s*([^\s'‘"“(（,，]{1,20})\s*[(（]/);
  const display = alias ? alias[1].trim() : lead;
  if (alias) legal.push(lead); // "권민식(…)은 예명 '식케이'…": the lead is the legal name
  return { pageid, title, lead, display, legal, first };
}

/** Does this intro name our artist? Our Latin name in the leading brackets, or as the lead/display. */
export function namesUs(k: KowikiName, latin: string, ours?: string | null): boolean {
  const n = norm(latin);
  if (n.length < 2) return false;
  // Or: the article's legal name is the one we hold AND its lead sounds like our Latin name
  // (Lizzy: "리지(본명: 박수영, …)" never writes "Lizzy").
  const anchored = !!ours && k.legal.some(l => norm(l) === norm(ours));
  if (anchored && soundDistance(latin, k.display) <= 0.34) return true;
  // Matched on the Latin name alone, the article must be about a Korean act: our Brandy, Eno, HiRO
  // and TOTO are Korean composers/lyricists, and CAMILA a Korean girl group, yet their names found
  // Brandy Norwood, Brian Eno and the American band Toto (12-26). Anchored matches skip this check:
  // Jay Park's article calls him "미국의 가수" but its 한국명 is the name we hold.
  const korean = anchored || /대한민국|한국/.test(k.first);
  if (norm(k.lead) === n || norm(k.display) === n) return korean;
  // The Latin name must be its own bracketed entry ("크러쉬(Crush, 본명: …)"), not a word inside a
  // legal name: JISOO matched "조슈아(Joshua, 본명: 조슈아 지수 홍, …)" in the 12-26 dry run.
  const entries = (k.first.match(/[(（]([^)）]*)[)）]/)?.[1] ?? '').split(/[,，;]/).map(x => x.replace(/^\s*(영어|스페인어|일본어)\s*[:：]\s*/, '')).map(norm);
  return entries.includes(n) && korean;
}

/** Find the Korean Wikipedia intro for a Latin-named artist. Null when no article clearly names them. */
export async function lookupKowiki(latin: string, ours?: string | null): Promise<KowikiName | null> {
  const s = await api({ action: 'query', list: 'search', srsearch: `"${latin}"`, srlimit: '5' });
  const ids: number[] = (s.query?.search ?? []).map((x: any) => x.pageid);
  if (!ids.length) return null;
  const e = await api({ action: 'query', prop: 'extracts', exintro: '1', explaintext: '1', exsentences: '1', pageids: ids.join('|') });
  const pages: any[] = e.query?.pages ?? [];
  const hits = ids.map(id => pages.find(p => p.pageid === id)).filter(Boolean)
    .map(p => parseIntro(p.title, p.pageid, String(p.extract ?? '').replace(/\n/g, ' ')))
    .filter((k): k is KowikiName => !!k && MUSIC.test(k.first) && !/음반 목록|의 음반|앨범이다/.test(k.title + k.first.slice(0, 60)) && namesUs(k, latin, ours));
  // Two different people both naming us (e.g. a group and its member): don't guess.
  const distinct = [...new Set(hits.map(h => norm(h.display)))];
  return distinct.length === 1 ? hits[0] : null;
}

export type Decision = { action: 'set' | 'review' | 'ok'; value?: string; reason: string };

/** What to do with an artist given the article. Writes only when we hold the legal name. */
export function decide(latin: string, ours: string | null, k: KowikiName): Decision {
  const display = norm(k.display) === norm(latin) ? latin : k.display;
  const want = isHangul(display) ? display : norm(display) === norm(latin) ? latin : null;
  if (!want) return { action: 'review', reason: `display "${k.display}" is neither Hangul nor our Latin name` };
  if (ours && norm(ours) === norm(want)) return { action: 'ok', reason: 'matches' };
  // aespa(에스파), EXO(엑소): the Korean name we hold is the one in the brackets.
  const inner = k.first.match(/[(（]([^)）]*)[)）]/)?.[1] ?? '';
  if (ours && inner.split(/[,，;]/).map(x => norm(x)).includes(norm(ours)) && !k.legal.some(l => norm(l) === norm(ours))) return { action: 'ok', reason: 'held name is the bracketed Korean name' };
  const oursIsLegal = !!ours && k.legal.some(l => norm(l) === norm(ours)) && norm(ours) !== norm(k.display);
  if (oursIsLegal) return { action: 'set', value: want, reason: `held legal name ${ours}; Korean Wikipedia leads with ${k.display}` };
  return { action: 'review', value: want, reason: ours ? `held ${ours}, Korean Wikipedia ${k.display}` : `no Korean name held; Korean Wikipedia ${k.display}` };
}

type State = { done: Record<string, string> };
const loadState = (): State => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { done: {} }; } };

/** Latin-named Korean artists (country KR, or no country with the ko tag), most popular first. */
export async function kowikiQueue(db: DB, all = false): Promise<{ id: string; name: string; name_native: string | null }[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('artists').select('id, name, name_native, popularity')
      .or('country.eq.KR,and(country.is.null,native_language.eq.ko)').order('popularity', { ascending: false, nullsFirst: false }).order('id').range(from, from + 999);
    if (error) throw new Error(`kowiki queue: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const done = loadState().done, cutoff = Date.now() - RECHECK_DAYS * 86_400_000;
  return rows.filter(r => !/[가-힣]/.test(r.name) && (all || !(done[r.id] && Date.parse(done[r.id]) > cutoff)));
}

export async function kowikiSweep(db: DB, queue: { id: string; name: string; name_native: string | null }[], limit: number, write: boolean, log = (s: string) => console.log(s), saveState = true) {
  const st = loadState();
  const t = { checked: 0, found: 0, set: 0, review: 0, ok: 0, wikidata: { looked: 0, found: 0, set: 0, review: 0, ok: 0 } };
  const misses: { id: string; name: string; name_native: string | null }[] = [];
  while (queue.length && t.checked < limit) {
    const a = queue.shift()!;
    const k = await lookupKowiki(a.name, a.name_native);
    t.checked++;
    if (!k) misses.push(a);
    if (k) {
      t.found++;
      const d = decide(a.name, a.name_native, k);
      t[d.action]++;
      if (d.action !== 'ok') log(`  ${d.action.padEnd(6)} ${a.name.padEnd(24)} ${String(a.name_native ?? '-').padEnd(10)} → ${d.value ?? '?'}   (${d.reason}; "${k.first.slice(0, 70)}")`);
      if (d.action === 'set' && write) {
        const { data, error } = await db.from('artists').update({ name_native: d.value }).eq('id', a.id).eq('name_native', a.name_native!).select('id');
        if (!error && data?.length) fs.appendFileSync(KOWIKI_LOG, JSON.stringify({ at: new Date().toISOString(), artist: a.id, name: a.name, prev: a.name_native, next: d.value, page: k.pageid, intro: k.first.slice(0, 160) }) + '\n');
      }
      if (d.action === 'review' && write) fs.appendFileSync(KOWIKI_REVIEW, JSON.stringify({ at: new Date().toISOString(), artist: a.id, name: a.name, held: a.name_native, wiki: d.value ?? k.display, reason: d.reason, page: k.pageid, intro: k.first.slice(0, 160) }) + '\n');
    }
    if (write && k) st.done[a.id] = new Date().toISOString();
  }
  // Fallback: no Korean Wikipedia article → Wikidata by MusicBrainz ID, batched.
  const w = misses.length ? await wikidataPass(db, misses, write, log) : null;
  if (w) { t.wikidata = w.counts; if (write) for (const id of w.done) st.done[id] = new Date().toISOString(); }
  if (write && saveState) fs.writeFileSync(STATE, JSON.stringify(st));
  return t;
}

type Counts = { looked: number; found: number; set: number; review: number; ok: number };
/** Wikidata check for artists (by their MusicBrainz ID). Null when Wikidata could not be reached:
 *  the caller then leaves them for next time rather than marking them done. */
export async function wikidataPass(db: DB, artists: { id: string; name: string; name_native: string | null }[], write: boolean, log = (s: string) => console.log(s)): Promise<{ counts: Counts; done: string[] } | null> {
  const counts: Counts = { looked: 0, found: 0, set: 0, review: 0, ok: 0 };
  let wd: Awaited<ReturnType<typeof wikidataByMbid>>, mb: Map<string, string>;
  try { mb = await mbidsFor(db, artists.map(a => a.id)); wd = await wikidataByMbid([...mb.values()]); }
  catch (e) { log(`  wikidata failed: ${(e as Error).message}`); return null; }
  for (const a of artists) {
    counts.looked++;
    const w = mb.has(a.id) ? wd.get(mb.get(a.id)!) : undefined;
    const d = w ? decideWikidata(a.name, a.name_native, w) : null;
    if (!w || !d || d.action === 'skip') continue;
    counts.found++;
    counts[d.action]++;
    if (d.action !== 'ok') log(`  wd:${d.action.padEnd(6)} ${a.name.padEnd(21)} ${String(a.name_native ?? '-').padEnd(10)} → ${d.value ?? '?'}   (${d.reason}; ${w.qid})`);
    if (d.action === 'set' && write) {
      const { data, error } = await db.from('artists').update({ name_native: d.value }).eq('id', a.id).eq('name_native', a.name_native!).select('id');
      if (!error && data?.length) fs.appendFileSync(KOWIKI_LOG, JSON.stringify({ at: new Date().toISOString(), source: 'wikidata', artist: a.id, name: a.name, prev: a.name_native, next: d.value, qid: w.qid, label: w.label, birth: w.birth }) + '\n');
    }
    if (d.action === 'review' && write) fs.appendFileSync(KOWIKI_REVIEW, JSON.stringify({ at: new Date().toISOString(), source: 'wikidata', artist: a.id, name: a.name, held: a.name_native, wiki: d.value, reason: d.reason, qid: w.qid }) + '\n');
  }
  return { counts, done: artists.map(a => a.id) };
}

async function main() {
  const arg = (f: string) => process.argv.find(x => x.startsWith(`${f}=`))?.split('=').slice(1).join('=');
  const db = getDB();
  const write = process.argv.includes('--write');
  if (arg('--artist')) {
    const { data } = await db.from('artists').select('id, name, name_native').eq('name', arg('--artist')!).limit(3);
    for (const a of data ?? []) {
      const k = await lookupKowiki(a.name, a.name_native);
      console.log(a.name, a.name_native, '→', k ? decide(a.name, a.name_native, k) : 'no article', k?.first.slice(0, 120) ?? '');
    }
    return;
  }
  if (process.argv.includes('--wikidata')) {
    // Wikidata alone over every Latin-named Korean artist (ignores the recheck state; writes stay strict).
    const all = await kowikiQueue(db, true);
    const lim = Number(arg('--limit') ?? all.length);
    console.log(`wikidata over ${Math.min(lim, all.length)} of ${all.length}`);
    console.log((await wikidataPass(db, all.slice(0, lim), write))?.counts, write ? '' : '(dry run)');
    return;
  }
  if (process.argv.includes('--suspects')) {
    // One-off re-check after a parser fix: only artists whose Hangul name does not sound like the Latin
    // one (where legal names hide), ignoring the 90-day state. Same strict write rule.
    const sus = (await kowikiQueue(db, true)).filter(a => a.name_native && /[가-힣]/.test(a.name_native) && soundDistance(a.name, a.name_native) > 0.34);
    console.log(`suspects ${sus.length}`);
    console.log(await kowikiSweep(db, sus, Number(arg('--limit') ?? sus.length), write, undefined, false), write ? '' : '(dry run)');
    return;
  }
  const q = await kowikiQueue(db);
  console.log(`queue ${q.length}`);
  const r = await kowikiSweep(db, q, Number(arg('--limit') ?? 50), write);
  console.log(r, write ? '' : '(dry run)');
}

if (process.argv[1]?.endsWith('kowiki-names.ts')) main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
