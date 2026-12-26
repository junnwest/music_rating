/**
 * Read-only audit: Latin-named Korean artists whose Korean name (name_native) looks like a LEGAL
 * name rather than their stage name (2026-12-26).
 *
 * WHY. Lil Moshpit showed as 이휘민 in Korean mode (his legal name; he releases as Lil Moshpit, and
 * as 휘민 only inside 그루비룸). English Wikipedia redirects stage names to legal-name articles, and
 * the Korean-name backfills followed those redirects. A scan found ~170 more: G-DRAGON → 권지용,
 * Mad Clown → 조동림, KUSH → 김병훈. Korean mode shows name_native whenever it is Hangul, so each one
 * displays the person's legal name instead of the name they perform under.
 *
 * SUSPECT: Latin primary name, Hangul name_native that does not sound like it (soundDistance > 0.5),
 * shaped like a personal name (2-4 syllables, a common surname first), country KR or none.
 *
 * EVIDENCE per suspect, from MusicBrainz (one getArtist request each, 1 req/s):
 *   legal      MB lists name_native as an alias of type "Legal name"            → confirmed legal name
 *   stage      MB lists name_native as the primary ko alias or "Artist name"     → keep (stage name)
 *   alt        another Hangul alias SOUNDS like the Latin name (G-DRAGON → 지드래곤) → candidate replacement
 * Writes nothing.
 *   npx tsx --env-file=.env.local scripts/audit-legal-names.ts --out=scripts/data/legal-names-audit.json
 */
import * as fs from 'node:fs';
import { getDB } from './itunes-ingest-core';
import { getArtist } from './mb-client';
import { soundDistance } from '../lib/sj/koreanName';

const SURNAMES = new Set('김이박최정강조윤장임한오서신권황안송류전홍고문양손배백허유남심노하곽성차주우구민진나지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용예봉경사부황보남궁제갈선우독고'.split(''));
const looksLikePersonalName = (h: string) => /^[가-힣]{2,4}$/.test(h) && SURNAMES.has(h[0]);

async function main() {
  const out = process.argv.find(a => a.startsWith('--out='))?.slice(6);
  const db = getDB();
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('artists').select('id, name, name_native, country, popularity')
      .not('name_native', 'is', null).or('country.eq.KR,country.is.null').range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const suspects = rows.filter(r => !/[가-힣]/.test(r.name) && looksLikePersonalName(r.name_native) && soundDistance(r.name, r.name_native) > 0.5);
  console.log(`scanned ${rows.length} · suspects ${suspects.length}`);

  const result: any[] = [];
  for (const s of suspects) {
    const { data: ext } = await db.from('artist_external_ids').select('external_id').eq('artist_id', s.id).eq('source', 'musicbrainz').maybeSingle();
    let verdict = 'no-mb', legalAlias: string | null = null, alt: string | null = null, mbTypes: string[] = [];
    if (ext?.external_id) {
      const d = await getArtist(ext.external_id as string).catch(() => null);
      if (!d) verdict = 'mb-unavailable';
      else {
        const same = d.aliases.filter(a => a.name === s.name_native);
        mbTypes = same.map(a => `${a.type ?? '-'}${a.primary ? '*' : ''}${a.locale ? '@' + a.locale : ''}`);
        const hangulAlts = d.aliases.filter(a => /[가-힣]/.test(a.name) && a.name !== s.name_native && a.type !== 'Legal name');
        alt = hangulAlts.filter(a => soundDistance(s.name, a.name) <= 0.34).sort((x, y) => soundDistance(s.name, x.name) - soundDistance(s.name, y.name))[0]?.name ?? null;
        legalAlias = d.aliases.find(a => a.type === 'Legal name' && /[가-힣]/.test(a.name))?.name ?? null;
        if (same.some(a => a.type === 'Legal name') || legalAlias === s.name_native) verdict = 'legal';
        else if (same.some(a => a.primary && (a.locale ?? '').startsWith('ko')) || same.some(a => a.type === 'Artist name')) verdict = 'stage';
        else if (!same.length) verdict = 'not-on-mb';
        else verdict = 'unclear';
      }
    }
    const r = { id: s.id, name: s.name, native: s.name_native, country: s.country, popularity: s.popularity, verdict, mbTypes, legalAlias, alt };
    result.push(r);
    console.log(`${verdict.padEnd(14)} ${s.name.padEnd(26)} ${s.name_native.padEnd(6)} ${mbTypes.join(',').padEnd(22)} ${alt ? '→ ' + alt : ''}`);
  }
  const tally: Record<string, number> = {};
  for (const r of result) tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;
  console.log('\n', tally);
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 1));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
