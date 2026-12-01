/**
 * Find (and with --apply, remove) Apple-only releases that belong to a DIFFERENT act of the same name.
 *
 * For every artist that has MusicBrainz releases AND Apple-only releases (source='itunes', not linked
 * to MB) AND a stored itunes_artist_id: fetch that Apple artist's discography and ask
 * appleIdentityEvidence whether it shares a title with our MB catalogue other than a self-titled one.
 * No such title = the Apple id was never proven to be this artist (see itunes-identity.ts), so its
 * Apple-only rows are unproven.
 *
 * REPORT-ONLY by default. --apply (decided 2026-11-24: "auto-delete, keep rated"):
 *   - backs up every row it will touch to scripts/data/itunes-identity-backup-<date>.json first,
 *   - deletes the artist's Apple-only release groups that carry no user data (any rating, review,
 *     list/mix item, pin or save sets the row aside in the report instead),
 *   - clears artists.itunes_artist_id so the recency lane re-resolves it under the stricter rule.
 * Artists with no MB releases are skipped: there is nothing to prove identity against.
 *
 *   npx tsx --env-file=.env.local scripts/audit-itunes-identity.ts --country=KR --limit=50
 *   npx tsx --env-file=.env.local scripts/audit-itunes-identity.ts --country=KR --apply
 */
import * as fs from 'node:fs';
import { getDB, normalizeStr } from './itunes-ingest-core';
import { appleIdentityEvidence, identityProven, type AppleAlbumLite } from './itunes-identity';

const arg = (f: string) => process.argv.find(a => a.startsWith(`${f}=`))?.split('=').slice(1).join('=');
const APPLY = process.argv.includes('--apply');
const COUNTRY = arg('--country');
const LIMIT = Number(arg('--limit') ?? Infinity);
const ONLY = arg('--artists')?.split('|');
// Same-name failures are only reported unless confirmed by hand (e.g. from the web audit's evidence).
const CONFIRMED = new Set(arg('--confirm')?.split('|') ?? []);
const nameKey = (s: string | null | undefined) => normalizeStr(s ?? '').replace(/s+/g, '');
const OUT = arg('--out') ?? 'scripts/data/itunes-identity.json';
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const BACKUP = `scripts/data/itunes-identity-backup-${stamp}.json`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const db = getDB();

