// One row of get_album_ratings, as the album page's Ratings list (CommentsSection) shows it.
// Shared so the server can render the first page into the HTML (SEO, 2026-12-14) with exactly
// the shape the client fetches.
import type { BadgeFields } from './badges';

/** First page size, server and client. */
export const ALBUM_RATINGS_PAGE = 10;

export interface CommentRow {
  id: string;
  user_id: string;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  is_verified: boolean;
  /** Badge fields beyond is_verified, from a profiles lookup (get_album_ratings doesn't return them). */
  badges?: BadgeFields;
  score: number | null;
  /** null for a score-only rating (album list). */
  review_text: string | null;
  created_at: string;
  likes: number;
  replies: number;
  liked_by_me: boolean;
  total_count: number;
}

export function toCommentRow(r: any): CommentRow {
  return {
    id: r.rating_id,
    user_id: r.user_id,
    username: r.username,
    display_name: r.display_name,
    avatar_url: r.avatar_url,
    is_verified: !!r.is_verified,
    score: r.score == null ? null : Number(r.score),
    review_text: r.review_text || null,
    created_at: r.created_at,
    likes: Number(r.likes),
    replies: Number(r.replies),
    liked_by_me: !!r.liked_by_me,
    total_count: Number(r.total_count),
  };
}
