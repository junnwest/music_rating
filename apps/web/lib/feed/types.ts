import type { FeedItemRow, ReleaseGroupEmbed } from '../sj/data';
import type { MixSharePost } from '../sj/mixShares';
import type { RatedTrack } from '../sj/ratedTrackRows';

export type FeedTab = 'explore' | 'following';
export type FeedBucket = 'taste' | 'adjacent' | 'social' | 'community' | 'exploration';
export type FeedEntry = { kind: 'rating'; item: FeedItemRow } | { kind: 'mix'; post: MixSharePost };
export const entryKey = (entry: FeedEntry) => `${entry.kind}:${entry.kind === 'rating' ? entry.item.id : entry.post.id}`;
export const entryAuthor = (entry: FeedEntry) => entry.kind === 'rating' ? entry.item.user_id : entry.post.userId;
export const entryTime = (entry: FeedEntry) => entry.kind === 'rating' ? entry.item.created_at : entry.post.createdAt;

export interface RankedRef {
  key: string;
  bucket: FeedBucket | 'following';
}

export interface HomeFeedPage {
  entries: FeedEntry[];
  nextCursor: string | null;
  sessionId: string;
  version: string;
  positions: Record<string, number>;
  reasons: Record<string, string>;
  likeCounts: Record<string, number>;
  commentCounts: Record<string, number>;
  likedKeys: string[];
  /** "Rated N tracks" for the page's album posts, keyed `${userId}:${releaseGroupId}`; a pair
   *  that is absent rated none. Missing entirely when the lookup failed (cards then fetch it). */
  ratedTracks?: Record<string, RatedTrack[]>;
}

export interface Candidate {
  key: string;
  author: string;
  createdAt: string;
  format: 'review' | 'rating' | 'mix';
  albums: ReleaseGroupEmbed[];
  text: string;
  relevance: number;
  authorAffinity: number;
  response: number;
  seen: boolean;
  knownArtist: boolean;
  /** The viewer has rated one of this post's albums - they have their own opinion to compare. */
  rated: boolean;
  followed: boolean;
  /** Region/language fit for this viewer, 0..1 with 0.5 neutral (lib/feed/locale.ts). Absent = 0.5. */
  localeFit?: number;
}
