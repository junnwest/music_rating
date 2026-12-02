/**
 * One-time cleanup for the rule in junk-rule.ts: promo-only groups the bootleg cleanup kept, and
 * no-label "Official" compilations. (Re-polls apply the same rule from mb-ingest.ts from now on.)
 *
 * TWO STEPS, so Jun sees the delete list first:
 *   1. Report (default). Judges every candidate (one MusicBrainz request each, plus Apple/Deezer
 *      lookups when the cheap checks don't decide) and appends verdicts to --out (JSON lines, so
 *      an interrupted run resumes where it stopped).
 *   2. --apply-from=<report>. Deletes the `remove` verdicts after re-checking, per group, that
 *      MusicBrainz still shows the same editions and that no user data (rating, review, list/mix
 *      item, pin, save) references it. Backup first: scripts/data/junk-rgs-backup-<date>.jsonl.
 *
 * Candidates:
 *   --promo-from=<unofficial-rgs report>   promo-only non-singles found by audit-unofficial-rgs.ts
 *   --nolabel-artists=<id,id,...>          held MB compilations of these artists (no-label check)
 *
 *   npx tsx --env-file=.env.local scripts/audit-junk-rgs.ts --promo-from=scripts/data/unofficial-rgs-applied-2.json
 *   npx tsx --env-file=.env.local scripts/audit-junk-rgs.ts --apply-from=scripts/data/junk-rgs-report.jsonl
 *
 * --rejudge-from=<report>: re-run only the streaming check for "not on Apple or Deezer" verdicts and
 * append the new verdict (the latest line per group wins). Used after the check was strengthened.
 */
import * as fs from 'node:fs';
import { getDB } from './itunes-ingest-core';
import { browseReleaseGroupEditions, MbUnavailableError } from './mb-client';
import { judgeJunk, hasNoUserData, isPromoOnly, isNoLabel, onStreaming, streamingArtist, type JunkKind } from './junk-rule';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const OUT = arg('--out') ?? 'scripts/data/junk-rgs-report.jsonl';
const APPLY_FROM = arg('--apply-from');
const REJUDGE_FROM = arg('--rejudge-from');
const LIMIT = Number(arg('--limit') ?? Infinity);
const db = getDB();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface Cand { rgId: string; mbid: string; artistId: string; artist: string; title: string; type: string | null; kind: JunkKind }
interface Verdict extends Cand { remove: boolean; reason: string; at: string }

/** Full edition list or null (truncated / MB down after retries): absence must be provable. */
async function editions(mbid: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const one = await browseReleaseGroupEditions(mbid);
      return one.truncated ? null : one.releases;
    } catch (e) {
      if (!(e instanceof MbUnavailableError)) throw e;
      await sleep(30_000 * (attempt + 1)); // MB outages here last minutes (2026-11-30: 502s for ~20 min)
    }
  }
  return null;
}

async function candidates(): Promise<Cand[]> {
  const out: Cand[] = [];
  const promoFrom = arg('--promo-from');
  if (promoFrom) {
    for (const f of JSON.parse(fs.readFileSync(promoFrom, 'utf8')) as any[]) {
      if (f.ratings > 0 || f.type === 'single') continue;
      if (!f.statuses?.length || !f.statuses.every((s: string) => s === 'Promotion')) continue;
      out.push({ rgId: f.rgId, mbid: f.mbid, artistId: f.artistId, artist: f.artist, title: f.title, type: f.type, kind: 'promo' });
    }
  }
  const ids = arg('--nolabel-artists')?.split(',').filter(Boolean) ?? [];
  for (const id of ids) {
    const { data: a } = await db.from('artists').select('name').eq('id', id).maybeSingle();
    const { data } = await db.from('release_groups').select('id, mb_release_group_id, title, release_group_type')
      .eq('primary_artist_id', id).eq('release_group_type', 'compilation').not('mb_release_group_id', 'is', null);
    for (const g of (data ?? []) as any[]) out.push({ rgId: g.id, mbid: g.mb_release_group_id, artistId: id, artist: a?.name ?? '', title: g.title, type: g.release_group_type, kind: 'nolabel' });
  }
  return out;
}

