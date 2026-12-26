/**
 * sillajuku data pipeline — the single long-running orchestrator (RENOVATION_PLAN §5).
 *
 *   npm run pipeline            # discover + ingest, loops forever (leave it running)
 *   npm run pipeline -- --once  # drain the queue once, then exit
 *   npm run pipeline:status     # live dashboard (separate command)
 *
 * Lanes (this file):
 *   • DISCOVER — curated seed at startup + self-feeding top-up (ListenBrainz + Wikipedia)
 *     that keeps the queue fed so the catalog grows over a week instead of idling.
 *   • INGEST — drain the queue via MusicBrainz (single 1-req/s worker), with FRESHNESS
 *     woven in: every Nth ingest (and whenever the queue is empty) it re-polls a due
 *     artist (next_check_at passed) for new releases. Both share the one MB worker.
 *   • EMBEDDINGS — Jina, concurrent.
 *   • QC — DB-only, concurrent: snapshots integrity (the mb-audit invariants) and
 *     auto-requeues transiently-failed rows (self-healing), capped by attempt_count.
 *   • GAPFILL — iTunes fallback (covers, empty tracklists, MB-missing artists), append-only
 *     + source-tagged. Slow/bounded with a NON-FATAL 403 breaker (backs off, never exits).
 *   • NEWRELEASES — daily MB date-window sweep ("what came out since X?") that flags the catalog
 *     artists credited on anything new as due, so FRESHNESS re-polls artists that ACTUALLY have a
 *     new release. This is what makes whole-catalog recency achievable at all: per-artist polling
 *     of 67.5k artists is ~200k MB requests (~2.3 days/cycle); the window sweep is ~250.
 * Plus per-lane heartbeat + startup stale-reset + freshness bootstrap.
 *
 * Tuning (env): DISCOVER_LOW_WATER, DISCOVER_TARGET, DISCOVER_CEILING, DISCOVER_POLL_MS,
 * FRESHNESS_EVERY, QC_POLL_MS, QC_MAX_ATTEMPTS, GAPFILL_POLL_MS, GAPFILL_GROUP_BATCH,
 * GAPFILL_ARTIST_BATCH, GAPFILL_BLOCK_COOLDOWN_MS, NEWRELEASES, NEWRELEASES_INTERVAL_MS,
 * NEWRELEASES_LOOKBACK_DAYS, NEWRELEASES_LOOKAHEAD_DAYS. Flags: --no-discover, --no-qc, --no-embed,
 * --no-gapfill, --discover-only, --once, --limit=N, --fresh-focus.
 *
 * Recency-first preset — new releases for artists we already have, minimal catalog growth:
 *   npm run pipeline -- --fresh-focus --no-embed
 * (= --no-discover + AREA_DISCOVERY=0 + FRESHNESS_EVERY=3, with NEWRELEASES still on.)
 *
 * Why a single INGEST worker: MusicBrainz is a hard global ~1 req/s limit, so more
 * workers can't go faster — they'd just contend. State lives in the DB
 * (artist_ingestion_queue + the MBID-idempotent writer), so a crash/restart resumes
 * cleanly: stale 'processing' rows are reset to 'pending' on startup.
 */

import { getDB, resolveArtist, ingestArtist, nextCheckAt, HeavilyFeaturedError, healArtistNames, RECENT_DAYS, type DB } from './mb-ingest';
import { normalizeStr } from './itunes-ingest-core';
import { embedReleaseGroupsBatch, embeddingsEnabled } from './mb-enrich';
import { listenBrainzTopUp } from './mb-discover';
import { wikipediaTopUp, REGIONS } from './build-global-queue';
import { integrityCheck, requeueFailures, recomputePriorities } from './mb-qc';
import { gapfillGroups, gapfillSkippedArtists, MigrationNeeded } from './mb-gapfill';
import { runDeezerFallback, pickArtistBridged, ingestDeezerArtist } from './mb-deezer-fallback';
import { searchArtists as dzSearchArtists } from './deezer-client';
import { ItunesBlockedError, resetBlock, itunesBlocked } from './itunes-client';
import { mbLastActivityAt, countArtistReleaseGroups, getArtist, MbUnavailableError } from './mb-client';
// Countries whose artists normally have a native-script name (Hangul / kana-kanji / hanzi).
const NATIVE_NAME_COUNTRIES = new Set(['KR', 'KP', 'JP', 'CN', 'TW', 'HK']);
import { SEED } from './seed-artists';
import { scanArtistRecency, type RecencyArtist } from './discover-itunes-recency';
import { scanArtistRecencySpotify, type RecencyArtist as RecencyArtistSpotify } from './discover-spotify-recency';
import { SpotifyBlockedError, resetSpotifyBlock, spotifyBlocked } from './spotify-client';
import { spotifyCircuitRemainingMs } from './spotify-circuit';
import { reconcileItunesMb } from './reconcile-itunes-mb';
import { discoverArea } from './discover-mb-area';
import { discoverNewReleases } from './discover-mb-newreleases';
import { scoreBatch, scoreArtist, saveScore, RESCORE_DAYS } from './coverage';
import { fillDeezerGaps } from './deezer-gapfill';
import { coversQueue, coversSweep } from './covers-from-page';
import { kowikiQueue, kowikiSweep, WikiRateLimited } from './kowiki-names';
import fs from 'node:fs';
import path from 'node:path';

const ONCE = process.argv.includes('--once');
const DISCOVER_ONLY = process.argv.includes('--discover-only');
const NO_EMBED = process.argv.includes('--no-embed');
// --fresh-focus: spend the MB budget on NEW RELEASES for the artists we already have, instead of
// on growing the catalog. Turns off both expansion lanes (DISCOVER top-up, AREA sweep) and
// interleaves freshness re-polls far more often. Everything it does is also settable one knob at a
// time (--no-discover / AREA_DISCOVERY=0 / FRESHNESS_EVERY); this is just the one-flag preset.
const FRESH_FOCUS = process.argv.includes('--fresh-focus');
const NO_DISCOVER = process.argv.includes('--no-discover') || FRESH_FOCUS; // disable the self-feeding lane (drain-only)
const NO_QC = process.argv.includes('--no-qc');             // disable the QC lane
const NO_GAPFILL = process.argv.includes('--no-gapfill');   // disable the iTunes GAPFILL lane
const LIMIT = (() => { const a = process.argv.find(x => x.startsWith('--limit=')); return a ? parseInt(a.split('=')[1], 10) : Infinity; })();
const DRAIN_ONCE = ONCE || Number.isFinite(LIMIT); // bounded runs: drain then exit
const IDLE_MS = 30_000;

// ── self-feeding DISCOVER lane tuning (env-overridable) ────────────────────────
// The lane tops up the queue when `pending` runs low, so the catalog GROWS over a
// week instead of idling once the curated seed drains. Kept controlled (the old
// uncontrolled Last.fm snowball is what drifted the catalog Western):
//   • bounded per top-up (refill toward TARGET, never more),
//   • a lifetime CEILING on auto-discovered rows (a hard backstop against runaway),
//   • region-curated Wikipedia rotation as the counterweight to ListenBrainz drift.
const envInt = (name: string, d: number) => { const v = process.env[name]; const n = v ? parseInt(v, 10) : NaN; return Number.isFinite(n) ? n : d; };
const DISCOVER_LOW_WATER = envInt('DISCOVER_LOW_WATER', 40);   // top up when pending < this
const DISCOVER_TARGET    = envInt('DISCOVER_TARGET', 200);     // refill pending toward this
const DISCOVER_CEILING   = envInt('DISCOVER_CEILING', 12000);  // lifetime cap on auto-discovered rows
const DISCOVER_POLL_MS   = envInt('DISCOVER_POLL_MS', 60_000); // re-check cadence while above low-water

// Demand-driven queue priorities; see migration 20260922000000 (200 listening / 100 miss / 0 bulk).
const MISS_PRIORITY = 100;
// How long to stand down when MusicBrainz stops answering. mbGet already backs off internally (six
// attempts, up to 60s each), so reaching here means MB has been unavailable for minutes; re-picking
// the row immediately would just spin. Env-overridable for tests.
const MB_UNAVAILABLE_BACKOFF_MS = envInt('MB_UNAVAILABLE_BACKOFF_MS', 120_000);
const TASTE_PRIORITY = 200;
// Check logged search misses every Nth ingest rather than only when the queue is fully idle.
const MISSES_EVERY = envInt('MISSES_EVERY', 25);

// Watchdog: the supervisor only restarts a lane that THROWS; a lane hung on an unguarded
// await (e.g. a Supabase call with no timeout) never throws → it stalls forever. For the MB
// worker we arm a watchdog that forces a restart once it's been idle this long — judged by
// BOTH no heartbeat AND no MB request dispatch, so a slow/throttled artist (still making MB
// calls between beats) is never mistaken for a hang. 0 disables it.
const INGEST_STALE_MS    = envInt('INGEST_STALE_MS', 600_000); // 10 min
// A permanently-hung artist would otherwise restart-loop forever: watchdog fires → the stranded
// row resets to pending → claimNext re-serves the same (oldest) row → hangs again, blocking the
// whole queue. Auto-skip it after this many watchdog-forced hangs (0 disables). 3 is chosen so a
// merely-slow artist that recovers within a couple of transient MB stalls is NOT skipped.
const INGEST_MAX_HANGS   = envInt('INGEST_MAX_HANGS', 3);

// ── FRESHNESS + QC tuning (env-overridable) ────────────────────────────────────
// FRESHNESS shares the single MB worker (one re-poll every FRESHNESS_EVERY new ingests,
// plus whenever the queue is empty) so growth never fully starves re-checks. QC is
// DB-only, so it runs as its own concurrent lane.
const FRESHNESS_EVERY = envInt('FRESHNESS_EVERY', FRESH_FOCUS ? 3 : 20); // 1 re-poll per N new ingests (0 = off)
// How far out to park an artist whose re-poll can NEVER succeed (heavily-featured, > MAX_INGEST_RGS
// — Dylan/Beatles/Mozart class). The queue path skips these terminally; freshness has no "skipped"
// state, so a far-future next_check_at is the equivalent. Deliberately NOT null: bootstrapFreshness()
// re-schedules every null next_check_at at startup, which would walk straight back into the loop.
const FRESHNESS_HEAVY_SKIP_DAYS = envInt('FRESHNESS_HEAVY_SKIP_DAYS', 3650); // ~10y = "don't come back"
// Backoff for a re-poll that failed for any OTHER reason (network blip, MB 503, bad data). Short,
// because those are usually transient — but never zero, or the same artist is re-claimed forever.
const FRESHNESS_ERROR_BACKOFF_DAYS = envInt('FRESHNESS_ERROR_BACKOFF_DAYS', 1);
// When a user searches for an artist MusicBrainz doesn't have (common for niche/underground
// acts — MB's coverage is thinnest exactly there), recover it from Deezer instead of dropping
// the miss. Demand-driven + confident-match-only, so it's naturally bounded and clean. Default
// on (set MISS_DEEZER_FALLBACK=0 to disable). This is the standing answer to "we can't rely
// 100% on MusicBrainz" — it fills MB's gaps with what real users actually look for.
const MISS_DEEZER_FALLBACK = process.env.MISS_DEEZER_FALLBACK !== '0';
// The Deezer miss-fallback only fires on GENUINE, REPEATED demand for something we truly lack:
//   • db_count = 0 (the catalog returned NOTHING — a low-but-nonzero count usually means we DO
//     have it under a variant, i.e. a matching bug, not a data gap), and
//   • the same query missed >= this many times (a one-off typo shouldn't trigger an ingest).
const MISS_MIN_DEMAND = envInt('MISS_MIN_DEMAND', 2);
const QC_POLL_MS      = envInt('QC_POLL_MS', 3_600_000);        // QC cadence (default 1h)
const QC_MAX_ATTEMPTS = envInt('QC_MAX_ATTEMPTS', 5);           // give up requeuing a row after N tries
const TIER_INTERVAL_MS= envInt('TIER_INTERVAL_MS', 86_400_000); // re-derive freshness tiers daily

// ── GAPFILL tuning (iTunes — kept deliberately slow/bounded; iTunes IP-blocks on volume) ─
const GAPFILL_POLL_MS    = envInt('GAPFILL_POLL_MS', 1_800_000);     // idle cadence (default 30m)
const GAPFILL_GROUP_BATCH= envInt('GAPFILL_GROUP_BATCH', 25);        // cover/tracklist groups per cycle
const GAPFILL_ARTIST_BATCH = envInt('GAPFILL_ARTIST_BATCH', 3);      // MB-skipped artists per cycle
const GAPFILL_BLOCK_COOLDOWN_MS = envInt('GAPFILL_BLOCK_COOLDOWN_MS', 7_200_000); // back off 2h on a 403 block
const GAPFILL_RECOVER_ARTISTS = process.env.GAPFILL_RECOVER_ARTISTS === '1'; // job C (iTunes skipped-artist recovery) — OFF: pollutes with shadow artists

