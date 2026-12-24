import { describe, expect, it } from 'vitest';
import { hidesKorean, isKoreanAlbum, isKoreanPost, isMostlyHangul, likesKoreanMusic, localeFit, viewerLocale } from './locale';
import { scoreCandidate } from './ranking';
import type { ReleaseGroupEmbed } from '../sj/data';
import type { Candidate } from './types';

const album = (id: string, country: string | null, title = 'Album', artist = 'Artist'): ReleaseGroupEmbed => ({
  id, title, artist_display: artist, primary_artist_id: `artist-${id}`, cover_url: null, release_group_type: 'album',
  native_title: null, artists: { name_native: null, country } } as ReleaseGroupEmbed);
const international = { readsKorean: false };
const korean = { readsKorean: true };
const rating = (country: string, score: number) => ({ score, release_groups: album(`a-${Math.random()}`, country) });

describe('viewerLocale', () => {
  it('lets an explicit language choice win', () => {
    expect(viewerLocale({ langCookie: 'en', acceptLanguage: 'ko-KR', country: 'KR' }).readsKorean).toBe(false);
    expect(viewerLocale({ langCookie: 'ko', acceptLanguage: 'en-US', country: 'US' }).readsKorean).toBe(true);
  });
  it('counts Korean anywhere in Accept-Language, then falls back to country', () => {
    expect(viewerLocale({ acceptLanguage: 'en-US,en;q=0.9,ko;q=0.8', country: 'US' }).readsKorean).toBe(true);
    expect(viewerLocale({ acceptLanguage: 'en-US,en;q=0.9', country: 'KR' }).readsKorean).toBe(true);
    expect(viewerLocale({ acceptLanguage: 'en-US,en;q=0.9', country: 'US' }).readsKorean).toBe(false);
    expect(viewerLocale({ acceptLanguage: 'kok-IN', country: 'IN' }).readsKorean).toBe(false);
    expect(viewerLocale({}).readsKorean).toBe(false);
  });
});

describe('what counts as Korean', () => {
  it('detects Hangul-dominant text', () => {
    expect(isMostlyHangul('culture1이랑 같음. 좋은 노래 몇개있는데')).toBe(true);
    expect(isMostlyHangul('Loved the 아리랑 sample on this one, great production overall')).toBe(false);
    expect(isMostlyHangul('')).toBe(false);
  });
  it('treats a Korean artist or a Hangul title as a Korean album', () => {
    expect(isKoreanAlbum(album('a', 'KR', 'LIT', 'JUSTHIS'))).toBe(true);
    expect(isKoreanAlbum(album('a', null, '늑대가 나타났다', 'Lang Lee'))).toBe(true);
    expect(isKoreanAlbum(album('a', 'US', 'Wolf', 'Tyler, The Creator'))).toBe(false);
    expect(isKoreanAlbum(album('a', 'JP', '盗作', 'ヨルシカ'))).toBe(false);
  });
  it('flags Korean text even on a non-Korean album', () => {
    expect(isKoreanPost({ text: 'culture1이랑 같음. 좋은 노래 몇개', albums: [album('a', 'US')] }, 'rating')).toBe(true);
    expect(isKoreanPost({ text: '', albums: [album('a', 'KR')] }, 'rating')).toBe(true);
    expect(isKoreanPost({ text: 'Great record.', albums: [album('a', 'US')] }, 'rating')).toBe(false);
  });
  it('counts a Mix as Korean only when most of it is', () => {
    const mostlyWest = [album('a', 'KR'), album('b', 'US'), album('c', 'GB')];
    expect(isKoreanPost({ text: 'late night', albums: mostlyWest }, 'mix')).toBe(false);
    expect(isKoreanPost({ text: 'late night', albums: [album('a', 'KR'), album('b', 'KR'), album('c', 'US')] }, 'mix')).toBe(true);
    expect(isKoreanPost({ text: '새벽 감성', albums: mostlyWest }, 'mix')).toBe(true);
  });
});

describe('who gets Korean posts hidden', () => {
  it('never Korean readers', () => {
    expect(hidesKorean(korean, [])).toBe(false);
  });
  it('a viewer who does not read Korean, until they rate a few Korean albums well', () => {
    expect(hidesKorean(international, [])).toBe(true);
    expect(hidesKorean(international, [rating('KR', 4), rating('KR', 4.5), rating('KR', 2)])).toBe(true);
    const fan = [rating('KR', 4), rating('KR', 4.5), rating('KR', 3.5)];
    expect(likesKoreanMusic(fan)).toBe(true);
    expect(hidesKorean(international, fan)).toBe(false);
  });
});

describe('localeFit', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const base: Candidate = { key: 'rating:1', author: 'a', createdAt: new Date(now - 3600000).toISOString(), format: 'rating',
    albums: [album('a', 'KR')], text: '', relevance: 0.5, authorAffinity: 0, response: 0, seen: false,
    knownArtist: false, rated: false, followed: false };
  it('is neutral for Korean readers, so their scores do not change', () => {
    expect(localeFit(korean, '좋은 앨범이다')).toBe(0.5);
    expect(scoreCandidate({ ...base, localeFit: 0.5 }, now)).toBe(scoreCandidate(base, now));
  });
  it('ranks readable text above unreadable text for a Korean-music fan who reads no Korean', () => {
    expect(localeFit(international, 'Great record.')).toBeGreaterThan(localeFit(international, ''));
    expect(localeFit(international, '')).toBeGreaterThan(localeFit(international, '좋은 앨범이다'));
  });
});
