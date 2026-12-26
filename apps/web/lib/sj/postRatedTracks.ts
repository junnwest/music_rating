import { supabase } from '../supabaseClient';
import { groupRatedTrackRows, ratedTracksKey as keyOf, type RatedTrack } from './ratedTrackRows';

export type { RatedTrack } from './ratedTrackRows';

/**
 * The "Rated N tracks" data behind album posts (`get_post_rated_tracks`,
 * migration 20261006000000). Every card asks for its own (author, album) pair;
 * requests made in the same tick go out as ONE RPC, so a feed page costs one
 * round trip, and answers are cached for the session.
 */
const cache = new Map<string, Promise<RatedTrack[]>>();
/** Answers already in hand, readable synchronously so a card can render with its chip. */
const settled = new Map<string, RatedTrack[]>();
let pending: { key: string; userId: string; rgId: string; resolve: (t: RatedTrack[]) => void }[] = [];
let scheduled = false;

async function flush() {
  scheduled = false;
  const batch = pending;
  pending = [];
  let out: Record<string, RatedTrack[]> = {};
  if (supabase) {
    const { data, error } = await supabase.rpc('get_post_rated_tracks', {
      p_user_ids: batch.map((b) => b.userId),
      p_release_group_ids: batch.map((b) => b.rgId),
    });
    if (error) console.error('[postRatedTracks] failed:', error.message);
    out = groupRatedTrackRows((data as any[] | null) ?? []);
    // A failed batch isn't cached as "none rated" -- the next mount retries.
    if (error) for (const b of batch) cache.delete(b.key);
    else for (const b of batch) settled.set(b.key, out[b.key] ?? []);
  }
  for (const b of batch) b.resolve(out[b.key] ?? []);
}

export function loadPostRatedTracks(userId: string, releaseGroupId: string): Promise<RatedTrack[]> {
  const key = keyOf(userId, releaseGroupId);
  const hit = cache.get(key);
  if (hit) return hit;
  const p = new Promise<RatedTrack[]>((resolve) => {
    pending.push({ key, userId, rgId: releaseGroupId, resolve });
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, 0);
    }
  });
  cache.set(key, p);
  return p;
}

/** The cached answer for a pair, if it has already arrived; otherwise undefined. */
export function peekPostRatedTracks(userId: string, releaseGroupId: string): RatedTrack[] | undefined {
  return settled.get(keyOf(userId, releaseGroupId));
}

/** Seed the cache with answers that came with a feed page (`HomeFeedPage.ratedTracks`), so its
 *  cards don't each wait for a second round trip. Pairs missing from `found` rated no tracks. */
export function primePostRatedTracks(
  pairs: readonly { userId: string; releaseGroupId: string }[],
  found: Record<string, RatedTrack[]>,
) {
  for (const { userId, releaseGroupId } of pairs) {
    const key = keyOf(userId, releaseGroupId);
    const tracks = found[key] ?? [];
    settled.set(key, tracks);
    cache.set(key, Promise.resolve(tracks));
  }
}

/** Drop a user's cached answers -- after they rate or unrate a track. */
export function invalidatePostRatedTracks(userId: string) {
  for (const k of cache.keys()) if (k.startsWith(`${userId}:`)) cache.delete(k);
  for (const k of settled.keys()) if (k.startsWith(`${userId}:`)) settled.delete(k);
}