// ── RECENCY + RECONCILE lanes (iTunes) — bridge MB's lag on recent releases ──
// RECENCY sweeps owned artists in small batches, auto-ingesting recent releases iTunes has but MB
// doesn't yet, through the multi-signal dedup gate (see discover-itunes-recency.ts — "auto but
// safe"). RECONCILE fills mb_release_group_id on those rows once MB catches up so MB's upsert
// dedups against them. Both bounded + gentle (iTunes IP-blocks on volume; shares the block state
// with GAPFILL). ON by default; set RECENCY=0 to disable both.
//
// Catalog-wide as of 2026-09-02 (was hard-scoped to country='KR'): that exact-match filter also
// silently dropped artists who ARE Korean but have a null `country` value (a data gap, not a
// scope decision — e.g. SUPERBEE, Rosy Pereira) and structurally excluded every non-KR artist
// (Fat Joe, Lil Wayne, ...) from any MB-lag mitigation at all, leaving them with no path to a
// new release except MB cataloging it — which for exactly this class of recent/underground drop
// is what's slow in the first place. searchAlbum/fetchDiscography (itunes-client.ts) already try
// a store-agnostic lookup before falling back to a country-specific one, so dropping the WHERE
// filter and passing each artist's OWN `country` (for the ko-search-hint fallback only) is a
// straight widening, not a redesign. Batch/interval bumped 5/30m -> 25/10m so a full sweep of the
// whole catalog (~68k artists, was ~12k KR-only) finishes in comparable wall-clock time to the
// old KR-only cadence instead of stretching to months; iTunes call volume per unit time roughly
// triples, still well inside what the existing 403 cooldown is built to absorb if that's wrong.
const RECENCY = process.env.RECENCY !== '0';
const RECENCY_BATCH     = envInt('RECENCY_BATCH', 25);          // artists scanned per cycle
const RECENCY_POLL_MS   = envInt('RECENCY_POLL_MS', 600_000);   // 10m between cycles
const RECENCY_SINCE_MONTHS = envInt('RECENCY_SINCE_MONTHS', 12);
const RECONCILE_POLL_MS = envInt('RECONCILE_POLL_MS', 86_400_000); // daily
const RECENCY_STATE = path.resolve('scripts/pipeline-recency-state.json');
// Tiered pass (2026-11-10). The id-cursor sweep above reaches any one artist only about once a month
// (~70k artists at 25 per 10 min), so a new release from an artist people actually follow could sit
// missing for weeks (asdf by 기리보이/씨잼/블랙넛, out 11-04, still absent 11-10). Before each sweep batch,
// the lane now re-scans artists in the freshness tiers 'hot' (every RECENCY_HOT_DAYS) and 'active'
// (every RECENCY_ACTIVE_DAYS), oldest scan first, up to RECENCY_TIER_BATCH per cycle. While that
// backlog is large (first run: ~15k artists), cycles repeat after RECENCY_CATCHUP_MS (20s) instead of the
// full poll interval. Last-scan times live in RECENCY_TIER_STATE ({artistId: ISO}).
const RECENCY_HOT_DAYS    = envInt('RECENCY_HOT_DAYS', 2);
const RECENCY_ACTIVE_DAYS = envInt('RECENCY_ACTIVE_DAYS', 7);
const RECENCY_TIER_BATCH  = envInt('RECENCY_TIER_BATCH', 25);
const RECENCY_CATCHUP_MS  = envInt('RECENCY_CATCHUP_MS', 20_000);
const RECENCY_TIER_STATE = path.resolve('scripts/pipeline-recency-tier-state.json');

// ── RECENCY-SPOTIFY lane: a second, independent MB-lag bridge alongside the iTunes one.
// Added 2026-09-02 after checking 9 releases confirmed absent from BOTH MusicBrainz and
// iTunes — Spotify had 6 of them, same-day. The two sources don't fully overlap (neither
// covers everything), so this runs alongside RECENCY rather than replacing it, with its
// own cursor file/circuit state so a block on one source never stalls the other. Same
// "auto but safe" dedup gate as the iTunes version (see discover-spotify-recency.ts).
// ON by default alongside RECENCY; RECENCY=0 disables both (one flag, since they serve
// the same purpose and there's no scenario for wanting one without the other).
const RECENCY_SPOTIFY_BATCH   = envInt('RECENCY_SPOTIFY_BATCH', 25);
const RECENCY_SPOTIFY_POLL_MS = envInt('RECENCY_SPOTIFY_POLL_MS', 600_000);
const RECENCY_SPOTIFY_STATE = path.resolve('scripts/pipeline-recency-spotify-state.json');

// ── DEEZER fallback lane (recover genuinely MB-missing artists from Deezer) — OFF by
// default; opt in with DEEZER_FALLBACK=1 once standalone runs prove it clean. Clean by
// construction (no shadow artists possible) + guarded, but it's a blind auto-writer, so
// it's gated like job C until trusted. Generic names still go to mb-overrides, not here.
const DEEZER_FALLBACK = process.env.DEEZER_FALLBACK === '1';
const DEEZER_BATCH    = envInt('DEEZER_BATCH', 5);
const DEEZER_POLL_MS  = envInt('DEEZER_POLL_MS', 1_800_000); // 30m idle cadence

// ── AREA discovery lane (MB country/area sweep) — keeps KR coverage tracking MusicBrainz over ──
// time so newly-catalogued artists get queued without a manual re-run (the gap that let 민수/음율/
// miiro slip through). Idempotent (queues only genuinely-new MBIDs) + INFREQUENT: a full sweep pages
// ~15k artists at MB's ~1 req/s (~4m of MB calls), so it runs at most weekly and is gated by a
// persisted last-run timestamp (survives restarts — a plain sleep-first loop would never fire on a
// pipeline that restarts more often than the interval). ON by default; AREA_DISCOVERY=0 disables.
const AREA_DISCOVERY = process.env.AREA_DISCOVERY !== '0' && !FRESH_FOCUS;
const AREA_COUNTRY   = process.env.AREA_DISCOVERY_COUNTRY ?? 'KR';
const AREA_CITIES    = process.env.AREA_DISCOVERY_CITIES ?? 'Seoul,Busan,Incheon,Daegu,Gwangju,Daejeon'; // country-null residual
const AREA_INTERVAL_MS = envInt('AREA_DISCOVERY_INTERVAL_MS', 604_800_000); // run at most once a week
const AREA_CHECK_MS  = envInt('AREA_DISCOVERY_CHECK_MS', 3_600_000);        // re-check the due-gate hourly
const AREA_STATE = path.resolve('scripts/pipeline-area-state.json');

/* DEDUP DETECTION — the duplicate class REGENERATES, so finding it has to be recurring.
   iTunes and MusicBrainz each insert the same release under its own language's title, so every
   ingest cycle mints new cross-language twins: 1,631 were merged in an earlier sweep and 284 more
   on 2026-10-11. The ingest-time fix was written, measured and reverted (see dedup-by-duration.ts's
   header) because durations are the only trustworthy evidence and they do not exist yet when the
   group row is written -- the decision point and the evidence are in the wrong order. Detection
   therefore belongs here, after tracks land.

   REPORT-ONLY BY DEFAULT, deliberately. Merging deletes production rows, and the class has a live
   false-positive neighbour: 初星学園 ships one "-Solo Version Album-" per member on the same day,
   13 tracks each over identical backing music, so the signatures match while the releases differ.
   The --cross-source-only filter excludes that shape, but an unattended delete still wants a human
   to have looked once. This lane surfaces the count; `npm run dedup:kr:apply` does the merging.
   Set DEDUP_AUTO_APPLY=1 only if you have accepted that trade. */
const DEDUP_DETECT     = process.env.DEDUP_DETECT !== '0';
// ON by default since 2026-11-24 (Jun's decision), now that detection is the measured twin rule
// (detect-twins.ts) and every run writes a backup first. DEDUP_AUTO_APPLY=0 returns to report-only.
const DEDUP_AUTO_APPLY = process.env.DEDUP_AUTO_APPLY !== '0';
const DEDUP_INTERVAL_MS = envInt('DEDUP_INTERVAL_MS', 86_400_000);  // once a day
const DEDUP_CHECK_MS    = envInt('DEDUP_CHECK_MS', 3_600_000);      // re-check the due-gate hourly
// ── BACKFILL lane (iTunes) — old albums MB never catalogued, for artists we already hold ──
// discover-itunes-backfill.ts was a manual tool, so gaps stayed until someone noticed: Uneducated Kid
// had 4 of ~11 albums/EPs, J-Tong 5 of 7 (reported 2026-11-30); its own header says MB has 7 of P-Type's
// ~35. The lane runs its resumable KR sweep (persisted cursor, iTunes-block back-off, six guards incl.
// identity proof) in small slices: BACKFILL_BATCH artists every BACKFILL_POLL_MS, ~1,200/day, a full
// KR pass in ~2 weeks, then it starts over. Albums/EPs only; suspects stay review-only. BACKFILL=0 off.
const BACKFILL         = process.env.BACKFILL !== '0';
const BACKFILL_BATCH   = envInt('BACKFILL_BATCH', 25);
const BACKFILL_POLL_MS = envInt('BACKFILL_POLL_MS', 1_800_000);
const DEDUP_STATE = path.resolve('scripts/pipeline-dedup-state.json');
// ── COVERAGE + GAPS lanes (2026-12-14) — measure each artist's gap against Deezer, then fill the
// biggest gaps first. Every other fallback lane picks artists by a selector (country = 'KR', tier,
// a name match) and silently never looks at an artist that fails it: D-Hack had 4 of 41 releases
// because MB never set his country AND he was `known` tier. coverage.ts has the rules.
//   COVERAGE: scores COVERAGE_BATCH artists per pass (Deezer only, no MB/Apple load); ~70k artists
//   in ~4 days at the defaults, then re-scores anything older than 30 days. COVERAGE=0 off.
//   GAPS: takes the GAPS_BATCH highest gap_score artists not tried in 30 days, runs the identity-
//   gated Apple backfill on each (singles included; suspects stay review-only), re-scores, and records
//   the result. GAPS=0 off.
const COVERAGE          = process.env.COVERAGE !== '0';
const COVERAGE_BATCH    = envInt('COVERAGE_BATCH', 50);
const COVERAGE_POLL_MS  = envInt('COVERAGE_POLL_MS', 30_000);
const GAPS              = process.env.GAPS === '1'; // OFF since 12-15: biggest gaps were mostly mixed same-name pages
const GAPS_BATCH        = envInt('GAPS_BATCH', 5);
const GAPS_MIN_SCORE    = envInt('GAPS_MIN_SCORE', 3);  // one missing album/EP, or three singles
const GAPS_POLL_MS      = envInt('GAPS_POLL_MS', 300_000);
// Then Deezer for what Apple couldn't fill (deezer-gapfill.ts). GAPS_DEEZER=0 off. Per-pass cap: each
// release costs one Deezer request per track (ISRCs), and the rest is picked up after the retry window.
// COVERS: coverless groups get the cover of the same release on the artist's own Apple/Deezer page
// (covers-from-page.ts). 12-25 hand review: 70/70 title matches right; date+tracks guarded after
// 5/73 misses. Null-only writes, logged to scripts/data/covers-lane-writes.jsonl. COVERS=0 disables.
const COVERS            = process.env.COVERS !== '0';
const COVERS_BATCH      = envInt('COVERS_BATCH', 25);       // artists per cycle
const COVERS_PACE_MS    = envInt('COVERS_PACE_MS', 3_000);  // between artists (one iTunes lookup each)
const COVERS_POLL_MS    = envInt('COVERS_POLL_MS', 21_600_000); // queue empty: rebuild in 6h
// KONAMES: Korean display names from Korean Wikipedia intros (kowiki-names.ts). Writes only when the
// name we hold is the legal name the article gives (PSY 박재상 → 싸이); everything else goes to
// scripts/data/kowiki-names-review.jsonl. KONAMES=0 disables.
const KONAMES           = process.env.KONAMES !== '0';
const KONAMES_BATCH     = envInt('KONAMES_BATCH', 20);        // artists per cycle (~3 s each at the 1.5 s gap)
const KONAMES_POLL_MS   = envInt('KONAMES_POLL_MS', 86_400_000); // queue empty: rebuild daily
const GAPS_DEEZER       = process.env.GAPS_DEEZER === '1'; // OFF since 12-15: mixed Deezer pages imported other artists
const GAPS_DEEZER_MAX   = envInt('GAPS_DEEZER_MAX', 25);

