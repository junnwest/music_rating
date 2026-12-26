/**
 * Home feed modules: personal cards slotted between the Explore tab's reviews
 * (web only, GET /api/feed/home/modules; design: design/home-mixed-feed/).
 * They exist so Home has something worth opening while the community is small.
 *
 *   similar    Up to SIMILAR_CARDS cards. Each: one album the viewer rated ≥ 4.0
 *              (the seed) and up to 6 unrated
 *              albums near its artist. The picks come from the taste map's
 *              "What's here?" ranking (lib/tasteMap/nearby.ts): the artist's
 *              Last.fm / ListenBrainz similar-artist graph plus shared genres,
 *              prestige-first candidates, one album per artist, artists the
 *              viewer already rated pushed down. Data-ranked, not hand-picked.
 *              Seeds rotate daily through the viewer's 12 most recent ≥ 4.0
 *              album ratings; an album never appears in two cards.
 *   rateLater  Albums in the viewer's Listen Later (the default mix) saved at
 *              least REMIND_AFTER_DAYS ago and still unrated, oldest first. The
 *              client shows the first one not snoozed on that device.
 *
 * Every module is null when there's no real data for it; the client then skips
 * the card. Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { suggestNearby, type NearbyAlbum } from '../tasteMap/nearby';
import type { NodeKey } from '../tasteMap/types';

export interface ModuleAlbum {
  id: string;
  title: string;
  titleNative: string | null;
  artist: string;
  artistNative: string | null;
  coverUrl: string | null;
  releaseType: string | null;
  releaseDate: string | null;
}

export interface IfYouLikeModule {
  seed: ModuleAlbum & { score: number };
  albums: NearbyAlbum[];
}

export interface RateLaterItem {
  album: ModuleAlbum;
  addedAt: string;
}

export interface HomeModules {
  /** Replaces the single `ifYouLike` of 12-24 (new name so an old client just sees no card). */
  similar: IfYouLikeModule[];
  rateLater: RateLaterItem[];
}

export const SEED_MIN_SCORE = 4;
const SEED_POOL = 12;
export const SIMILAR_CARDS = 3;
/** Seeds looked up per request, in parallel (each costs one nearby lookup). */
const SEED_TRIES = SIMILAR_CARDS + 1;
const IF_YOU_LIKE_LIMIT = 6;
/** Fewer picks than this and the card isn't worth showing. */
export const IF_YOU_LIKE_MIN = 3;
export const REMIND_AFTER_DAYS = 3;
/** Alternate versions aren't a first listen: "HAPPY END instrumentals", "… (Remixes)", "Live at …". */
export const NOT_A_PICK = /\b(instrumentals?|inst\.?|remix(es)?|acapella|a cappella|karaoke)\b|^live (at|in)\b/i;
const RATE_LATER_MAX = 8;
const RATE_LATER_SCAN = 40;

const RG_COLS =
  'id, title, native_title, artist_display, cover_url, release_group_type, first_release_date, primary_artist_id, artists!release_groups_primary_artist_id_fkey(name_native)';

interface RgRow {
  id: string;
  title: string;
  native_title: string | null;
  artist_display: string;
  cover_url: string | null;
  release_group_type: string | null;
  first_release_date: string | null;
  primary_artist_id: string | null;
  artists: { name_native: string | null } | null;
}

function toAlbum(rg: RgRow): ModuleAlbum {
  return {
    id: rg.id,
    title: rg.title,
    titleNative: rg.native_title,
    artist: rg.artist_display,
    artistNative: rg.artists?.name_native ?? null,
    coverUrl: rg.cover_url,
    releaseType: rg.release_group_type,
    releaseDate: rg.first_release_date,
  };
}

/** Days since the epoch in Korea time: the seed changes once a day at midnight KST. */
export function kstDay(now = Date.now()): number {
  return Math.floor((now + 9 * 3600_000) / 86400_000);
}

/** Seed order for a day: start at day % n and walk forward, so each day leads with a different album. */
export function seedOrder<T>(pool: T[], day: number): T[] {
  if (!pool.length) return [];
  const start = ((day % pool.length) + pool.length) % pool.length;
  return [...pool.slice(start), ...pool.slice(0, start)];
}