async function report() {
  const done = new Set(fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).rgId) : []);
  const todo = (await candidates()).filter(c => !done.has(c.rgId)).slice(0, LIMIT);
  console.log(`[junk] ${todo.length} candidate(s) to judge (${done.size} already in ${OUT})`);
  const tally: Record<string, number> = {};
  let n = 0;
  for (const c of todo) {
    n++;
    const { data: row } = await db.from('release_groups').select('id').eq('id', c.rgId).maybeSingle();
    if (!row) continue; // already gone (merged / retired since the report)
    const eds = await editions(c.mbid);
    const v = eds ? await judgeJunk(db, { id: c.rgId, title: c.title, type: c.type, artistId: c.artistId }, eds, c.kind)
                  : { remove: false, reason: 'editions unknown (truncated or MB down)' };
    const rec: Verdict = { ...c, ...v, at: new Date().toISOString() };
    fs.appendFileSync(OUT, JSON.stringify(rec) + '\n');
    tally[`${v.remove ? 'REMOVE' : 'keep'}: ${v.reason}`] = (tally[`${v.remove ? 'REMOVE' : 'keep'}: ${v.reason}`] ?? 0) + 1;
    if (n % 100 === 0) console.log(`  ${n}/${todo.length}  ${JSON.stringify(tally)}`);
  }
  console.log(`[junk] done ${n}: ${JSON.stringify(tally, null, 1)}`);
  console.log(`  report → ${OUT}  (delete with --apply-from=${OUT})`);
}

async function apply(file: string) {
  const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Verdict);
  const latest = new Map(all.map(v => [v.rgId, v])); // last verdict per group wins
  const rm = [...latest.values()].filter(v => v.remove).slice(0, LIMIT);
  const backup = `scripts/data/junk-rgs-backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`;
  console.log(`[junk] APPLY: ${rm.length} group(s) marked remove; backup ${backup}`);
  let deleted = 0, kept = 0;
  for (const v of rm) {
    const eds = await editions(v.mbid);
    // Re-verify the MusicBrainz fact the verdict rests on; streaming/twin checks aren't re-run.
    const still = eds && (v.kind === 'promo' ? isPromoOnly(eds) : isNoLabel(eds));
    if (!still) { kept++; console.log(`  ~ kept "${v.title}" (${v.artist}): MusicBrainz changed`); continue; }
    if (!(await hasNoUserData(db, v.rgId))) { kept++; console.log(`  ~ kept "${v.title}" (${v.artist}): has user data`); continue; }
    const { data: row } = await db.from('release_groups').select('*, releases(*)').eq('id', v.rgId).maybeSingle();
    if (!row) continue;
    fs.appendFileSync(backup, JSON.stringify({ at: new Date().toISOString(), verdict: v, row }) + '\n');
    const { error } = await db.from('release_groups').delete().eq('id', v.rgId);
    if (error) console.warn(`  ! ${v.title}: ${error.message}`); else deleted++;
    if ((deleted + kept) % 100 === 0) console.log(`  ${deleted + kept}/${rm.length} deleted ${deleted} kept ${kept}`);
  }
  console.log(`[junk] done: DELETED ${deleted}, kept ${kept}, backup ${backup}`);
}

async function rejudge(file: string) {
  const latest = new Map(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Verdict).map(v => [v.rgId, v]));
  const todo = [...latest.values()].filter(v => v.remove && /not on Apple or Deezer/.test(v.reason)).slice(0, LIMIT);
  console.log(`[junk] re-judging ${todo.length} off-streaming verdict(s)`);
  let flipped = 0, n = 0;
  for (const v of todo) {
    n++;
    // The first pass already ran Apple search on the main + native name; only a romanized alias is new.
    const sa = await streamingArtist(db, v.artistId);
    const alias = /\p{Script=Latin}/u.test(sa.names[0] ?? '') ? null : sa.names.slice(2).find(x => /^[\p{Script=Latin}\d\s\p{P}]+$/u.test(x));
    if (await onStreaming(v.title, sa, { appleNames: alias ? [alias] : [] })) {
      flipped++;
      fs.appendFileSync(file, JSON.stringify({ ...v, remove: false, reason: 'on streaming', at: new Date().toISOString() }) + '\n');
      console.log(`  + kept "${v.title}" (${v.artist}): found on streaming`);
    }
    if (n % 25 === 0) console.log(`  ${n}/${todo.length} flipped ${flipped}`);
  }
  console.log(`[junk] re-judge done: ${flipped} of ${todo.length} now kept (on streaming)`);
}

(APPLY_FROM ? apply(APPLY_FROM) : REJUDGE_FROM ? rejudge(REJUDGE_FROM) : report()).then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
