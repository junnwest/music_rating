/**
 * Shared circuit-breaker helpers for scripts that call Spotify directly.
 *
 * Background: scripts in this directory use raw fetch() against the Spotify
 * API rather than going through lib/spotify.ts. They share the same app
 * credentials as the production web server, so a script burst can trigger
 * an account-wide 429 that breaks production for hours.
 *
 * These helpers let scripts cooperate with the same Redis key the web app's
 * circuit breaker uses:
 *   - assertSpotifyCircuitClosed(): refuse to start if prod is already in
 *     cooldown (running would prolong the outage).
 *   - recordSpotify429(retryAfterSec): publish a script-side 429 to the
 *     shared key so the web app stops hammering Spotify too.
 */

import { Redis } from '@upstash/redis';

const CIRCUIT_KEY = 'spotify:rate-limited-until';

// spotifyCircuitRemainingMs() runs before EVERY script-side Spotify request, so
// an uncached read here was one Redis command per call — enough for a 24/7
// pipeline to exhaust the Upstash free tier (500K/month) on its own and take
// the web API down with it (2026-12-04). Reads are memoised for READ_TTL_MS:
// a 429 published by prod reaches scripts within 30s, which is plenty for a
// cooldown measured in minutes to hours.
const READ_TTL_MS = 30_000;
let _cached: { until: number; readAt: number } | null = null;

let _redis: Redis | null | undefined;
function getRedis(): Redis | null {
  if (_redis !== undefined) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  _redis = url && token ? new Redis({ url, token }) : null;
  return _redis;
}

export async function assertSpotifyCircuitClosed(): Promise<void> {
  const remainingMs = await spotifyCircuitRemainingMs();
  if (remainingMs <= 0) return;
  const mins = Math.ceil(remainingMs / 60_000);
  throw new Error(
    `Spotify circuit breaker is OPEN (~${mins}min remaining). ` +
    `Production is currently rate-limited; running this script would prolong the outage. ` +
    `Wait until the breaker clears, then retry.`
  );
}

/** Non-throwing check: how long until the shared circuit clears (0 if already closed). */
export async function spotifyCircuitRemainingMs(): Promise<number> {
  const redis = getRedis();
  if (!redis) return 0;
  const now = Date.now();
  if (!_cached || now - _cached.readAt >= READ_TTL_MS) {
    let until = 0;
    try {
      until = (await redis.get<number>(CIRCUIT_KEY)) ?? 0;
    } catch (err) {
      // Fail open (e.g. Upstash quota exhausted): treat the shared breaker as
      // closed. Scripts still back off on their own 429s via spotify-client.
      console.error('[scriptCircuit] breaker read failed, treating as closed:', err instanceof Error ? err.message : err);
    }
    _cached = { until, readAt: now };
  }
  return Math.max(0, _cached.until - now);
}

export async function recordSpotify429(retryAfterSec: number, source: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  const until = Date.now() + retryAfterSec * 1000;
  // Reflect our own 429 locally right away rather than waiting out READ_TTL_MS.
  _cached = { until: Math.max(until, _cached?.until ?? 0), readAt: Date.now() };
  try {
    await redis.set(CIRCUIT_KEY, until, { ex: Math.max(retryAfterSec, 1) });
    console.error(
      `[scriptCircuit] published 429 from ${source}: retryAfter=${retryAfterSec}s untilUtc=${new Date(until).toISOString()}`
    );
  } catch (err) {
    console.error('[scriptCircuit] failed to set breaker:', err);
  }
}