async function pageAll<T>(q: (from: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

async function appleLookup(appleId: number, store: string): Promise<{ albums: AppleAlbumLite[]; appleName: string | null } | null> {
  for (let t = 0; t < 4; t++) {
    const res = await fetch(`https://itunes.apple.com/lookup?id=${appleId}&entity=album&limit=200${store ? '&country=' + store : ''}`).catch(() => null);
    if (res?.ok) {
      const j = await res.json().catch(() => null);
      if (j) return {
        appleName: (j.results ?? []).find((x: any) => x.wrapperType === 'artist')?.artistName ?? null,
        albums: (j.results ?? []).filter((x: any) => x.collectionName)
          .map((x: any) => ({ title: x.collectionName as string, date: (x.releaseDate ?? '').slice(0, 10) || null, tracks: x.trackCount ?? 0 })),
      };
    }
    await sleep(10_000 * (t + 1)); // Apple throttles with 403/429; back off
  }
  return null; // unknown, never a reason to delete
}
/** Default store + Korean store (Hangul titles). Null if EITHER lookup failed: absence unprovable. */
async function appleAlbums(appleId: number, country: string | null): Promise<{ albums: AppleAlbumLite[]; names: string[] } | null> {
  const a = await appleLookup(appleId, '');
  if (!a) return null;
  if (country !== 'KR') return { albums: a.albums, names: [a.appleName].filter(Boolean) as string[] };
  await sleep(1200);
  const k = await appleLookup(appleId, 'kr');
  return k ? { albums: [...a.albums, ...k.albums], names: [a.appleName, k.appleName].filter(Boolean) as string[] } : null;
}

async function userDataIds(ids: string[]): Promise<Set<string>> {
  const held = new Set<string>();
  for (const table of ['ratings', 'reviews', 'list_items', 'mix_items', 'pinned_albums', 'saved_releases']) {
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await db.from(table).select('release_group_id').in('release_group_id', ids.slice(i, i + 100));
      if (error) throw new Error(`${table}: ${error.message}`); // can't prove absence -> stop, don't delete
      for (const r of data ?? []) held.add((r as any).release_group_id);
    }
  }
  return held;
}

async function main() {
  // Candidate artists: have an Apple id, MB releases and Apple-only releases.
  let arts = await pageAll<any>(from => {
    let q = db.from('artists').select('id, name, name_native, country, itunes_artist_id')
      .eq('ingest_state', 'tracks_done').not('itunes_artist_id', 'is', null).order('id').range(from, from + 999);
    if (COUNTRY) q = q.eq('country', COUNTRY);
    if (ONLY) q = q.in('name', ONLY);
    return q;
  });
  console.log(`[identity] ${arts.length} artist(s) with an Apple id${APPLY ? '  *** APPLY ***' : '  (report only)'}`);

  const report: any[] = [];
  const backup: any[] = [];
  let checked = 0, failed = 0, deleted = 0, keptUserData = 0;
  for (const a of arts) {
    if (checked >= LIMIT) break;
    const groups = await pageAll<any>(from => db.from('release_groups')
      .select('id, title, native_title, first_release_date, source, mb_release_group_id, release_group_type, artist_display, cover_url, releases(total_tracks)')
      .eq('primary_artist_id', a.id).order('id').range(from, from + 999));
    const mbTitles = groups.filter(g => g.mb_release_group_id).flatMap(g => [g.title, g.native_title].filter(Boolean));
    const appleOnly = groups.filter(g => g.source === 'itunes' && !g.mb_release_group_id);
    if (!mbTitles.length || !appleOnly.length) continue;
    checked++;

    const apple = await appleAlbums(a.itunes_artist_id, a.country);
    await sleep(1200);
    if (!apple) { console.warn(`  ? ${a.name}: Apple lookup failed — skipped`); continue; }
    const ours = groups.filter(g => g.mb_release_group_id).map(g => ({
      titles: [g.title, g.native_title].filter(Boolean), date: g.first_release_date,
      tracks: Math.max(0, ...(g.releases ?? []).map((r: any) => r.total_tracks ?? 0)) }));
    const ev = appleIdentityEvidence([a.name, a.name_native], ours, apple.albums);
    if (identityProven(ev)) continue; // proven
    const titles = apple.albums;
    // WRONG ID vs SAME-NAME ACT. When Apple's own name for this id differs from ours, the stored id is
    // simply another artist (BABYMONSTER held NCT DREAM's id, 3RACHA held member HAN's, Asian Glow held
    // DooF's): delete-grade. When the names match, no shared title can also mean a real artist whose MB
    // and Apple catalogues don't overlap (Sweetpea, va1ue): report only, unless --confirm names it.
    // Names include MB aliases (로이킴's real name 김상우, 이승협's stage name J.DON, romanizations).
    const { data: als } = await db.from('artist_aliases').select('alias').eq('artist_id', a.id);
    const ours2 = [a.name, a.name_native, ...((als ?? []).map((x: any) => x.alias))].map(nameKey).filter(Boolean);
    const nameMatch = apple.names.some(n => ours2.includes(nameKey(n)));
    // A Hangul name against a Latin Apple name may be a romanization we hold no alias for
    // (유성은 / "U SungEun"): never delete on that alone.
    const hangulVsLatin = /[가-힣]/.test(a.name ?? '') && apple.names.every(n => !/[가-힣]/.test(n));
    const deletable = (!nameMatch && !hangulVsLatin) || CONFIRMED.has(a.name);
    failed++;
    const entry = { artist: a.name, artistId: a.id, appleId: a.itunes_artist_id, appleName: apple.names[0] ?? null, nameMatch, deletable, appleAlbums: titles.length,
      selfTitledOnly: ev.selfTitledOnly, appleOnly: appleOnly.map(g => ({ id: g.id, title: g.title, date: g.first_release_date })) };
    report.push(entry);
    console.log(`  ✗ ${a.name}: Apple ${a.itunes_artist_id} shares ${ev.selfTitledOnly ? 'only a self-titled release' : 'no title'} with MB — ${appleOnly.length} Apple-only row(s) · Apple name "${apple.names[0] ?? '?'}" ${deletable ? (nameMatch || hangulVsLatin ? '[confirmed]' : '[wrong id]') : (nameMatch ? '[same name: review]' : '[possible romanization: review]')}`);

    if (APPLY && deletable) {
      // REASSIGN BEFORE DELETING. A wrong id is often a real artist we also hold: YEONJUN carried TXT's
      // id, MONSTA X carried member KIHYUN's. Their releases are real, just on the wrong page. If a
      // catalogue artist owns this Apple id (or a stored id of theirs equals it), move the rows there,
      // except titles that artist already has (those are duplicates and get deleted below).
      let rest = appleOnly;
      if (!CONFIRMED.has(a.name)) {
        // itunes_artist_id is UNIQUE, so the wrong artist is usually the only holder: fall back to
        // exactly one catalogue artist named as Apple names this id (NCT DREAM, TOMORROW X TOGETHER...).
        let { data: owner } = await db.from('artists').select('id, name').eq('itunes_artist_id', a.itunes_artist_id).neq('id', a.id).maybeSingle();
        if (!owner && apple.names[0]) {
          const pat = apple.names[0].replace(/[\\%_]/g, m => `\\${m}`);
          const { data: byName } = await db.from('artists').select('id, name').eq('ingest_state', 'tracks_done').ilike('name', pat).neq('id', a.id).limit(2);
          if (byName?.length === 1) owner = byName[0];
        }
        if (owner) {
          const { data: theirs } = await db.from('release_groups').select('title').eq('primary_artist_id', owner.id);
          const have = new Set((theirs ?? []).map((t: any) => nameKey(t.title)));
          const move = appleOnly.filter(g => !have.has(nameKey(g.title)));
          if (move.length) {
            backup.push({ artist: a.name, artistId: a.id, movedTo: owner.id, groups: move });
            fs.writeFileSync(BACKUP, JSON.stringify(backup, null, 1));
            await db.from('release_groups').update({ primary_artist_id: owner.id }).in('id', move.map(g => g.id));
            console.log(`    → moved ${move.length} to ${owner.name}`);
          }
          rest = appleOnly.filter(g => have.has(nameKey(g.title)));
        }
      }
      const held = await userDataIds(rest.map(g => g.id));
      const doomed = rest.filter(g => !held.has(g.id));
      keptUserData += rest.length - doomed.length;
      if (doomed.length) {
        const { data: rels } = await db.from('releases').select('*').in('release_group_id', doomed.map(g => g.id));
        backup.push({ artist: a.name, artistId: a.id, appleId: a.itunes_artist_id, groups: doomed, releases: rels ?? [] });
        fs.writeFileSync(BACKUP, JSON.stringify(backup, null, 1)); // written BEFORE the delete
        for (let i = 0; i < doomed.length; i += 100) {
          const { error } = await db.from('release_groups').delete().in('id', doomed.slice(i, i + 100).map(g => g.id));
          if (error) console.warn(`  ! delete ${a.name}: ${error.message}`); else deleted += Math.min(100, doomed.length - i);
        }
      }
      await db.from('artists').update({ itunes_artist_id: null }).eq('id', a.id).eq('itunes_artist_id', a.itunes_artist_id);
    }
    if (checked % 25 === 0) fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
  }
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
  console.log(`\n[identity] checked ${checked} · failed identity ${failed} · rows ${report.reduce((s, r) => s + r.appleOnly.length, 0)}`
    + (APPLY ? ` · deleted ${deleted} · set aside (user data) ${keptUserData} · backup ${BACKUP}` : ' (report only)'));
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
