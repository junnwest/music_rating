/**
 * Manual MBID overrides for the small set of generic single-word stage names that
 * the resolver can't disambiguate from same-named foreign artists (RENOVATION_PLAN §4.1).
 * Keyed by normalized seed name (lowercase, punctuation-stripped) → MusicBrainz artist MBID.
 *
 * Fill these by looking up the correct artist on musicbrainz.org and pasting the MBID
 * from the URL (/artist/<MBID>). Until filled, these names resolve to `needs_review`
 * (safe) rather than a wrong match.
 *
 * Filled 2026-06-26 by verifying each MBID against MusicBrainz (country=KR + alias
 * carrying the stage name + genre). Verification notes below each entry.
 *
 * STILL UNRESOLVED (left as `needs_review` on purpose — a wrong override is worse than
 * a safe skip; "missing > wrong"). These three don't surface their Korean artist in MB
 * search even at limit 25 / KR-filtered, so we don't guess:
 *   dean   → Korean R&B singer DEAN (정재원) — MB search returns Dean Martin/Blunt/etc.
 *   gray   → Korean producer GRAY / AOMG (이성화) — MB search returns Macy/Dobie/Steve Gray
 *   kai    → EXO's KAI — MB search returns the Australian rapper / German acts
 * To resolve later: find each on musicbrainz.org, confirm KR + correct discography, add below.
 */
export const MB_ARTIST_OVERRIDES: Record<string, string> = {
  // TOMORROW X TOGETHER — KR, k-pop, aliases include "TXT" (bare "TXT" hits a Depeche remixer)
  'txt': '9d027d72-790e-40ec-bbb7-61aa613457de',
  // Apink — KR, k-pop, alias "A Pink" (bare "A Pink" hits a production-music composer)
  'a pink': '9102bdf6-b03e-4470-9f78-12127c4995cc',
  // Loco — KR (Seoul), Korean rapper, alias 로꼬 (bare "Loco" hits Loco Locass / Mr. Loco)
  'loco': '9e9e2a33-905c-4436-8ad8-8d9df00ba23d',
  // 우원재 (Woo Won-jae) — KR, alias "Woo" (bare "Woo" hits classical pianists / null-country acts)
  'woo': 'b22efa02-ca72-4aa7-a81d-838e60dc81c7',
  // MISO — KR, singer-songwriter/producer, alias "Miso" (bare "MISO" hits a Croatian + a D&B producer)
  'miso': '175f54d4-250b-435e-a522-60f2dde15401',
};

/**
 * MusicBrainz release groups that MB credits to the WRONG artist, so ingesting them would put another
 * act's record on one of our artist pages. MB is a source, not ground truth: these are cases where
 * published discographies (namu.wiki, Wikipedia, label pages) contradict it. mb-ingest skips them on
 * every ingest and re-poll. Each entry: who MB credits, who actually made it, and the evidence.
 * Removing an entry lets the next re-poll re-ingest it. Better still, fix the credit on MusicBrainz
 * itself, then remove it from here.
 */
export const MB_REJECTED_RELEASE_GROUPS: Record<string, string> = {
  // "Detergent Hymns" (2015): MB credits Swings the Korean rapper (b24471a9…). It's the debut of
  // Swings, a Washington, D.C. trio (Quiet Year Records / Exploding in Sound; Stereogum 2015).
  // Absent from namu.wiki and Wikipedia discographies of the rapper. Found 2026-11-24.
  'b781262e-594c-4c9f-96b2-26d9b30c57bb': 'Swings (KR rapper) ← D.C. band Swings',
  // "Unreleased Joints" Vol. 1/4/5/6 (2004): MB has them as Official EPs ([no label], no barcode), but
  // Discogs lists all six volumes as 12" "Unofficial Release", "Not On Label", cat. KAN-001…006
  // (discogs.com/release/1716654 etc.): fan-pressed white-label vinyl, not Kanye releases. Found 2026-11-30.
  'd81cb777-8224-4258-a3b2-b9e8ee1861e3': 'Ye ← unofficial white-label vinyl (Unreleased Joints Vol. 1)',
  '387a45c4-bb95-3bda-bd88-737598846690': 'Ye ← unofficial white-label vinyl (Unreleased Joints Vol. 4)',
  '4c4fec13-4eab-45e5-84fa-4254ab89d2c4': 'Ye ← unofficial white-label vinyl (Unreleased Joints Vol. 5)',
  '3b82f373-1543-4b4f-a400-ca2101659508': 'Ye ← unofficial white-label vinyl (Unreleased Joints Vol. 6)',
};
