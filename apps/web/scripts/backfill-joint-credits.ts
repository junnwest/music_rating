/**
 * Credit co-artists on Apple/Deezer-sourced joint releases already in the catalogue.
 *
 * Release groups not linked to MusicBrainz never got release_group_artists rows beyond the primary, so
 * "SUPERBEE & UNEDUCATED KID" showed on SUPERBEE's page only (2026-11-30). New ingests write them
 * (writeJointCredits in itunes-ingest-core.ts, which holds the matching rules); this applies the same
 * function to existing groups whose artist_display looks joint. Additive, idempotent. Report-only
 * without --apply (in report mode nothing is written, so it only counts candidates).
 *
 *   npx tsx --env-file=.env.local scripts/backfill-joint-credits.ts
 *   npx tsx --env-file=.env.local scripts/backfill-joint-credits.ts --apply
 */
import { getDB, writeJointCredits } from './itunes-ingest-core';

const APPLY = process.argv.includes('--apply');
const db = getDB();
const JOINT = /\s(?:&|×)\s|,\s|\sand\s/i;

async function main() {
  const groups: { id: string; primary_artist_id: string; artist_display: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('release_groups').select('id, primary_artist_id, artist_display')
      .is('mb_release_group_id', null).not('artist_display', 'is', null).order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    groups.push(...((data ?? []) as any[]).filter(g => JOINT.test(g.artist_display)));
    if (!data || data.length < 1000) break;
  }
  console.log(`[joint-credits] ${groups.length} non-MB group(s) with a joint-looking credit${APPLY ? '  *** APPLY ***' : '  (report only)'}`);
  if (!APPLY) { console.log('  e.g. ' + groups.slice(0, 6).map(g => g.artist_display).join(' · ')); return; }
  let credited = 0, groupsTouched = 0, n = 0, errors = 0;
  for (const g of groups) {
    const added = await writeJointCredits(db, g.id, g.primary_artist_id, g.artist_display).catch(e => {
      if (errors++ < 5) console.warn(`  ! ${g.artist_display}: ${e instanceof Error ? e.message : e}`); // a swallowed error hid a NOT NULL bug once
      return 0;
    });
    if (added) { credited += added; groupsTouched++; }
    if (++n % 500 === 0) console.log(`  ${n}/${groups.length} · groups credited ${groupsTouched} · co-artists ${credited} · errors ${errors}`);
  }
  console.log(`[joint-credits] done: ${groupsTouched} group(s), ${credited} co-artist credit(s) added, ${errors} error(s)`);
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