// ── NEWRELEASES lane (MB date-window sweep) — how the WHOLE catalog stays current ──
// FRESHNESS alone can't do this: ~3 MB requests per artist × 67.5k artists ≈ 2.3 days of solid MB
// time per full cycle, so new releases were always weeks stale. This lane asks MB the inverted
// question — "what came out since X?" — at ~1 request per 100 release groups (~340/day worldwide),
// then flags ONLY the catalog artists credited on those groups as due now. FRESHNESS then re-polls
// artists that demonstrably have something new instead of blindly cycling everyone. See
// discover-mb-newreleases.ts for why it's a re-swept WINDOW and not an incremental cursor.
// ON by default; NEWRELEASES=0 disables. Gated by a persisted timestamp like AREA, so restarting
// the pipeline often doesn't re-sweep on every boot.
const NEWRELEASES = process.env.NEWRELEASES !== '0';
const NEWRELEASES_INTERVAL_MS = envInt('NEWRELEASES_INTERVAL_MS', 86_400_000); // daily
const NEWRELEASES_CHECK_MS    = envInt('NEWRELEASES_CHECK_MS', 3_600_000);     // re-check the due-gate hourly
const NEWRELEASES_LOOKBACK    = envInt('NEWRELEASES_LOOKBACK_DAYS', 45);
const NEWRELEASES_LOOKAHEAD   = envInt('NEWRELEASES_LOOKAHEAD_DAYS', 30);
const NEWRELEASES_STATE = path.resolve('scripts/pipeline-newreleases-state.json');

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }
const now = () => new Date().toISOString();

// ── heartbeat ───────────────────────────────────────────────────────────────
const laneLastBeat = new Map<string, number>(); // in-process heartbeat clock for the watchdog
async function beat(db: DB, lane: string, patch: Record<string, unknown>) {
  laneLastBeat.set(lane, Date.now());
  await db.from('pipeline_lanes').upsert(
    { lane, updated_at: now(), ...patch },
    { onConflict: 'lane' },
  );
}

// ── DISCOVER (seed): load the curated seed list once at startup (deduped). Ongoing
// breadth is handled by discoverLoop (ListenBrainz + Wikipedia) once the seed drains.
async function discoverSeed(db: DB) {
  const rows = SEED.map(s => ({ name: s.name, source: 'seed', source_id: s.region ?? null, status: 'pending' }));
  // UNIQUE(name, source) makes this idempotent — existing rows are ignored.
  await db.from('artist_ingestion_queue').upsert(rows, { onConflict: 'name,source', ignoreDuplicates: true });
  const { count } = await db.from('artist_ingestion_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending');
  await beat(db, 'discover', { status: 'idle', last_active: now(), current_item: `${count ?? 0} pending` });
  console.log(`  [discover] seed loaded — ${count ?? 0} pending in queue`);
}

const WIKI_REGION: Record<string, string> = {
  wikipedia_japan: 'JP', wikipedia_korea: 'KR', wikipedia_greater_china: 'TW',
  wikipedia_south_asia: 'IN', wikipedia_sea: null as unknown as string,
};
function regionOf(row: { source: string; source_id: string | null }): string | null {
  if (row.source === 'seed') return row.source_id;
  return WIKI_REGION[row.source] ?? null;
}

// ── DISCOVER (self-feeding): keep the queue fed so the catalog grows over a week ─
// Concurrent with INGEST: it hits ListenBrainz + Wikipedia (NOT MusicBrainz), so it
// never contends with the 1-req/s INGEST worker. Controlled: bounded per top-up +
// a lifetime ceiling on auto-discovered rows + region-rotated Wikipedia counterweight.
async function queueCount(db: DB, filter: (q: any) => any): Promise<number> {
  const { count } = await filter(db.from('artist_ingestion_queue').select('id', { count: 'exact', head: true }));
  return count ?? 0;
}