export async function loadSimilar(db: SupabaseClient, userId: string, day = kstDay()): Promise<IfYouLikeModule[]> {
  const { data, error } = await db
    .from('ratings')
    .select(`score, created_at, release_groups(${RG_COLS})`)
    .eq('user_id', userId)
    .gte('score', SEED_MIN_SCORE)
    .order('created_at', { ascending: false })
    .limit(SEED_POOL * 2);
  if (error) throw new Error(`[feed/modules] seeds: ${error.message}`);
  // One seed per artist: picks depend only on the artist, so two albums by the
  // same artist would give the same card.
  const seenArtists = new Set<string>();
  const pool = ((data ?? []) as unknown as { score: number; release_groups: RgRow | null }[])
    .filter((r) => {
      const rg = r.release_groups;
      if (!rg?.primary_artist_id || !['album', 'ep'].includes(rg.release_group_type ?? '')) return false;
      if (seenArtists.has(rg.primary_artist_id)) return false;
      seenArtists.add(rg.primary_artist_id);
      return true;
    })
    .slice(0, SEED_POOL);

  const seeds = seedOrder(pool, day).slice(0, SEED_TRIES);
  const lookups = await Promise.all(
    seeds.map((r) =>
      suggestNearby(db, userId, [{ key: `a:${r.release_groups!.primary_artist_id}` as NodeKey, w: 1 }], { limit: IF_YOU_LIKE_LIMIT })
        .then((res) => res.albums)
        .catch((e) => {
          console.error('[feed/modules] nearby', e);
          return [] as NearbyAlbum[];
        }),
    ),
  );
  const shown = new Set<string>(seeds.map((r) => r.release_groups!.id));
  const cards: IfYouLikeModule[] = [];
  seeds.forEach((r, i) => {
    if (cards.length >= SIMILAR_CARDS) return;
    const rg = r.release_groups!;
    // Never the seed's own artist (the card is about someone new; NearbyAlbum.artist
    // is release_groups.artist_display, same as the seed's), no alternate versions,
    // nothing another card already shows.
    const picks = lookups[i].filter((a) => !shown.has(a.id) && a.artist !== rg.artist_display && !NOT_A_PICK.test(a.title));
    if (picks.length < IF_YOU_LIKE_MIN) return;
    picks.forEach((a) => shown.add(a.id));
    cards.push({ seed: { ...toAlbum(rg), score: r.score }, albums: picks });
  });
  return cards;
}

export async function loadRateLater(db: SupabaseClient, userId: string, now = Date.now()): Promise<RateLaterItem[]> {
  const { data: mix, error: mixError } = await db
    .from('mixes')
    .select('id')
    .eq('user_id', userId)
    .eq('is_default', true)
    .maybeSingle();
  if (mixError) throw new Error(`[feed/modules] listen later: ${mixError.message}`);
  if (!mix) return [];

  const cutoff = new Date(now - REMIND_AFTER_DAYS * 86400_000).toISOString();
  const { data, error } = await db
    .from('mix_items')
    .select(`created_at, release_groups(${RG_COLS})`)
    .eq('mix_id', (mix as { id: string }).id)
    .lte('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(RATE_LATER_SCAN);
  if (error) throw new Error(`[feed/modules] listen later items: ${error.message}`);
  const items = ((data ?? []) as unknown as { created_at: string; release_groups: RgRow | null }[]).filter((r) => r.release_groups);
  if (!items.length) return [];

  const ids = items.map((r) => r.release_groups!.id);
  const { data: rated, error: ratedError } = await db
    .from('ratings')
    .select('release_group_id')
    .eq('user_id', userId)
    .in('release_group_id', ids);
  if (ratedError) throw new Error(`[feed/modules] rated check: ${ratedError.message}`);
  const ratedIds = new Set(((rated ?? []) as { release_group_id: string }[]).map((r) => r.release_group_id));

  return items
    .filter((r) => !ratedIds.has(r.release_groups!.id))
    .slice(0, RATE_LATER_MAX)
    .map((r) => ({ album: toAlbum(r.release_groups!), addedAt: r.created_at }));
}
