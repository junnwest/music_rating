import type {
  ChartRankedRPC,
  ChartTrendingRPC,
  ChartsPulseRPC,
  RankingsUnlockStatusRPC,
  SongChartRPC,
  TrendingSongRPC,
} from '../db/types';
import type { FeedItemRow } from './data';
import type { FeedTab, HomeFeedPage } from '../feed/types';
import type { HomeModules } from '../feed/modules';
import { supabase } from '../supabaseClient';
import { primePostRatedTracks } from './postRatedTracks';

export async function fetchHomeFeed(tab: FeedTab, cursor?: string): Promise<HomeFeedPage> {
  const session = supabase ? (await supabase.auth.getSession()).data.session : null;
  const query = new URLSearchParams({ tab });
  if (cursor) query.set('cursor', cursor);
  const res = await fetch(`/api/feed/home?${query}`, {
    cache: 'no-store', headers: session ? { Authorization: `Bearer ${session.access_token}` } : {},
  });
  if (!res.ok) throw new Error(`feed ${res.status}`);
  const page = await res.json() as HomeFeedPage;
  // Cards read these synchronously, so the "Rated N tracks" chips render with the cards.
  if (page.ratedTracks) {
    primePostRatedTracks(page.entries.flatMap(e => e.kind === 'rating' && e.item.release_groups?.id
      ? [{ userId: e.item.user_id, releaseGroupId: e.item.release_groups.id }] : []), page.ratedTracks);
  }
  return page;
}

/** Home's personal cards (/api/feed/home/modules). Signed-in only; throws on a non-OK response. */
export async function fetchHomeModules(): Promise<HomeModules> {
  const session = supabase ? (await supabase.auth.getSession()).data.session : null;
  if (!session) throw new Error('modules: signed out');
  const res = await fetch('/api/feed/home/modules', {
    cache: 'no-store', headers: { Authorization: `Bearer ${session.access_token}` },
  });
  if (!res.ok) throw new Error(`modules ${res.status}`);
  return await res.json() as HomeModules;
}

/**
 * Fetchers for the cached server routes (/api/feed, /api/charts/summary,
 * /api/charts/songs). Each route runs the underlying queries once under the
 * service role and caches at Redis + the CDN — pages call these instead of
 * live per-visitor anon RPCs. All throw on a non-OK response; callers fall
 * back to their direct-query path so a route outage never blanks a page.
 */

export interface FeedPayload {
  items: FeedItemRow[];
  likeCounts: Record<string, number>;
  commentCounts: Record<string, number>;
  followerCounts: Record<string, number>;
}

export async function fetchFeed(): Promise<FeedPayload> {
  const res = await fetch('/api/feed');
  if (!res.ok) throw new Error(`feed ${res.status}`);
  return (await res.json()) as FeedPayload;
}

export interface ChartsSummaryPayload {
  unlock: RankingsUnlockStatusRPC | null;
  pulse: ChartsPulseRPC | null;
  mostRated: ChartRankedRPC[];
  trending: ChartTrendingRPC[];
}

export async function fetchChartsSummary(): Promise<ChartsSummaryPayload> {
  const res = await fetch('/api/charts/summary');
  if (!res.ok) throw new Error(`charts summary ${res.status}`);
  return (await res.json()) as ChartsSummaryPayload;
}

export interface ChartsSongsPayload {
  topRated: SongChartRPC[];
  mostRated: SongChartRPC[];
  trending: TrendingSongRPC[];
}

export async function fetchChartsSongs(): Promise<ChartsSongsPayload> {
  const res = await fetch('/api/charts/songs');
  if (!res.ok) throw new Error(`charts songs ${res.status}`);
  return (await res.json()) as ChartsSongsPayload;
}
