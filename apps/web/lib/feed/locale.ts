import type { ReleaseGroupEmbed } from '../sj/data';

/**
 * Region and language in the Explore feed (2026-12-24).
 *
 * Most of today's users are Korean, so an unfiltered feed is mostly Korean albums with Korean reviews.
 * A first-time visitor in the US who doesn't read Korean sees that and decides the app isn't for them.
 * So, like Instagram not showing Korean reels to Americans, a viewer who doesn't read Korean gets no
 * Korean posts in Explore at all: no Korean albums, no Korean-language reviews or Mix captions.
 *
 * Also like Instagram, interest overrides region: once such a viewer has rated a few Korean albums
 * well, Korean music comes back into their feed and their taste model decides how much of it.
 *
 * Korean readers get exactly the feed they had before. Following is never filtered: the viewer chose
 * those people.
 */

export interface ViewerLocale {
  /** Reads Korean: chose Korean on the site, lists Korean in Accept-Language, or is in Korea. */
  readsKorean: boolean;
}

/** What callers that pass no locale get: the unfiltered, pre-2026-12-24 feed. */
export const KOREAN_READER: ViewerLocale = { readsKorean: true };

/**
 * An explicit language choice (the web's `sj-lang` cookie) wins, so switching the site to English
 * shows the international feed. Otherwise any Korean in Accept-Language counts, not only the first
 * entry: someone with "en-US,ko;q=0.9" reads Korean. Failing both, the request's country decides,
 * which covers people in Korea whose phone or browser is set to English.
 */
export function viewerLocale(input: { langCookie?: string | null; acceptLanguage?: string | null; country?: string | null }): ViewerLocale {
  if (input.langCookie === 'ko') return { readsKorean: true };
  if (input.langCookie === 'en') return { readsKorean: false };
  const languages = (input.acceptLanguage ?? '').split(',').map(part => part.split(';')[0].trim().toLowerCase());
  if (languages.some(lang => lang === 'ko' || lang.startsWith('ko-'))) return { readsKorean: true };
  return { readsKorean: (input.country ?? '').toUpperCase() === 'KR' };
}

/** Mostly Hangul: more than 30% of its letters, the same cut-off `thoughtfulness` uses for dense scripts. */
export function isMostlyHangul(text: string | null | undefined): boolean {
  const letters = Array.from((text ?? '').replace(/[^\p{L}]/gu, ''));
  if (!letters.length) return false;
  return letters.filter(ch => /[ㄱ-ㆎ가-힣]/u.test(ch)).length / letters.length > 0.3;
}

/** By a Korean artist, or titled in Hangul (which also catches artists whose country is unknown). */
export function isKoreanAlbum(album: ReleaseGroupEmbed): boolean {
  return album.artists?.country?.toUpperCase() === 'KR' || isMostlyHangul(album.title) || isMostlyHangul(album.artist_display);
}

/**
 * Korean text, or Korean music. A Mix counts when most of its albums are Korean: one Korean album in a
 * Mix of twelve doesn't make it a Korean post.
 */
export function isKoreanPost(post: { text: string; albums: ReleaseGroupEmbed[] }, kind: 'rating' | 'mix'): boolean {
  if (isMostlyHangul(post.text)) return true;
  if (!post.albums.length) return false;
  const korean = post.albums.filter(isKoreanAlbum).length;
  return kind === 'mix' ? korean > post.albums.length / 2 : korean > 0;
}

/** Rated at least this many Korean albums at 3.5 or more: they have shown they want Korean music. */
const KOREAN_INTEREST_RATINGS = 3;

export function likesKoreanMusic(ratings: { score: number | null; release_groups: ReleaseGroupEmbed | null }[]): boolean {
  return ratings.filter(r => r.score != null && r.score >= 3.5 && r.release_groups && isKoreanAlbum(r.release_groups))
    .length >= KOREAN_INTEREST_RATINGS;
}

/** Hide Korean posts from this viewer's Explore? */
export function hidesKorean(locale: ViewerLocale, viewerRatings: Parameters<typeof likesKoreanMusic>[0]): boolean {
  return !locale.readsKorean && !likesKoreanMusic(viewerRatings);
}

/**
 * 0..1, 0.5 = neutral. Only matters for a viewer who doesn't read Korean but likes Korean music (everyone
 * else either sees no Korean posts or reads them): Korean music stays in their feed, but a review they
 * can't read ranks below one they can. Readable text 1, no text 0.6, mostly-Hangul text 0.
 */
export function localeFit(locale: ViewerLocale, text: string): number {
  if (locale.readsKorean) return 0.5;
  return text.trim() ? (isMostlyHangul(text) ? 0 : 1) : 0.6;
}