async function discoverLoop(db: DB) {
  if (NO_DISCOVER || DRAIN_ONCE) {
    await beat(db, 'discover', { status: NO_DISCOVER ? 'off' : 'idle (drain-only)', last_active: now() });
    return;
  }
  const regionNames = REGIONS.map(r => r.region);
  let regionIdx = 0, totalQueued = 0, errs = 0;
  for (;;) {
    const pending = await queueCount(db, q => q.eq('status', 'pending'));
    const auto = await queueCount(db, q => q.neq('source', 'seed')); // everything not curated-seed

    if (auto >= DISCOVER_CEILING) {
      await beat(db, 'discover', { status: 'idle (ceiling)', last_active: now(), items_done: totalQueued, errors: errs, current_item: `${pending} pending · ${auto}/${DISCOVER_CEILING} ceiling` });
      await sleep(DISCOVER_POLL_MS); continue;
    }
    if (pending >= DISCOVER_LOW_WATER) {
      await beat(db, 'discover', { status: 'idle', last_active: now(), items_done: totalQueued, errors: errs, current_item: `${pending} pending · ${auto}/${DISCOVER_CEILING}` });
      await sleep(DISCOVER_POLL_MS); continue;
    }

    // pending is low and we're under the ceiling → one bounded top-up.
    const want = Math.max(0, Math.min(DISCOVER_TARGET - pending, DISCOVER_CEILING - auto));
    if (want <= 0) { await sleep(DISCOVER_POLL_MS); continue; }
    const region = regionNames[regionIdx++ % regionNames.length];
    await beat(db, 'discover', { status: 'topping up', last_active: now(), items_done: totalQueued, errors: errs, current_item: `want ${want} (lb + wiki:${region})` });
    console.log(`  [discover] pending ${pending} < ${DISCOVER_LOW_WATER} — top up ~${want} (lb + wiki:${region})`);

    let added = 0;
    try {
      const lb = await listenBrainzTopUp(db, { from: 200, per: 6, limit: want });
      added += lb;
      const remaining = want - lb;
      if (remaining > 0) added += await wikipediaTopUp(db, { regions: [region], limit: remaining, fetchNative: false });
      totalQueued += added;
      console.log(`  [discover] queued ${added} new (lb ${lb})`);
    } catch (e) {
      errs++;
      await beat(db, 'discover', { status: 'error', last_active: now(), items_done: totalQueued, errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [discover] ERROR: ${(e as Error).message}`);
      await sleep(DISCOVER_POLL_MS); continue;
    }
    await beat(db, 'discover', { status: 'idle', last_active: now(), items_done: totalQueued, errors: errs, current_item: `+${added} queued` });
    // Yielded nothing (sources momentarily exhausted) → back off a full poll; otherwise
    // loop promptly to keep INGEST fed.
    await sleep(added > 0 ? 5_000 : DISCOVER_POLL_MS);
  }
}

// ── INGEST: claim one pending artist → MB resolve → full ingest → mark done ─────
async function claimNext(db: DB): Promise<{ id: string; name: string; source: string; source_id: string | null } | null> {
  // priority DESC before created_at ASC: demand-driven rows (a user searched for this, or it is in
  // a user's connected listening library) must not sit behind a bulk backlog. On 2026-09-22 a stub
  // drain put ~35k rows in the queue, which at MB's 1 req/s is ~39 hours -- strict FIFO meant a
  // miss queued by a real user today would not be ingested until Wednesday. Within a priority band
  // it is still oldest-first, so bulk ordering is unchanged. Matches idx_artist_queue_claim.
  const { data } = await db.from('artist_ingestion_queue')
    .select('id, name, source, source_id').eq('status', 'pending')
    .order('priority', { ascending: false }).order('created_at').limit(1).maybeSingle();
  if (!data) return null;
  // Single-worker lease: flip to processing (conditional on still pending).
  const { data: claimed } = await db.from('artist_ingestion_queue')
    .update({ status: 'processing' }).eq('id', data.id).eq('status', 'pending').select('id').maybeSingle();
  return claimed ? data : null; // null if another run grabbed it
}

// Is a searched name already in the catalogue? Matches the primary name case-insensitively and then
// artist_aliases by normalized alias, which is what makes a Korean query find the artist we hold
// under a romanized name. Returns the row holding the MOST releases when a name resolves to several,
// since the question being asked is "do we already have this artist's music".
async function heldArtistByName(db: DB, query: string): Promise<{ id: string; own: number; mbid: string | null } | null> {
  const ids = new Set<string>();
  const { data: byName } = await db.from('artists').select('id').ilike('name', query).limit(5);
  for (const r of (byName ?? []) as { id: string }[]) ids.add(r.id);
  if (ids.size === 0) {
    const { data: byAlias } = await db.from('artist_aliases')
      .select('artist_id').eq('alias_norm', normalizeStr(query)).limit(5);
    for (const r of (byAlias ?? []) as { artist_id: string }[]) ids.add(r.artist_id);
  }
  if (ids.size === 0) return null;

  let bestRow: { id: string; own: number; mbid: string | null } | null = null;
  for (const id of ids) {
    const own = await countArtistRGs(db, id);
    const { data: ext } = await db.from('artist_external_ids')
      .select('external_id').eq('artist_id', id).eq('source', 'musicbrainz').limit(1).maybeSingle();
    const row = { id, own, mbid: (ext as { external_id: string } | null)?.external_id ?? null };
    if (!bestRow || row.own > bestRow.own) bestRow = row;
  }
  return bestRow;
}

/**
 * The artist inside a PARTIAL miss (`ios_search_partial`, 2026-11-07): a search where some artists
 * came back but no album or song did -- in practice a "song + artist" query such as
 * "hero family of the year", where the artist wasn't in the catalogue and the artist search only
 * found loose matches ("Sly & the Family Stone"). The full query is not an artist name, and
 * `resolveArtist` falls back to FUZZY matches when there's no exact one, so resolving it as-is
 * could queue the wrong artist.
 *
 * Instead: try runs of words from either end of the query (longest first, at least two words), and
 * accept a run only if we already hold it as an artist (→ a surfacing miss, nothing to ingest) or
 * MusicBrainz has an artist whose name or alias is EXACTLY that run. One-word runs are skipped:
 * "hero" or "love" exact-match some artist far too easily. Costs up to ~2 MB lookups per word.
 */
async function artistSpanOf(db: DB, query: string): Promise<string | null> {
  const words = query.trim().split(/\s+/);
  const spans: string[] = [];
  for (let len = words.length - 1; len >= 2; len--) {
    spans.push(words.slice(words.length - len).join(' ')); // "… family of the year": artist last
    spans.push(words.slice(0, len).join(' '));             // "family of the year hero …": artist first
  }
  for (const span of spans) {
    const held = await heldArtistByName(db, span);
    if (held && held.own > 0) return span;
    const r = await resolveArtist(span, null);
    const norm = normalizeStr(span);
    if (r.best && !r.ambiguous &&
        (normalizeStr(r.best.name) === norm || (r.best.aliases ?? []).some(a => normalizeStr(a) === norm))) return span;
  }
  return null;
}

// ── FRESHNESS: re-poll artists whose next_check_at has passed for new releases ───
// Shares the single MB worker (interleaved inside ingestLoop), since it hits MB too.
// ingestArtist is MBID-idempotent, so a re-poll just adds any new release groups and
// reschedules next_check_at from the artist's priority tier.
async function countArtistRGs(db: DB, artistId: string): Promise<number> {
  const { count } = await db.from('release_groups').select('id', { count: 'exact', head: true }).eq('primary_artist_id', artistId);
  return count ?? 0;
}
// Tier order is deliberate and NOT the same as ordering by next_check_at alone. Sorting purely by
// "most overdue" inverts the priority we actually want: after any long pipeline pause a dormant
// artist scheduled 90 days ago looks more urgent than a hot artist scheduled yesterday, so the
// backlog drains least-important-first. Query tier by tier instead (the composite index
// idx_artists_priority (ingest_priority, next_check_at) exists for exactly this), falling through
// only when a tier has nothing due. Within a tier it's still oldest-due-first.
const FRESHNESS_TIERS = ['hot', 'active', 'known', 'dormant'] as const;
// This CLAIMS the artist (stamps next_check_at forward) rather than merely reading it. Reading
// alone was not enough: refreshArtist can be interrupted by things that are NOT exceptions, so
// tryFreshness's catch never runs and next_check_at stays in the past — leaving this same artist
// the most-due one, re-claimed on the very next pass, forever. Observed live on 2026-08-18 with
// Erik Satie (267 release groups): the INGEST WATCHDOG fired mid-re-poll ("no MB activity 603s" —
// its timer measures MB calls, and the long DB-WRITE phase of a big artist makes none), forcing a
// lane restart every ~11 minutes with zero progress. A crash or power cut does the same thing.
// Claiming makes that impossible however the work ends. A successful re-poll reschedules properly
// on its own (ingestArtist resets next_check_at), so the only cost is that an interrupted re-poll
// waits for its next natural slot instead of retrying immediately.
async function claimDueFreshness(db: DB): Promise<{ id: string; name: string; mbid: string } | null> {
  for (const tier of FRESHNESS_TIERS) {
    const { data: row } = await db.from('artists')
      .select('id, name')
      .eq('ingest_state', 'tracks_done')
      .eq('ingest_priority', tier)
      .not('next_check_at', 'is', null)
      .lte('next_check_at', now())
      .order('next_check_at', { ascending: true })
      .limit(1).maybeSingle();
    if (!row) continue;
    const a = row as { id: string; name: string };

    const { data: claimed } = await db.from('artists')
      .update({ next_check_at: nextCheckAt(tier) })
      .eq('id', a.id)
      .lte('next_check_at', now())   // lost-update guard: only claim while it is still due
      .select('id');
    if (!claimed?.length) continue;  // a concurrent pass took it — fall through to the next tier

    const { data: ext } = await db.from('artist_external_ids')
      .select('external_id').eq('artist_id', a.id).eq('source', 'musicbrainz').limit(1).maybeSingle();
    // No MBID means this artist can never be re-polled. It is already claimed above, so unlike the
    // previous bare `return null` here it can no longer sit at the head of the queue blocking every
    // artist behind it — the same head-of-line stall in a different disguise.
    if (!ext?.external_id) continue;

    return { id: a.id, name: a.name, mbid: ext.external_id as string };
  }
  return null;
}
async function refreshArtist(db: DB, a: { id: string; name: string; mbid: string }, fcount: number): Promise<void> {
  // CHEAP CHECK FIRST. A re-poll used to run a full ingestArtist() -- every release group, release
  // and recording -- just to discover that an artist has released nothing since last time. At 1
  // req/sec shared with new-artist ingest, that is why ~24,000 artists sit ~170 days overdue, and
  // why the watchdog fired mid-re-poll on Erik Satie (267 groups): it times MB calls, and the long
  // DB-write phase of a big artist makes none.
  //
  // MusicBrainz reports release-group-count on any browse, so one request answers "is there
  // anything new?". We compare THEIR previous answer to THEIR current one -- never to our own row
  // count, which the official-edition gate deliberately makes smaller and which would therefore
  // report "new releases" on every poll forever.
  //
  // FAIL-SAFE IN EVERY DIRECTION: no stored count, no count returned, or the request throwing all
  // fall through to the full re-ingest. The fast path is taken only on a positive match.
  //
  // A COUNT CANNOT SEE A RELEASE THAT IS STILL SETTLING. The count changes when a new group appears, not
  // when an existing group gains its full edition, tracklist or cover -- and around a release date that
  // is exactly what happens. Reported 2026-11-16: 2hollis "Pirouette" was ingested 09-28 from its
  // pre-order edition (2 tracks); MB later added the 16-track editions, the count never moved, and the
  // album stayed 2 tracks with no cover. The newreleases lane already flags artists with recent groups;
  // this makes that flag lead somewhere. An artist with a group dated in the last RECENT_DAYS (or in the
  // future) therefore always takes the full path.
  //
  // NATIVE NAMES ride on the cheap path too: an East Asian artist with no native name gets one getArtist
  // (aliases) per re-poll until MB supplies one -- see healArtistNames. Bassagong / 뱃사공, same day.
  let mbCount: number | null = null;
  try {
    const { data: prev } = await db.from('artists').select('mb_rg_count, name_native, country').eq('id', a.id).maybeSingle();
    const p = prev as { mb_rg_count: number | null; name_native: string | null; country: string | null } | null;
    const stored = p?.mb_rg_count ?? null;
    const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const { count: recent } = await db.from('release_groups').select('id', { count: 'exact', head: true })
      .eq('primary_artist_id', a.id).gte('first_release_date', since);
    mbCount = await countArtistReleaseGroups(a.mbid);
    if (stored != null && mbCount != null && mbCount === stored && !recent) {
      if (!p?.name_native && NATIVE_NAME_COUNTRIES.has(p?.country ?? '')) {
        const detail = await getArtist(a.mbid);
        if (detail) await healArtistNames(db, a.id, detail);
      }
      console.log(`  [freshness] ${a.name} — no change (MB count ${mbCount}, 1 request)`);
      await beat(db, 'freshness', { status: 'running', last_active: now(), items_done: fcount, current_item: `${a.name} ·` });
      return;
    }
  } catch { mbCount = null; }   // fall through to the full path

  const before = await countArtistRGs(db, a.id);
  const res = await ingestArtist(db, a.mbid); // idempotent; resets last_ingested_at + next_check_at
  const delta = Math.max(0, (await countArtistRGs(db, a.id)) - before);
  // Recorded only after a successful ingest, so an interrupted re-poll cannot leave a count that
  // makes the next poll skip work it never actually did.
  if (mbCount != null) await db.from('artists').update({ mb_rg_count: mbCount }).eq('id', a.id);
  console.log(`  [freshness] ${a.name} — ${delta > 0 ? `+${delta} new groups` : 'no change'} (${res.rgCount} total)`);
  await beat(db, 'freshness', { status: 'running', last_active: now(), items_done: fcount, current_item: `${a.name} ${delta > 0 ? `+${delta}` : '·'}` });
}

async function ingestLoop(db: DB) {
  let done = 0, skipped = 0, failed = 0, freshDone = 0, sinceFresh = 0;
  const tryFreshness = async (): Promise<boolean> => {
    if (DRAIN_ONCE || FRESHNESS_EVERY <= 0) return false;
    const due = await claimDueFreshness(db);
    if (!due) return false;
    try { await refreshArtist(db, due, ++freshDone); }
    catch (e) {
      // refreshArtist throwing leaves next_check_at exactly as it was, so the next pass re-claims
      // THIS SAME artist and fails identically — a livelock that silently parks the entire MB
      // worker. It is silent because the lane's heartbeat lives at the END of refreshArtist, so
      // the lane never beats and never reports an error: `pipeline:status` shows a stale
      // "idle" freshness lane and an "idle" ingest lane while the catalog quietly stops growing.
      // The queue path already guards exactly this (see the HeavilyFeaturedError branch below,
      // "skip terminally, don't fail+requeue into a loop") — freshness never got the same guard,
      // and the 2026-08-10 hot-tier-first ordering change made it reachable immediately, since
      // the >MAX_INGEST_RGS artists are concentrated in the hot tier. Always advance the
      // schedule so the loop moves on, whatever the failure was.
      // HEAVILY FEATURED IS NOT A REASON TO GIVE UP ANY MORE, IT IS A REASON TO ASK FOR LESS.
      //
      // Parking the artist for FRESHNESS_HEAVY_SKIP_DAYS (a decade) is what kept Bob Dylan, Bruce
      // Springsteen and U2 frozen on a partial June ingest with a next re-poll in 2036. It also
      // silently undid the popularity floor added on 2026-09-26: the floor promoted Dylan to `hot`,
      // freshness claimed him within the minute, the cap threw, and he was parked until 2036 again.
      // ingestArtist's coreOnly mode exists precisely for these artists -- studio albums and EPs
      // only, truncated if still over the cap -- so try that before parking anything. Only a
      // coreOnly attempt that ALSO fails earns the long park.
      let heavy = e instanceof HeavilyFeaturedError;
      if (heavy) {
        try {
          const res = await ingestArtist(db, due.mbid, true);
          console.log(`  [freshness] ${due.name} — over the cap, re-polled studio-only: ${res.rgCount} groups`);
          await db.from('artists').update({ next_check_at: nextCheckAt('known') }).eq('id', due.id);
          return true;
        } catch (e2) {
          console.log(`  [freshness] ${due.name} — studio-only re-poll also failed: ${(e2 as Error).message.slice(0, 100)}`);
          heavy = e2 instanceof HeavilyFeaturedError;
        }
      }
      const days = heavy ? FRESHNESS_HEAVY_SKIP_DAYS : FRESHNESS_ERROR_BACKOFF_DAYS;
      const until = new Date(Date.now() + days * 86_400_000).toISOString();
      const { error: schedErr } = await db.from('artists').update({ next_check_at: until }).eq('id', due.id);
      // If the reschedule itself fails we WILL re-claim the same artist next pass. Say so loudly
      // rather than let it look like a normal error line.
      if (schedErr) console.log(`  [freshness] WARN could not reschedule ${due.name} (${schedErr.message}) — may retry-loop`);
      console.log(heavy
        ? `  [freshness] skipped (heavily featured) ${due.name} — parked until ${until.slice(0, 10)}`
        : `  [freshness] ERROR ${due.name}: ${(e as Error).message} — retry ${until.slice(0, 10)}`);
    }
    return true;
  };
  // When the queue is idle, spend MB time resolving logged search misses → queue confident
  // matches by MBID (self-healing: the catalog fills where real users looked and found nothing).
  // Marks every miss queued_at (even ambiguous/no-match) so it's tried once, not forever.
  const tryMisses = async (): Promise<boolean> => {
    if (DRAIN_ONCE) return false;
    const { data, error } = await db.from('search_misses')
      .select('id, query, db_count, type').is('queued_at', null).order('searched_at').limit(5);
    if (error || !data?.length) return false; // table without queued_at → migration not applied yet
    for (const m of data as { id: string; query: string; db_count: number | null; type: string | null }[]) {
      // Listening data outranks a typed search: a top-artists entry is revealed preference and the
      // name came from Spotify/Apple rather than a keyboard, so it is both higher-signal and
      // cleaner. See lib/taste/demandSignal.ts and migration 20260922000000.
      const prio = (m.type === 'spotify_taste' || m.type === 'apple_taste') ? TASTE_PRIORITY : MISS_PRIORITY;
      try {
        // DO WE ALREADY HOLD THIS ARTIST? A miss is logged when a SEARCH came back without what the
        // user wanted, which is not the same thing as the catalogue lacking it. Nothing here checked,
        // so a search for an artist we already held was treated as a catalogue gap, resolved against
        // MusicBrainz, and queued -- and when MB holds two entities under that name the resolver
        // could land on the empty one and ingest a SECOND, empty copy. That is how a second Jessie
        // Ware (0 groups) appeared beside the one with 47, and the same for The Internet, Ken Carson,
        // Lukas Graham and Ruel. The empty copies then surface in search results as artists nobody
        // has heard of, which is the complaint that started this.
        //
        // If we hold the name WITH releases, the failure is in surfacing it, not in having it: leave
        // the catalogue alone. If we hold it EMPTY, the fix is to re-poll the row we already have
        // rather than to create another one, so un-park its freshness and let that lane do it.
        // A partial miss ("song + artist", see artistSpanOf) is resolved through the artist name
        // found inside it, never the whole query.
        if (m.type === 'ios_search_partial') {
          const span = await artistSpanOf(db, m.query);
          if (!span) {
            console.log(`  [misses] ${m.query} — partial miss, no exact artist name inside it`);
            await db.from('search_misses').update({ queued_at: now() }).eq('id', m.id);
            continue;
          }
          console.log(`  [misses] ${m.query} — partial miss, artist "${span}"`);
          m.query = span;
        }
        const held = await heldArtistByName(db, m.query);
        if (held && held.own > 0) {
          console.log(`  [misses] ${m.query} — already held with ${held.own} groups; a search-surfacing miss, not a gap`);
          await db.from('search_misses').update({ queued_at: now() }).eq('id', m.id);
          continue;
        }
        if (held && held.mbid) {
          await db.from('artists').update({ next_check_at: now() }).eq('id', held.id);
          console.log(`  [misses] ${m.query} — held but empty; re-poll scheduled instead of a duplicate`);
          await db.from('search_misses').update({ queued_at: now() }).eq('id', m.id);
          continue;
        }

        const r = await resolveArtist(m.query, null);
        if (r.best && !r.ambiguous) {
          await db.from('artist_ingestion_queue').upsert(
            // priority 100: a real user asked for this and got nothing. See migration
            // 20260922000000 for the scale (200 listening data / 100 search miss / 0 bulk).
            { name: m.query, source: 'mbid', source_id: r.best.id, status: 'pending', priority: prio },
            { onConflict: 'name,source', ignoreDuplicates: true });

          // RAISE THE PRIORITY OF THE ROW THAT ALREADY EXISTS. The upsert above cannot: the unique
          // key is (name, source), and `ignoreDuplicates` makes a conflict a no-op. Nearly every
          // artist a user searches for is ALREADY queued at priority 0 from the bulk stub seed, so
          // the demand signal was being recorded, resolved, and then discarded at the last step --
          // 201 recorded misses produced 39 prioritised rows, and "John K" sat at priority 0 behind
          // 25,000 others while a user was looking at his empty page.
          //
          // Keyed on the resolved MBID rather than the query string, because the query rarely
          // matches the seeded name exactly: "john k" and "John K" are different rows under a
          // (name, source) key, so matching by name would both miss the seeded row AND create a
          // duplicate. Only ever raises, and only for rows still pending.
          await db.from('artist_ingestion_queue')
            .update({ priority: prio })
            .eq('source_id', r.best.id)
            .eq('status', 'pending')
            .lt('priority', prio);
          console.log(`  [misses] ${m.query} → ${r.best.name} [${r.best.country ?? '--'}]`);
        } else if (MISS_DEEZER_FALLBACK && (m.db_count ?? 0) === 0) {
          // MB has no confident match AND the catalog returned NOTHING → the artist may simply
          // not be in MusicBrainz. Recover it from Deezer — but only on REPEATED demand (guards
          // against a one-off typo) and confident-match only (guards against wrong artist).
          const { count } = await db.from('search_misses').select('id', { count: 'exact', head: true }).eq('query', m.query);
          if ((count ?? 0) >= MISS_MIN_DEMAND) {
            const hit = await pickArtistBridged(await dzSearchArtists(m.query, 8), m.query);
            if (hit) {
              const g = await ingestDeezerArtist(db, hit, null, m.query); // -1 = already in catalog (cross-source guard)
              if (g >= 0) console.log(`  [misses] ${m.query} → Deezer "${hit.name}" (${hit.nbFan} fans) — ${g} groups [MB-missing, ${count}× demand]`);
            }
          }
        }
      } catch { /* transient → leave queued_at null, retry next idle */ continue; }
      await db.from('search_misses').update({ queued_at: now() }).eq('id', m.id);
    }
    return true;
  };
  await beat(db, 'freshness', { status: FRESHNESS_EVERY > 0 && !DRAIN_ONCE ? 'idle' : 'off', last_active: now() });
  let sinceMiss = 0;
  for (;;) {
    // Spend one MB cycle on a due re-poll every FRESHNESS_EVERY new ingests, so catalog
    // growth (INGEST) never fully starves re-checks. No-op when nothing is due.
    if (sinceFresh >= FRESHNESS_EVERY) { sinceFresh = 0; if (await tryFreshness()) continue; }

    // Same treatment for search misses. These USED to run only in the `if (!row)` idle branch
    // below -- i.e. only when the queue was completely empty -- which silently starved them for as
    // long as any bulk backlog existed. The 2026-09-22 stub drain (~35k rows, ~39h at MB's 1 req/s)
    // made that concrete: user-driven demand would not have been looked at for nearly two days.
    // Resolving a miss costs one MB lookup, so interleaving it is cheap; the idle-branch call is
    // kept below for the case where the queue drains entirely.
    if (sinceMiss >= MISSES_EVERY) { sinceMiss = 0; if (await tryMisses()) continue; }

    const row = await claimNext(db);
    if (!row) {
      await beat(db, 'ingest', { status: 'idle', last_active: now(), items_done: done, errors: failed });
      if (ONCE) { console.log(`\n  [ingest] queue drained — done ${done}, skipped ${skipped}, failed ${failed}`); return; }
      // Queue empty → use the idle MB time for freshness, then for search-miss recovery.
      if (await tryFreshness()) continue;
      if (await tryMisses()) continue;
      await sleep(IDLE_MS);
      continue;
    }
    const region = regionOf(row);
    process.stdout.write(`  [ingest] ${row.name.padEnd(24)} `);
    await beat(db, 'ingest', { status: 'running', last_active: now(), current_item: row.name, items_done: done, errors: failed });
    try {
      // Rows that already carry an MBID → ingest directly (no name resolve). This is the
      // ListenBrainz discovery path AND the curated `mbid` source (hand-seeded artists where a
      // name search would mis-resolve, e.g. "Zico" → a French rapper). Both put the MBID in source_id.
      let mbid: string | null =
        ((row.source === 'listenbrainz' || row.source === 'mbid') && row.source_id) ? row.source_id : null;
      let label = row.name, ambig = false;
      if (!mbid) {
        const r = await resolveArtist(row.name, region);
        if (!r.best) {
          const why = r.needsReview ? 'needs_review' : 'no_match';
          await mark(db, row.id, 'skipped', { error: why });
          skipped++; console.log(why);
        } else { mbid = r.best.id; label = r.best.name; ambig = r.ambiguous; }
      }
      if (mbid) {
        const res = await ingestArtist(db, mbid);
        await mark(db, row.id, 'done', { releases_added: res.rgCount });
        done++; console.log(`→ ${label}  ${res.rgCount} groups, ${res.recCount} recordings${ambig ? ' (ambig)' : ''}`);
      }
    } catch (e) {
      // Heavily-featured (composer/VA-tier) → skip terminally, don't fail+requeue into a loop.
      if (e instanceof HeavilyFeaturedError) {
        await mark(db, row.id, 'skipped', { error: 'heavily_featured' });
        skipped++; console.log(`skipped (heavily featured)`);
        continue;
      }
      // MusicBrainz being unreachable is not this row's fault, so it must not spend this row's
      // retry budget: 'failed' rows are requeued by the QC lane only up to QC_MAX_ATTEMPTS, so a
      // throttling spell long enough to exhaust the budget would strand thousands of artists
      // permanently. Put it straight back to pending and wait for MB instead.
      if (e instanceof MbUnavailableError) {
        await mark(db, row.id, 'pending', { error: null });
        console.log(`MB unavailable — requeued without consuming an attempt`);
        await sleep(MB_UNAVAILABLE_BACKOFF_MS);
        continue;
      }
      await mark(db, row.id, 'failed', { error: (e as Error).message.slice(0, 255) });
      failed++; console.log(`ERROR: ${(e as Error).message}`);
    }
    sinceFresh++; sinceMiss++;
    await beat(db, 'ingest', { status: 'running', last_active: now(), items_done: done, errors: failed });
    if (done + skipped + failed >= LIMIT) { console.log(`\n  [ingest] hit --limit=${LIMIT} — done ${done}, skipped ${skipped}, failed ${failed}`); return; }
  }
}

async function mark(db: DB, id: string, status: string, extra: Record<string, unknown>) {
  await db.from('artist_ingestion_queue').update({ status, processed_at: now(), ...extra }).eq('id', id);
}

// ── EMBEDDINGS lane: Jina-bound, runs concurrently with INGEST (no MB contention) ──
async function embeddingsLoop(db: DB) {
  if (NO_EMBED || !embeddingsEnabled()) {
    await beat(db, 'embeddings', { status: NO_EMBED ? 'off' : 'disabled (no JINA_API_KEY)', last_active: now() });
    return;
  }
  let done = 0, errs = 0;
  for (;;) {
    // A transient Jina HTTP error returns -1; a raw network drop (ECONNRESET/fetch failed)
    // THROWS — catch it here so a blip never escapes the lane (the supervisor is the backstop).
    let n: number;
    try { n = await embedReleaseGroupsBatch(db, 64); }
    catch (e) {
      errs++; await beat(db, 'embeddings', { status: 'error', last_active: now(), items_done: done, errors: errs, current_item: (e as Error).message.slice(0, 80) });
      if (DRAIN_ONCE) return;
      await sleep(IDLE_MS); continue;
    }
    if (n > 0) { done += n; await beat(db, 'embeddings', { status: 'running', last_active: now(), items_done: done, errors: errs }); continue; }
    if (n < 0) { // transient Jina HTTP error (already logged inside the batch)
      errs++; await beat(db, 'embeddings', { status: 'error', last_active: now(), items_done: done, errors: errs });
      if (DRAIN_ONCE) return;
      await sleep(IDLE_MS); continue;
    }
    await beat(db, 'embeddings', { status: 'idle', last_active: now(), items_done: done, errors: errs });
    if (DRAIN_ONCE) return;
    await sleep(IDLE_MS);
  }
}

// ── QC lane: DB-only (no MB), so it runs concurrently. Each cycle snapshots integrity
// (the mb-audit invariants) and auto-requeues transiently-failed rows (self-healing). ──
async function qcLoop(db: DB) {
  if (NO_QC) { await beat(db, 'qc', { status: 'off', last_active: now() }); return; }
  let requeuedTotal = 0, lastTier = 0;
  for (;;) {
    const integ = await integrityCheck(db);
    const rq = await requeueFailures(db, QC_MAX_ATTEMPTS);
    requeuedTotal += rq.requeued;

    // FRESHNESS tiering: reprioritize artists (release recency + engagement) once a day so
    // active artists re-poll fast. Runs here because it's DB-only, like the rest of QC.
    let tierNote = '';
    if (Date.now() - lastTier >= TIER_INTERVAL_MS) {
      const t = await recomputePriorities(db);
      lastTier = Date.now();
      tierNote = t.needsMigration ? 'tiers off (apply 20260626000004)' : (t.updated ? `tiers: ${t.updated} reprioritized` : '');
    }

    const note = [
      integ.ok ? 'integrity ok' : `⚠ ${integ.anomalies.join('; ')}`,
      rq.requeued ? `requeued ${rq.requeued}` : '',
      rq.capped ? `${rq.capped} capped` : '',
      rq.needsMigration ? 'requeue off (apply attempt_count migration)' : '',
      tierNote,
    ].filter(Boolean).join(' · ');
    const status = !integ.ok ? 'warn' : rq.requeued ? 'requeued' : 'clean';
    await beat(db, 'qc', { status, last_active: now(), items_done: requeuedTotal, errors: integ.ok ? 0 : integ.anomalies.length, current_item: note });
    console.log(`  [qc] ${note}`);
    if (DRAIN_ONCE) return;
    await sleep(QC_POLL_MS);
  }
}

// ── GAPFILL lane: iTunes fallback for MB's holes (covers, tracklists, MB-missing
// artists). DB + iTunes only (no MB contention). Deliberately slow/bounded — iTunes
// IP-blocks on volume — and the breaker is NON-FATAL: on a sustained block it backs off
// for hours while the other lanes keep running, instead of killing the process. ──
async function gapfillLoop(db: DB) {
  if (NO_GAPFILL || DRAIN_ONCE) { await beat(db, 'gapfill', { status: NO_GAPFILL ? 'off' : 'idle (drain-only)', last_active: now() }); return; }
  let covers = 0, tracklists = 0, recovered = 0, errs = 0;
  for (;;) {
    try {
      const g = await gapfillGroups(db, GAPFILL_GROUP_BATCH);
      // Job C (recover MB-skipped artists from iTunes) is OFF by default: it dragged in
      // shadow artists (store-country=USA, untagged, collab-string junk) that duplicated MB
      // rows. MB-skipped generic names are recovered via mb-overrides instead (proper MB
      // identity + ISRC). Opt back in with GAPFILL_RECOVER_ARTISTS=1 only if reworked.
      const s = GAPFILL_RECOVER_ARTISTS ? await gapfillSkippedArtists(db, GAPFILL_ARTIST_BATCH) : { processed: 0, recovered: 0, groups: 0 };
      covers += g.covers; tracklists += g.tracklists; recovered += s.recovered;
      const worked = g.checked > 0 || s.processed > 0;
      if (worked) console.log(`  [gapfill] covers +${g.covers}, tracklists +${g.tracklists}, artists +${s.recovered}`);
      await beat(db, 'gapfill', { status: worked ? 'running' : 'idle', last_active: now(), items_done: covers + tracklists + recovered, errors: errs, current_item: `covers ${covers} · tracks ${tracklists} · artists ${recovered}` });
      await sleep(worked ? 5_000 : GAPFILL_POLL_MS);
    } catch (e) {
      if (e instanceof MigrationNeeded) {
        await beat(db, 'gapfill', { status: 'off (apply migration 20260626000003)', last_active: now() });
        console.log(`  [gapfill] disabled — ${(e as Error).message}`);
        return; // needs the column + a restart; no point looping
      }
      if (e instanceof ItunesBlockedError) {
        errs++; resetBlock(); // clear the counter so we can retry after the cooldown
        await beat(db, 'gapfill', { status: 'blocked (iTunes 403)', last_active: now(), errors: errs, current_item: `cooldown ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m` });
        console.log(`  [gapfill] iTunes IP-blocked — backing off ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m (other lanes continue)`);
        await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue;
      }
      errs++;
      await beat(db, 'gapfill', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [gapfill] ERROR: ${(e as Error).message}`);
      await sleep(GAPFILL_POLL_MS);
    }
  }
}

// ── DEEZER lane: recover MB-skipped artists from Deezer (DB + Deezer, no MB contention).
// OFF unless DEEZER_FALLBACK=1. Bounded; the Deezer client self-throttles (429 → null, no
// fatal throw); supervised like the rest. Generic names are excluded inside runDeezerFallback. ──
async function deezerLoop(db: DB) {
  if (!DEEZER_FALLBACK || DRAIN_ONCE) { await beat(db, 'deezer', { status: DEEZER_FALLBACK ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  let ingested = 0, matched = 0;
  for (;;) {
    const r = await runDeezerFallback(db, { limit: DEEZER_BATCH, write: true, log: m => console.log(m) });
    ingested += r.ingested; matched += r.matched;
    const worked = r.processed > 0;
    if (worked) console.log(`  [deezer] matched ${r.matched}, ingested ${r.ingested} groups (generic→overrides ${r.skippedGeneric})`);
    await beat(db, 'deezer', { status: worked ? 'running' : 'idle', last_active: now(), items_done: ingested, current_item: `matched ${matched} · ${ingested} groups` });
    await sleep(worked ? 5_000 : DEEZER_POLL_MS);
  }
}

// ── RECENCY lane: sweep owned artists for recent iTunes releases MB lacks, auto-ingest the
// confidently-missing (multi-signal dedup gate inside scanArtistRecency). Rotates through the
// WHOLE catalog (every country) via a persisted id cursor, then wraps and re-sweeps. iTunes-only
// (no MB contention); shares the iTunes block state with GAPFILL. ──
function recencyCursor(): string { try { return JSON.parse(fs.readFileSync(RECENCY_STATE, 'utf8')).afterId ?? ''; } catch { return ''; } }
function saveRecencyCursor(id: string) { try { fs.writeFileSync(RECENCY_STATE, JSON.stringify({ afterId: id })); } catch { /* best-effort */ } }

// Tiered pass state + roster (see RECENCY_TIER_STATE). The roster (hot + active artists) is reloaded
// every 6h, since freshness re-tiers artists once a day.
type TierArtist = RecencyArtist & { ingest_priority: string };
// File shape: { lastScan: {artistId: ISO}, needsSearch: [artistId] } (the first version stored lastScan bare).
const tierStateFile = (() => { try { return JSON.parse(fs.readFileSync(RECENCY_TIER_STATE, 'utf8')); } catch { return {}; } })();
let tierLastScan: Record<string, string> = tierStateFile.lastScan ?? (tierStateFile.needsSearch ? {} : tierStateFile);
const tierNeedsSearch = new Set<string>(tierStateFile.needsSearch ?? []);
function saveTierState() { try { fs.writeFileSync(RECENCY_TIER_STATE, JSON.stringify({ lastScan: tierLastScan, needsSearch: [...tierNeedsSearch] })); } catch { /* best-effort */ } }
let tierRoster: TierArtist[] = [];
let tierRosterAt = 0;
async function loadTierRoster(db: DB): Promise<TierArtist[]> {
  if (tierRoster.length && Date.now() - tierRosterAt < 6 * 3600_000) return tierRoster;
  const out: TierArtist[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('artists')
      .select('id, name, name_native, native_language, country, itunes_artist_id, ingest_priority')
      .eq('ingest_state', 'tracks_done').in('ingest_priority', ['hot', 'active'])
      .order('id').range(from, from + 999);
    if (error) throw new Error(`recency tier roster: ${error.message}`);
    out.push(...((data ?? []) as TierArtist[]));
    if (!data || data.length < 1000) break;
  }
  tierRoster = out; tierRosterAt = Date.now();
  return out;
}
/** Due tier artists, hot before active, never-scanned / oldest scan first. */
function dueTierArtists(roster: TierArtist[]): TierArtist[] {
  const nowMs = Date.now();
  const due = roster.filter(a => {
    const last = tierLastScan[a.id];
    const days = a.ingest_priority === 'hot' ? RECENCY_HOT_DAYS : RECENCY_ACTIVE_DAYS;
    return !last || nowMs - Date.parse(last) >= days * 86_400_000;
  });
  return due.sort((x, y) =>
    (Number(y.ingest_priority === 'hot') - Number(x.ingest_priority === 'hot'))
    || (tierLastScan[x.id] ?? '').localeCompare(tierLastScan[y.id] ?? ''));
}

async function recencyLoop(db: DB) {
  if (!RECENCY) { await beat(db, 'recency', { status: 'off', last_active: now() }); return; }
  let ingested = 0, scanned = 0, errs = 0;
  for (;;) {
    try {
      if (itunesBlocked()) { // shared with GAPFILL — either lane tripping a 403 backs both off
        await beat(db, 'recency', { status: 'blocked (iTunes 403)', last_active: now(), errors: errs });
        await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue;
      }
      // `id` is a uuid column — .gt('id', '') throws 22P02 (invalid uuid syntax), NOT "no rows",
      // and this call never checked `error`, so that throw was silently read as "swept the whole
      // set." The cursor resets to '' at the end of every full sweep (below), so this permanently
      // stuck the lane at "0 ingested" the moment it ever finished one pass — every query after
      // that point failed the same way forever. Found 2026-09-02 while widening this lane to the
      // whole catalog; unrelated to that change, but explains why "idle (swept) · 0 ingested" had
      // been showing long before this session touched anything.
      // Tiered pass first: hot/active artists due for a re-scan. Two phases: artists we can resolve on
      // Apple without its search endpoint (stored id / held collections, ~3 s each) go first; the ones
      // that need search (~30 s+ under throttling) are deferred until no cheap one is due, so a slow
      // tail never holds up the artists we can check quickly.
      const due = dueTierArtists(await loadTierRoster(db));
      const cheapDue = due.filter(a => !tierNeedsSearch.has(a.id));
      const phase: 'cheap' | 'search' = cheapDue.length ? 'cheap' : 'search';
      const batchList = (phase === 'cheap' ? cheapDue : due).slice(0, RECENCY_TIER_BATCH);
      let tierBatch = 0;
      for (const a of batchList) {
        // compilations: hot/active artists only (one extra iTunes call per scan), the artists whose
        // label/crew compilations people actually look for. See scanCompilations.
        const r = await scanArtistRecency(db, a, { sinceMonths: RECENCY_SINCE_MONTHS, ingest: true, country: a.country ?? undefined, cheapResolveOnly: phase === 'cheap', compilations: true });
        scanned++; tierBatch += r.ingested; ingested += r.ingested;
        if (r.artistId) a.itunes_artist_id = r.artistId; // also stored in the DB; saves re-resolving before the roster reloads
        for (const g of r.gaps) console.log(`  [recency] +"${a.name}" — ${g.date} ${g.title} (tier ${a.ingest_priority})`);
        if (phase === 'cheap' && !r.resolved) { tierNeedsSearch.add(a.id); saveTierState(); continue; } // retry in the search phase
        tierNeedsSearch.delete(a.id);
        tierLastScan[a.id] = now(); saveTierState();
      }
      if (due.length > batchList.length) { // catching up: skip the sweep batch, come back soon
        await beat(db, 'recency', { status: 'running', last_active: now(), items_done: ingested, errors: errs, current_item: `tier catch-up (${phase}) · ${cheapDue.length} quick + ${due.length - cheapDue.length} need search · +${tierBatch} batch · ${ingested} total` });
        await sleep(RECENCY_CATCHUP_MS); continue;
      }

      const after = recencyCursor();
      let q = db.from('artists')
        .select('id, name, name_native, native_language, country, itunes_artist_id')
        .eq('ingest_state', 'tracks_done')
        .order('id').limit(RECENCY_BATCH);
      if (after) q = q.gt('id', after);
      const { data: artists, error: qErr } = await q;
      if (qErr) throw new Error(`recency query: ${qErr.message}`);
      if (!artists?.length) { // swept the whole set → wrap and re-sweep next cycle
        saveRecencyCursor('');
        await beat(db, 'recency', { status: 'idle (swept)', last_active: now(), items_done: ingested, current_item: `full sweep done · ${ingested} ingested` });
        await sleep(RECENCY_POLL_MS); continue;
      }
      let batch = 0;
      for (const a of artists) {
        const r = await scanArtistRecency(db, a as RecencyArtist, { sinceMonths: RECENCY_SINCE_MONTHS, ingest: true, country: (a as RecencyArtist).country ?? undefined });
        scanned++; batch += r.ingested; ingested += r.ingested;
        for (const g of r.gaps) console.log(`  [recency] +"${(a as any).name}" — ${g.date} ${g.title}`);
        saveRecencyCursor(a.id as string); // advance per-artist so a crash resumes mid-batch
      }
      await beat(db, 'recency', { status: batch ? 'running' : 'idle', last_active: now(), items_done: ingested, errors: errs, current_item: `scanned ${scanned} · +${batch} batch · ${ingested} total` });
      await sleep(RECENCY_POLL_MS);
    } catch (e) {
      if (e instanceof ItunesBlockedError) {
        errs++; resetBlock();
        await beat(db, 'recency', { status: 'blocked (iTunes 403)', last_active: now(), errors: errs, current_item: `cooldown ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m` });
        console.log(`  [recency] iTunes IP-blocked — backing off ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m`);
        await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue;
      }
      errs++;
      await beat(db, 'recency', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [recency] ERROR: ${(e as Error).message}`);
      await sleep(RECENCY_POLL_MS);
    }
  }
}

// ── RECENCY-SPOTIFY lane: same shape as RECENCY above, against Spotify instead of iTunes.
// Independent cursor + circuit state so a block on one source never stalls the other. ──
function recencySpotifyCursor(): string { try { return JSON.parse(fs.readFileSync(RECENCY_SPOTIFY_STATE, 'utf8')).afterId ?? ''; } catch { return ''; } }
function saveRecencySpotifyCursor(id: string) { try { fs.writeFileSync(RECENCY_SPOTIFY_STATE, JSON.stringify({ afterId: id })); } catch { /* best-effort */ } }

async function recencySpotifyLoop(db: DB) {
  if (!RECENCY) { await beat(db, 'recency-spotify', { status: 'off', last_active: now() }); return; }
  let ingested = 0, scanned = 0, errs = 0;
  for (;;) {
    try {
      if (spotifyBlocked()) { // own circuit — independent of iTunes's RECENCY/GAPFILL block
        await beat(db, 'recency-spotify', { status: 'blocked (Spotify 429)', last_active: now(), errors: errs });
        await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue;
      }
      // Shared circuit (production web server + every script using these credentials).
      // Checked BEFORE claiming a batch, not just before each Spotify call — the cursor
      // advances unconditionally per artist below, so claiming a batch while blocked
      // would silently skip-scan it (every artist resolves false-negative-fast) and
      // permanently lose that slice of the sweep once the circuit clears.
      const sharedRemainingMs = await spotifyCircuitRemainingMs();
      if (sharedRemainingMs > 0) {
        await beat(db, 'recency-spotify', { status: 'blocked (shared circuit)', last_active: now(), errors: errs, current_item: `~${Math.ceil(sharedRemainingMs / 60000)}m remaining` });
        await sleep(Math.min(sharedRemainingMs, GAPFILL_BLOCK_COOLDOWN_MS)); continue;
      }
      const after = recencySpotifyCursor();
      let q = db.from('artists')
        .select('id, name, name_native')
        .eq('ingest_state', 'tracks_done')
        .order('id').limit(RECENCY_SPOTIFY_BATCH);
      if (after) q = q.gt('id', after);
      const { data: artists, error: qErr } = await q;
      if (qErr) throw new Error(`recency-spotify query: ${qErr.message}`);
      if (!artists?.length) {
        saveRecencySpotifyCursor('');
        await beat(db, 'recency-spotify', { status: 'idle (swept)', last_active: now(), items_done: ingested, current_item: `full sweep done · ${ingested} ingested` });
        await sleep(RECENCY_SPOTIFY_POLL_MS); continue;
      }
      let batch = 0;
      for (const a of artists) {
        const r = await scanArtistRecencySpotify(db, a as RecencyArtistSpotify, { sinceMonths: RECENCY_SINCE_MONTHS, ingest: true });
        scanned++; batch += r.ingested; ingested += r.ingested;
        for (const g of r.gaps) console.log(`  [recency-spotify] +"${(a as any).name}" — ${g.date} ${g.title}`);
        saveRecencySpotifyCursor(a.id as string);
      }
      await beat(db, 'recency-spotify', { status: batch ? 'running' : 'idle', last_active: now(), items_done: ingested, errors: errs, current_item: `scanned ${scanned} · +${batch} batch · ${ingested} total` });
      await sleep(RECENCY_SPOTIFY_POLL_MS);
    } catch (e) {
      if (e instanceof SpotifyBlockedError) {
        errs++; resetSpotifyBlock();
        await beat(db, 'recency-spotify', { status: 'blocked (Spotify 429)', last_active: now(), errors: errs, current_item: `cooldown ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m` });
        console.log(`  [recency-spotify] rate-limited — backing off ${Math.round(GAPFILL_BLOCK_COOLDOWN_MS / 60000)}m`);
        await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue;
      }
      errs++;
      await beat(db, 'recency-spotify', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [recency-spotify] ERROR: ${(e as Error).message}`);
      await sleep(RECENCY_SPOTIFY_POLL_MS);
    }
  }
}

// ── RECONCILE lane: fill mb_release_group_id on source='itunes' groups MB has now caught up on, so
// MB's upsert-by-mbid dedups against them (the MB-later duplicate never forms). Daily; MB-scoped
// (browse), so it touches the global MB-activity clock only in a brief burst — negligible vs the
// ingest watchdog, which also requires a stale heartbeat before firing. ──
async function reconcileLoop(db: DB) {
  if (!RECENCY) { await beat(db, 'reconcile', { status: 'off', last_active: now() }); return; }
  let linked = 0, errs = 0;
  for (;;) {
    try {
      const r = await reconcileItunesMb(db, { apply: true, limit: 200, log: (m) => console.log(`  [reconcile] ${m}`) });
      linked += r.linked;
      const worked = r.linked > 0 || r.dupNeedsMerge > 0;
      if (worked) console.log(`  [reconcile] linked +${r.linked}, merge-needed ${r.dupNeedsMerge}, no-match ${r.noMatch}`);
      await beat(db, 'reconcile', { status: worked ? 'running' : 'idle', last_active: now(), items_done: linked, errors: errs, current_item: `linked ${linked} total` });
      await sleep(RECONCILE_POLL_MS);
    } catch (e) {
      errs++;
      await beat(db, 'reconcile', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [reconcile] ERROR: ${(e as Error).message}`);
      await sleep(RECONCILE_POLL_MS);
    }
  }
}

// ── AREA lane: re-sweep MB for KR (country + city areas) at most weekly, queuing genuinely-new
// artists (source='mbid') so coverage self-maintains. Timestamp-gated (persisted) so it fires ~weekly
// regardless of restart cadence, and so it does NOT redundantly re-page MB on every pipeline start. ──
function areaCursor(): number { try { return Date.parse(JSON.parse(fs.readFileSync(AREA_STATE, 'utf8')).lastRunAt) || 0; } catch { return 0; } }
function saveAreaCursor() { try { fs.writeFileSync(AREA_STATE, JSON.stringify({ lastRunAt: now() })); } catch { /* best-effort */ } }

function dedupCursor(): number { try { return Date.parse(JSON.parse(fs.readFileSync(DEDUP_STATE, 'utf8')).lastRunAt) || 0; } catch { return 0; } }
function saveDedupCursor() { try { fs.writeFileSync(DEDUP_STATE, JSON.stringify({ lastRunAt: now() })); } catch { /* best-effort */ } }

/** Cross-language duplicate detection. Runs the standalone script so the SQL pairing stays in one place. */
async function backfillLoop(db: DB) {
  if (!BACKFILL || DRAIN_ONCE) { await beat(db, 'backfill', { status: BACKFILL ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  let ingested = 0, errs = 0;
  for (;;) {
    try {
      await beat(db, 'backfill', { status: 'running', last_active: now(), current_item: `KR sweep, next ${BACKFILL_BATCH} artists` });
      // Child process, like the dedup lane: the sweep keeps module-level iTunes block state and a
      // cursor file, and a crash in it must not take this process down. node + tsx CLI, not npx.
      const tsxCli = [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('../../node_modules/tsx/dist/cli.mjs')]
        .find(p => fs.existsSync(p));
      if (!tsxCli) throw new Error('tsx CLI not found — cannot run the backfill sweep');
      const { stdout } = await run(process.execPath,
        [tsxCli, '--env-file=.env.local', 'scripts/discover-itunes-backfill.ts', '--country=KR', '--ingest', `--limit=${BACKFILL_BATCH}`],
        { maxBuffer: 32 << 20, windowsHide: true, timeout: 3 * 3_600_000 });
      const m = stdout.match(/Ingested \(albums\/EPs[^)]*\): (\d+)/);
      const n = m ? Number(m[1]) : 0;
      ingested += n;
      for (const line of stdout.split('\n').filter(l => /^\s+\S.*ok .*\+[1-9]/.test(l))) console.log(`  [backfill]${line}`);
      await beat(db, 'backfill', { status: 'idle', last_active: now(), items_done: ingested, current_item: `+${n} this slice` });
    } catch (e) {
      errs++;
      await beat(db, 'backfill', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [backfill] ERROR: ${(e as Error).message.slice(0, 200)}`);
    }
    await sleep(BACKFILL_POLL_MS);
  }
}

async function coverageLoop(db: DB) {
  if (!COVERAGE || DRAIN_ONCE) { await beat(db, 'coverage', { status: COVERAGE ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  let scored = 0, errs = 0;
  for (;;) {
    try {
      const r = await scoreBatch(db, COVERAGE_BATCH);
      scored += r.scored;
      await beat(db, 'coverage', { status: r.scored ? 'running' : 'idle (all fresh)', last_active: now(), items_done: scored, errors: errs,
        current_item: `+${r.scored} ${JSON.stringify(r.tally)}${r.wrapped ? ' · sweep wrapped' : ''}` });
      await sleep(r.scored ? COVERAGE_POLL_MS : 3_600_000); // nothing stale: check hourly
    } catch (e) {
      errs++;
      await beat(db, 'coverage', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [coverage] ERROR: ${(e as Error).message.slice(0, 200)}`);
      await sleep(COVERAGE_POLL_MS * 4);
    }
  }
}

async function konamesLoop(db: DB) {
  if (!KONAMES || DRAIN_ONCE) { await beat(db, 'konames', { status: KONAMES ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  let queue: Awaited<ReturnType<typeof kowikiQueue>> = [], checked = 0, set = 0, review = 0, errs = 0;
  for (;;) {
    try {
      if (!queue.length) {
        queue = await kowikiQueue(db);
        console.log(`  [konames] queue: ${queue.length} Latin-named Korean artist(s)`);
        if (!queue.length) { await beat(db, 'konames', { status: 'idle (queue empty)', last_active: now(), items_done: set }); await sleep(KONAMES_POLL_MS); continue; }
      }
      const r = await kowikiSweep(db, queue, KONAMES_BATCH, true, m => console.log(`  [konames]${m}`));
      checked += r.checked; set += r.set; review += r.review;
      await beat(db, 'konames', { status: 'running', last_active: now(), items_done: set, errors: errs, current_item: `${set} fixed · ${review} to review · ${checked} checked · ${queue.length} queued` });
    } catch (e) {
      errs++;
      const limited = e instanceof WikiRateLimited;
      await beat(db, 'konames', { status: limited ? 'blocked (ko.wikipedia rate limit)' : 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [konames] ${limited ? 'rate-limited, backing off 30m' : 'ERROR: ' + (e as Error).message.slice(0, 200)}`);
      await sleep(limited ? 1_800_000 : 600_000);
    }
  }
}

async function coversLoop(db: DB) {
  if (!COVERS || DRAIN_ONCE) { await beat(db, 'covers', { status: COVERS ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  let queue: string[] = [], artists = 0, written = 0, errs = 0;
  for (;;) {
    try {
      if (itunesBlocked()) { await beat(db, 'covers', { status: 'blocked (iTunes 403)', last_active: now(), errors: errs }); await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue; }
      if (!queue.length) {
        queue = await coversQueue(db);
        console.log(`  [covers] queue: ${queue.length} artist(s) with coverless groups and an Apple/Deezer page`);
        if (!queue.length) { await beat(db, 'covers', { status: 'idle (queue empty)', last_active: now(), items_done: written }); await sleep(COVERS_POLL_MS); continue; }
      }
      const r = await coversSweep(db, queue, COVERS_BATCH, { write: true, paceMs: COVERS_PACE_MS, stop: itunesBlocked });
      artists += r.artists; written += r.written;
      if (r.written) console.log(`  [covers] +${r.written} covers from ${r.artists} artist(s) (${queue.length} left)`);
      await beat(db, 'covers', { status: 'running', last_active: now(), items_done: written, errors: errs, current_item: `${written} covers · ${artists} artists · ${queue.length} queued` });
    } catch (e) {
      errs++;
      await beat(db, 'covers', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [covers] ERROR: ${(e as Error).message.slice(0, 200)}`);
      await sleep(600_000);
    }
  }
}

async function gapsLoop(db: DB) {
  if (!GAPS || DRAIN_ONCE) { await beat(db, 'gaps', { status: GAPS ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  let filled = 0, tried = 0, errs = 0;
  for (;;) {
    try {
      if (itunesBlocked()) { await beat(db, 'gaps', { status: 'blocked (iTunes 403)', last_active: now(), errors: errs }); await sleep(GAPFILL_BLOCK_COOLDOWN_MS); continue; }
      const retryBefore = new Date(Date.now() - RESCORE_DAYS * 86_400_000).toISOString();
      const { data: todo, error } = await db.from('artist_coverage')
        .select('artist_id, gap_score, missing_count, missing_singles, artists(name, country, native_language)')
        .eq('status', 'scored').gte('gap_score', GAPS_MIN_SCORE)
        .or(`backfill_at.is.null,backfill_at.lt.${retryBefore}`)
        .order('korean', { ascending: false }).order('gap_score', { ascending: false }).limit(GAPS_BATCH); // Korean scene first
      if (error) throw new Error(`gaps query: ${error.message}`);
      if (!todo?.length) { await beat(db, 'gaps', { status: 'idle (no gaps due)', last_active: now(), items_done: filled }); await sleep(GAPS_POLL_MS); continue; }
      const tsxCli = [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('../../node_modules/tsx/dist/cli.mjs')].find(p => fs.existsSync(p));
      if (!tsxCli) throw new Error('tsx CLI not found — cannot run the backfill');
      for (const t of todo as any[]) {
        const a = t.artists ?? {};
        // The KR store as the native store for Korean artists, including the ones MB never gave a country.
        const kr = a.country === 'KR' || a.native_language === 'ko' || /[가-힣]/.test(a.name ?? '');
        await beat(db, 'gaps', { status: 'running', last_active: now(), items_done: filled, errors: errs, current_item: `${a.name} (gap ${t.gap_score})` });
        let result = '';
        try {
          const { stdout } = await run(process.execPath,
            [tsxCli, '--env-file=.env.local', 'scripts/discover-itunes-backfill.ts', `--artist-id=${t.artist_id}`, `--country=${kr ? 'KR' : (a.country ?? 'XX')}`, '--include-singles', '--ingest'],
            { maxBuffer: 32 << 20, windowsHide: true, timeout: 1_800_000 });
          const ing = Number(stdout.match(/INGESTED (\d+)/)?.[1] ?? 0);
          const abort = stdout.match(/ABORT: ([^\n]*)/)?.[1];
          result = abort ? `apple: ${abort.slice(0, 120)}` : `apple +${ing}`;
          filled += ing;
        } catch (e) { result = `error: ${(e as Error).message.slice(0, 120)}`; }
        let row = await scoreArtist(db, t.artist_id); // re-measure, so the gap left shows in artist_coverage
        await saveScore(db, row);
        // What Apple couldn't fill (it refuses artists with <2 shared titles: Perry, 1 held release),
        // fill from the Deezer page coverage.ts already proved, behind title/ISRC/duration duplicate checks.
        if (GAPS_DEEZER && row.status === 'scored' && (row.gap_score ?? 0) >= GAPS_MIN_SCORE) {
          try {
            const dz = await fillDeezerGaps(db, t.artist_id, { write: true, max: GAPS_DEEZER_MAX });
            result += ` · deezer +${dz.added}${Object.keys(dz.skipped).length ? ` (skipped ${Object.values(dz.skipped).reduce((x, y) => x + y, 0)})` : ''}`;
            filled += dz.added;
            if (dz.added) { row = await scoreArtist(db, t.artist_id); await saveScore(db, row); }
          } catch (e) { result += ` · deezer error: ${(e as Error).message.slice(0, 80)}`; }
        }
        await db.from('artist_coverage').update({ backfill_at: now(), backfill_result: result }).eq('artist_id', t.artist_id);
        tried++;
        console.log(`  [gaps] ${a.name}: gap ${t.gap_score} → ${row.gap_score ?? '?'} (${result})`);
      }
      await beat(db, 'gaps', { status: 'idle', last_active: now(), items_done: filled, errors: errs, current_item: `tried ${tried} · +${filled} releases` });
      await sleep(GAPS_POLL_MS);
    } catch (e) {
      errs++;
      await beat(db, 'gaps', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [gaps] ERROR: ${(e as Error).message.slice(0, 200)}`);
      await sleep(GAPS_POLL_MS);
    }
  }
}

async function dedupLoop(db: DB) {
  if (!DEDUP_DETECT) { await beat(db, 'dedup', { status: 'off', last_active: now() }); return; }
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  let found = 0, errs = 0;
  for (;;) {
    try {
      const dueIn = DEDUP_INTERVAL_MS - (Date.now() - dedupCursor());
      if (dueIn > 0) {
        await beat(db, 'dedup', { status: 'idle', last_active: now(), items_done: found, current_item: `next scan in ~${Math.round(dueIn / 3_600_000)}h` });
        await sleep(DEDUP_CHECK_MS); continue;
      }
      await beat(db, 'dedup', { status: 'running', last_active: now(), current_item: 'scanning for cross-language twins…' });
      /* node + tsx's CLI directly, NOT npx. execFile('npx') is ENOENT on Windows (npx is a .cmd)
         and Node now refuses to execFile a .cmd without a shell at all (EINVAL), so the obvious
         spelling would have errored on every cycle -- survivably, since supervise() catches it, but
         the lane would simply never have run. Using process.execPath also avoids a shell entirely. */
      const tsxCli = [
        path.resolve('node_modules/tsx/dist/cli.mjs'),
        path.resolve('../../node_modules/tsx/dist/cli.mjs'),
      ].find(p => fs.existsSync(p));
      if (!tsxCli) throw new Error('tsx CLI not found — cannot run the dedup scan');
      // Detection uses the twin rule (detect-twins.ts / twin-match.ts), which writes a merge list and a
      // backup; the merge itself goes through dedup-by-duration --ids-file, which moves ratings,
      // preserves native titles and records dropped MBIDs so a re-poll can't recreate them.
      const list = 'scripts/data/twins-to-merge.txt';
      const { stdout } = await run(process.execPath, [tsxCli, '--env-file=.env.local', 'scripts/detect-twins.ts', `--out=${list}`],
        { maxBuffer: 32 << 20, windowsHide: true });
      const m = stdout.match(/\[twins\] (\d+) set\(s\)/);
      const n = m ? Number(m[1]) : 0;
      if (n > 0 && DEDUP_AUTO_APPLY) {
        await run(process.execPath, [tsxCli, '--env-file=.env.local', 'scripts/dedup-by-duration.ts', `--ids-file=${list}`, '--apply'],
          { maxBuffer: 32 << 20, windowsHide: true });
      }
      found += n;
      saveDedupCursor();   // stamp AFTER a clean scan so a mid-scan crash retries next cycle
      console.log(`  [dedup] ${n} duplicate set(s)${DEDUP_AUTO_APPLY ? ' — MERGED (backup in scripts/data/twins-backup-*.json)' : ` — report only, merge with dedup-by-duration --ids-file=${list} --apply`}`);
      await beat(db, 'dedup', { status: 'idle', last_active: now(), items_done: found, current_item: `${n} set(s) found; next in ~${Math.round(DEDUP_INTERVAL_MS / 3_600_000)}h` });
      await sleep(DEDUP_CHECK_MS);
    } catch (e) {
      errs++;
      await beat(db, 'dedup', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [dedup] ERROR: ${(e as Error).message}`);
      await sleep(DEDUP_CHECK_MS);
    }
  }
}

async function areaLoop(db: DB) {
  if (!AREA_DISCOVERY) { await beat(db, 'area', { status: 'off', last_active: now() }); return; }
  let queuedTotal = 0, errs = 0;
  for (;;) {
    try {
      const dueIn = AREA_INTERVAL_MS - (Date.now() - areaCursor());
      if (dueIn > 0) { // not due yet — idle-beat and re-check the gate later
        await beat(db, 'area', { status: 'idle', last_active: now(), items_done: queuedTotal, current_item: `next sweep in ~${Math.round(dueIn / 3_600_000)}h` });
        await sleep(AREA_CHECK_MS); continue;
      }
      await beat(db, 'area', { status: 'running', last_active: now(), current_item: 'sweeping MB…' });
      const log = (m: string) => console.log(`  [area] ${m}`);
      const c = await discoverArea(db, { country: AREA_COUNTRY, log });                 // country:KR (~15k)
      const a = AREA_CITIES ? await discoverArea(db, { area: AREA_CITIES, log }) : { queued: 0 }; // country-null residual
      const n = c.queued + a.queued;
      queuedTotal += n;
      saveAreaCursor(); // stamp AFTER a clean sweep so a mid-sweep crash retries next cycle
      console.log(`  [area] swept ${AREA_COUNTRY} — queued +${n} net-new (${c.queued} country, ${a.queued} area)`);
      await beat(db, 'area', { status: 'idle', last_active: now(), items_done: queuedTotal, current_item: `+${n} queued; next in ~${Math.round(AREA_INTERVAL_MS / 3_600_000)}h` });
      await sleep(AREA_CHECK_MS);
    } catch (e) {
      errs++;
      await beat(db, 'area', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [area] ERROR: ${(e as Error).message}`);
      await sleep(AREA_CHECK_MS);
    }
  }
}

// ── NEWRELEASES lane: sweep MB's release-group index by date window and flag the catalog artists
// credited on anything new, so FRESHNESS re-polls them next. MB-scoped but CHEAP (~250 requests for
// a 75-day window vs ~200k for a per-artist sweep of the same coverage), and it only ever writes
// artists.next_check_at — the actual ingest still goes through the existing idempotent path. ──
function newReleasesCursor(): number { try { return Date.parse(JSON.parse(fs.readFileSync(NEWRELEASES_STATE, 'utf8')).lastRunAt) || 0; } catch { return 0; } }
function saveNewReleasesCursor() { try { fs.writeFileSync(NEWRELEASES_STATE, JSON.stringify({ lastRunAt: now() })); } catch { /* best-effort */ } }

async function newReleasesLoop(db: DB) {
  if (!NEWRELEASES || DRAIN_ONCE) { await beat(db, 'newreleases', { status: NEWRELEASES ? 'idle (drain-only)' : 'off', last_active: now() }); return; }
  let flaggedTotal = 0, errs = 0;
  for (;;) {
    try {
      const dueIn = NEWRELEASES_INTERVAL_MS - (Date.now() - newReleasesCursor());
      if (dueIn > 0) { // not due yet — idle-beat and re-check the gate later
        await beat(db, 'newreleases', { status: 'idle', last_active: now(), items_done: flaggedTotal, current_item: `next sweep in ~${Math.round(dueIn / 3_600_000)}h` });
        await sleep(NEWRELEASES_CHECK_MS); continue;
      }
      await beat(db, 'newreleases', { status: 'running', last_active: now(), current_item: 'sweeping MB…' });
      const r = await discoverNewReleases(db, {
        lookbackDays: NEWRELEASES_LOOKBACK,
        lookaheadDays: NEWRELEASES_LOOKAHEAD,
        log: (m) => console.log(`  [newreleases] ${m}`),
      });
      flaggedTotal += r.flagged;
      saveNewReleasesCursor(); // stamp AFTER a clean sweep so a mid-sweep crash retries next cycle
      console.log(`  [newreleases] ${r.groups} groups → flagged ${r.flagged} catalog artist(s) for re-poll (${r.unowned} credited artists not in the catalog)`);
      await beat(db, 'newreleases', { status: 'idle', last_active: now(), items_done: flaggedTotal, errors: errs, current_item: `+${r.flagged} flagged; next in ~${Math.round(NEWRELEASES_INTERVAL_MS / 3_600_000)}h` });
      await sleep(NEWRELEASES_CHECK_MS);
    } catch (e) {
      errs++;
      await beat(db, 'newreleases', { status: 'error', last_active: now(), errors: errs, current_item: (e as Error).message.slice(0, 120) });
      console.log(`  [newreleases] ERROR: ${(e as Error).message}`);
      await sleep(NEWRELEASES_CHECK_MS);
    }
  }
}

// ── startup: reset stale 'processing' (from a prior crash) back to 'pending' ────
async function resetStale(db: DB) {
  const { count } = await db.from('artist_ingestion_queue')
    .select('id', { count: 'exact', head: true }).eq('status', 'processing');
  if (count) {
    await db.from('artist_ingestion_queue').update({ status: 'pending' }).eq('status', 'processing');
    console.log(`  [startup] reset ${count} stale 'processing' rows → pending`);
  }
}

// ── watchdog restart: reset the stranded row, and auto-skip a repeat offender ────
// Unlike the startup resetStale (a clean-shutdown recovery — no blame), a watchdog-forced restart
// means the row we were processing genuinely stalled the MB worker. We count hangs per row IN
// MEMORY — deliberately NOT `attempt_count`, which is the shared cap budget the QC/gapfill/deezer
// fallback lanes spend (bumping it here would starve them). In-memory also self-forgives: a full
// process restart clears the counts, so only a within-run repeat offender is penalized. Once a row
// has hung INGEST_MAX_HANGS times, flip it to 'skipped' (NOT 'failed' — QC would requeue a failed
// row straight back into the same hang) so claimNext (pending-only) stops re-serving it. The row
// isn't lost: it's set aside, error-annotated, and re-queueable by hand. This is what stops one
// poison-pill artist from restart-looping forever and blocking the entire queue behind it.
const ingestHangs = new Map<string, number>();
async function penalizeStaleAndReset(db: DB, maxHangs: number) {
  const { data } = await db.from('artist_ingestion_queue')
    .select('id, name').eq('status', 'processing');
  if (!data?.length) return;
  let reset = 0, skipped = 0;
  for (const row of data as { id: string; name: string }[]) {
    const c = (ingestHangs.get(row.id) ?? 0) + 1;
    if (maxHangs > 0 && c >= maxHangs) {
      await db.from('artist_ingestion_queue')
        .update({ status: 'skipped', error: `auto-skipped: hung the MB worker ${c}x this run (watchdog)` })
        .eq('id', row.id).eq('status', 'processing');
      ingestHangs.delete(row.id);
      skipped++;
      console.log(`  [ingest] auto-skipped "${row.name}" after ${c} hangs → set aside (unblocks the queue; re-queueable)`);
    } else {
      await db.from('artist_ingestion_queue')
        .update({ status: 'pending' }).eq('id', row.id).eq('status', 'processing');
      ingestHangs.set(row.id, c);
      reset++;
    }
  }
  if (reset || skipped) console.log(`  [ingest] watchdog reset ${reset} stale row(s)${skipped ? `, auto-skipped ${skipped} poison-pill(s)` : ''}`);
}

// ── startup: give legacy tracks_done artists (ingested before freshness scheduling) a
// next_check_at so the FRESHNESS lane can pick them up. Idempotent: only touches nulls. ──
async function bootstrapFreshness(db: DB) {
  const { data } = await db.from('artists')
    .select('id, last_ingested_at, ingest_priority')
    .eq('ingest_state', 'tracks_done').is('next_check_at', null).limit(1000);
  if (!data?.length) return;
  for (const a of data) {
    const from = a.last_ingested_at ? new Date(a.last_ingested_at as string) : new Date();
    await db.from('artists').update({ next_check_at: nextCheckAt(a.ingest_priority as string, from) }).eq('id', a.id);
  }
  console.log(`  [startup] scheduled freshness for ${data.length} artist(s) with no next_check_at`);
}

// Supervisor: keep a lane alive for a run-for-a-week deployment. A lane that returns
// normally (e.g. bounded --once) is done; one that THROWS (a transient Supabase/network
// blip in an unguarded read) is logged and restarted after a short backoff instead of
// rejecting Promise.all and killing every other lane. Bounded runs (DRAIN_ONCE) don't
// supervise — a throw there should surface immediately.
async function supervise(db: DB, name: string, loop: (db: DB) => Promise<void>, onRestart?: () => Promise<void>, staleMs = 0) {
  for (;;) {
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      laneLastBeat.set(name, Date.now()); // seed so a slow first beat isn't flagged
      const work = loop(db);
      if (staleMs > 0) {
        // Watchdog: reject (→ restart) only when BOTH the heartbeat and MB activity are stale.
        // The dangling hung promise from `work` is harmless — it's frozen and the restarted
        // loop re-claims via onRestart; writes are MBID-idempotent.
        const watchdog = new Promise<never>((_, reject) => {
          timer = setInterval(() => {
            const beatAge = Date.now() - (laneLastBeat.get(name) ?? Date.now());
            const mbAge = Date.now() - mbLastActivityAt();
            if (beatAge > staleMs && mbAge > staleMs) {
              reject(new Error(`watchdog: idle ${Math.round(beatAge / 1000)}s, no MB activity ${Math.round(mbAge / 1000)}s — forcing restart`));
            }
          }, 30_000);
          (timer as { unref?: () => void }).unref?.();
        });
        await Promise.race([work, watchdog]);
      } else {
        await work;
      }
      return;
    } catch (e) {
      if (DRAIN_ONCE) throw e;
      const stalled = (e as Error).message.startsWith('watchdog:');
      console.error(`  [${name}] lane ${stalled ? 'stalled' : 'crashed'}: ${(e as Error).message} — restarting in 30s`);
      await beat(db, name, { status: 'restarting', last_active: now(), current_item: (e as Error).message.slice(0, 120) }).catch(() => {});
      await sleep(30_000);
      await onRestart?.().catch(() => {});
    } finally {
      if (timer) clearInterval(timer);
    }
  }
}

async function main() {
  console.log(`\n  sillajuku pipeline${ONCE ? ' [--once]' : ' [loop]'}\n`);
  const db = getDB();
  await resetStale(db);
  await bootstrapFreshness(db);
  await discoverSeed(db);
  if (DISCOVER_ONLY) return;
  // INGEST+FRESHNESS (MB, one worker) + EMBEDDINGS (Jina) + DISCOVER (ListenBrainz/Wikipedia)
  // + QC (DB-only) + GAPFILL (iTunes) run concurrently — each hits a different resource, so
  // nothing contends with INGEST's 1-req/s MB limit. Each is supervised so a transient
  // error in one lane never takes the others down.
  await Promise.all([
    supervise(db, 'ingest', ingestLoop, () => penalizeStaleAndReset(db, INGEST_MAX_HANGS), INGEST_STALE_MS), // watchdog-armed; re-claim the stranded row, auto-skip a repeat offender
    supervise(db, 'embeddings', embeddingsLoop),
    supervise(db, 'discover', discoverLoop),
    supervise(db, 'qc', qcLoop),
    supervise(db, 'gapfill', gapfillLoop),
    supervise(db, 'deezer', deezerLoop),
    supervise(db, 'recency', recencyLoop),     // iTunes — recent releases MB lacks (auto but safe)
    supervise(db, 'recency-spotify', recencySpotifyLoop), // Spotify — same job, independent circuit/cursor
    supervise(db, 'reconcile', reconcileLoop), // link source='itunes' rows to MB once it catches up
    supervise(db, 'backfill', backfillLoop),   // iTunes — old albums/EPs MB never catalogued (KR, slow sweep)
    supervise(db, 'coverage', coverageLoop), // Deezer gap score per artist (coverage.ts)
    supervise(db, 'konames', konamesLoop), // Korean display names from Korean Wikipedia (legal name → stage name only)
    supervise(db, 'covers', coversLoop),   // covers from the artist's own Apple/Deezer page (null-only, logged)
    supervise(db, 'gaps', gapsLoop),         // fill the biggest gaps first, any country or tier (iTunes, identity-gated)
    supervise(db, 'dedup', dedupLoop),    // cross-language duplicate detection (daily, report-only by default)
    supervise(db, 'area', areaLoop),           // MB country/area re-sweep — keeps KR coverage current (weekly)
    supervise(db, 'newreleases', newReleasesLoop), // MB date-window sweep — flags artists with actual new releases (daily)
  ]);
}

main().catch(e => { console.error(e); process.exit(1); });
