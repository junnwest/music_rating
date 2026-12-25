'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { isSearchable, normalizedLength } from '../../../lib/searchQuery';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Search as SearchIcon,
  X,
  Check,
  ChevronRight,
  ExternalLink,
  BookmarkPlus,
  User,
} from 'lucide-react';
import ArtistLink from '../../../components/sj/ArtistLink';
import { avatarSrc } from '../../../components/sj/Avatar';
import FlowerGlyph from '../../../components/sj/FlowerGlyph';
import { useContextMenu, useContextMenuFor, openInNewTab } from '../../../components/sj/ContextMenu';
import Cover from '../../../components/sj/Cover';
import ManualRateModal from '../../../components/sj/ManualRateModal';
import FlowerRateControl from '../../../components/sj/FlowerRateControl';
import SaveToMixButton from '../../../components/sj/SaveToMixButton';
import AlbumOverflowMenu from '../../../components/sj/AlbumOverflowMenu';
import { useMixTarget } from '../../../components/sj/MixTargetContext';
import AlbumPeek from '../../../components/sj/AlbumPeek';
import DragScrollShelf from '../../../components/sj/DragScrollShelf';
import { Skeleton, SkeletonLine } from '../../../components/sj/Loading';
import { useSession } from '../../../components/sj/SessionContext';
import { useRating, useRatings } from '../../../components/sj/RatingsStore';
import { supabase } from '../../../lib/supabaseClient';
import { useLanguage } from '../../../lib/i18n';
import { displayName, formatScore, isPredominantlyHangul, typeLabelKey } from '../../../lib/sj/display';
import { releasedFilter } from '../../../lib/releaseWindow';
import { RG_COLS, type SJRelease } from '../../../lib/sj/data';
import { useArtistIdFor } from '../../../lib/sj/artistIds';
import { saveTrackRating } from '../../../lib/sj/trackRatings';
import { trackAnchorHref } from '../../../lib/sj/trackLinks';
import type {
  SearchArtistRPC,
  SearchReleaseGroupRPC,
  SearchUserRPC,
} from '../../../lib/db/types';

interface SongResult {
  id: string;
  title: string;
  artists: string | null;
  release: SJRelease;
  /** Same scale as album/artist scores (exact title 10000 + album popularity);
   *  only set for short queries (search_recordings_short). */
  score?: number | null;
}

type SearchCategory = 'albums' | 'songs' | 'artists' | 'users';

// search_release_groups' score is on the same scale as SearchArtistRPC.score
// (see 20260923000000) — kept alongside the mapped SJRelease just for the
// cross-category "Top Match" comparison below, not part of SJRelease itself.
interface SearchAlbumResult extends SJRelease {
  score: number;
}

type TopResult =
  | { kind: 'artist'; artist: SearchArtistRPC }
  | { kind: 'album'; album: SearchAlbumResult }
  | { kind: 'song'; song: SongResult };

const normForMatch = (s: string) => [...s.normalize('NFC').toLowerCase()].filter((c) => /[\p{L}\p{N}]/u.test(c)).join('');

function pickTopResult(
  artists: SearchArtistRPC[],
  albums: SearchAlbumResult[],
  songs: SongResult[] = [],
  query = '',
): TopResult | null {
  const topArtist = artists[0];
  const topAlbum = albums[0];
  // A song competes only on an exact title match (2026-09-30: "독" showed a
  // loose artist match, Snoop Dogg ~1600, over the song 독). Short queries
  // carry search_recordings_short's score; long ones score an exact title 10000.
  const q = normForMatch(query);
  let topSong: { song: SongResult; score: number } | null = null;
  for (const song of songs) {
    if (song.score != null && song.score >= 10000) { topSong = { song, score: song.score }; break; }
    if (song.score == null && q && normForMatch(song.title) === q) { topSong = { song, score: 10000 }; break; }
  }
  const best = Math.max(topArtist?.score ?? 0, topAlbum?.score ?? 0);
  if (topSong && topSong.score > best) return { kind: 'song', song: topSong.song };
  if (!topArtist && !topAlbum) return null;
  // `?? 0` also keeps this artist-first (today's order) if the `score` column
  // isn't live yet (migration 20260923000000 not yet applied) rather than
  // silently defaulting to the album branch: unlike a bare comparison,
  // `undefined >= undefined` is false in JS, which would otherwise fall
  // through to `album` even when neither side has a real score.
  if (topArtist && (!topAlbum || (topArtist.score ?? 0) >= (topAlbum.score ?? 0))) {
    return { kind: 'artist', artist: topArtist };
  }
  return { kind: 'album', album: topAlbum };
}

/**
 * Search + discovery — web sibling of the iOS "Add" tab. With a query:
 * artists / albums / songs results with one-click quick-rate. Without:
 * discovery sections (From Your Taste, For You, Popular, Trending).
 */
export default function SearchPage() {
  return (
    <Suspense>
      <SearchPageInner />
    </Suspense>
  );
}

function SearchPageInner() {
  const { t } = useLanguage();
  const { userId, profile, requireAuth } = useSession();
  const { setRating } = useRatings();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const [searching, setSearching] = useState(false);
  const [artists, setArtists] = useState<SearchArtistRPC[]>([]);
  const [albums, setAlbums] = useState<SearchAlbumResult[]>([]);
  const [songs, setSongs] = useState<SongResult[]>([]);
  const [users, setUsers] = useState<SearchUserRPC[]>([]);
  // Category filter pills (All / Albums / Songs / Artists / Users) beneath
  // the search bar — client-side only, all four categories are already
  // fetched concurrently regardless of this filter, so toggling is instant
  // with no network round-trip. Empty set = "All" (the default) — see
  // toggleCategory/selectAllCategories below for why that representation.
  const [categoryFilter, setCategoryFilter] = useState<Set<SearchCategory>>(new Set());
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();
  const runSeqRef = useRef(0);
  // Popular Searches telemetry: a separate, longer debounce from the 300ms
  // one that triggers the actual search below — logging every keystroke-
  // driven RPC call would flood search_query_log with prefixes ("b", "be",
  // "bey"…) instead of the terms people actually meant. loggedQueryRef
  // dedupes repeated settles of the identical string (e.g. focus/blur churn
  // with no real query change).
  const logDebounceRef = useRef<ReturnType<typeof setTimeout>>();
  const loggedQueryRef = useRef<string | null>(null);

  // Quick-rate state
  const [ratedIds, setRatedIds] = useState<Set<string>>(new Set());
  const [sessionRatedIds, setSessionRatedIds] = useState<Set<string>>(new Set());
  const [manualTarget, setManualTarget] = useState<{
    release: SJRelease;
    track?: { recordingId: string; title: string };
  } | null>(null);
  // Albums dismissed with "Not interested" this visit — dropped from every shelf.
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set());
  // The user's own scores for the song results (song rows rate the *track*).
  const [trackScores, setTrackScores] = useState<Record<string, number>>({});

  const ratingStep = profile?.manual_rating_step ?? 0.5;
  const hasQuery = query.trim().length > 0;

  // Already-rated release ids (hide their add buttons / discovery entries)
  useEffect(() => {
    if (!supabase || !userId) return;
    supabase
      .from('ratings')
      .select('release_group_id')
      .eq('user_id', userId)
      .then(({ data }) => {
        setRatedIds(
          new Set(
            ((data as { release_group_id: string }[] | null) ?? []).map(
              (r) => r.release_group_id,
            ),
          ),
        );
      });
  }, [userId]);

  const runSearch = useCallback(async (q: string) => {
    if (!supabase) return;
    const trimmed = q.trim();
    if (!isSearchable(trimmed)) {
      setArtists([]);
      setAlbums([]);
      setSongs([]);
      setUsers([]);
      return;
    }
    // Stale-request guard: a slower earlier query must never overwrite a newer
    // one's results (types faster than the network responds).
    const seq = ++runSeqRef.current;
    const fresh = () => seq === runSeqRef.current;
    setSearching(true);

    // Albums and artists each render the moment their own RPC returns — the
    // slower song lookup (a recordings scan + a release_tracks join) no longer
    // holds them up. Results now stream in instead of appearing all at once.
    const albumsP = supabase
      .rpc('search_release_groups', { q: trimmed, lim: 30 })
      .then(({ data }) => {
        if (!fresh()) return;
        const albumRows = (data as SearchReleaseGroupRPC[] | null) ?? [];
        setAlbums(
          albumRows.map((r) => ({
            id: r.id,
            title: r.title,
            artist: r.artist_display,
            coverUrl: r.cover_url,
            releaseType: r.release_group_type,
            releaseDate: r.first_release_date,
            titleNative: r.native_title,
            artistNative: r.artist_native,
            score: r.score,
          })),
        );
      });

    const artistsP = supabase
      .rpc('search_artists', { q: trimmed, lim: 10 })
      .then(({ data }) => {
        if (fresh()) setArtists((data as SearchArtistRPC[] | null) ?? []);
      });

    // Users never enters the Top Match comparison (pickTopResult stays
    // artist-vs-album only, by design) — a strong username match shouldn't
    // outrank a real artist/album match for that slot. Always its own section.
    const usersP = supabase
      .rpc('search_users', { q: trimmed, lim: 10 })
      .then(({ data }) => {
        if (fresh()) setUsers((data as SearchUserRPC[] | null) ?? []);
      });

    // Song hits → parent release group (canonical preferred), like iOS
    const songsP = (async () => {
      // Short queries ("독") can't use the trigram index -- the ILIKE scan
      // times out -- so they use search_recordings_short (exact title, then
      // prefix; btree-indexed). NFC so Mac/iOS-decomposed Hangul matches.
      // "Title + artist" queries ("독 이센스") also go through
      // search_songs_title_artist (artist part resolved via names / Korean
      // pronunciation / aliases, featured credits checked); its hits first.
      const titleArtistP = /\s/.test(trimmed)
        ? supabase!.rpc('search_songs_title_artist', { q: trimmed, lim: 20 }).then(({ data }) => data ?? [])
        : Promise.resolve([]);
      const { data: recData } = normalizedLength(trimmed) < 3
        ? await supabase!.rpc('search_recordings_short', { q: trimmed, lim: 30 })
        : await supabase!
            .from('recordings')
            .select('id, title, artist_display')
            .ilike('title', `%${trimmed.normalize('NFC')}%`)
            .limit(30);
      type RecHit = { id: string; title: string; artist_display: string | null; score?: number };
      const titleArtistHits = (await titleArtistP) as RecHit[];
      const seenTA = new Set(titleArtistHits.map((h) => h.id));
      const hits = [
        ...titleArtistHits,
        ...(((recData as RecHit[] | null) ?? []).filter((h) => !seenTA.has(h.id))),
      ];
      if (hits.length === 0) {
        if (fresh()) setSongs([]);
        return;
      }
      const { data: rtRows } = await supabase!
        .from('release_tracks')
        .select(
          'recording_id, releases(is_canonical, release_groups(id, title, artist_display, cover_url))',
        )
        .in('recording_id', hits.map((h) => h.id));
      if (!fresh()) return;
      const rgMap: Record<string, any> = {};
      for (const row of (rtRows as any[] | null) ?? []) {
        const rg = row.releases?.release_groups;
        if (!rg) continue;
        if (row.releases?.is_canonical || !rgMap[row.recording_id]) {
          rgMap[row.recording_id] = rg;
        }
      }
      setSongs(
        hits
          .filter((h) => rgMap[h.id])
          .map((h) => ({
            id: h.id,
            title: h.title,
            artists: h.artist_display,
            score: h.score ?? null,
            release: {
              id: rgMap[h.id].id,
              title: rgMap[h.id].title,
              artist: rgMap[h.id].artist_display ?? '',
              coverUrl: rgMap[h.id].cover_url,
              releaseType: null,
              releaseDate: null,
              titleNative: null,
              artistNative: null,
            },
          })),
      );
    })();

    await Promise.allSettled([albumsP, artistsP, songsP, usersP]);
    if (fresh()) setSearching(false);
  }, []);

  useEffect(() => {
    if (!supabase || !userId || songs.length === 0) return;
    let cancelled = false;
    supabase
      .from('track_ratings')
      .select('recording_id, score')
      .eq('user_id', userId)
      .in('recording_id', songs.map((s) => s.id))
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('[search] track ratings failed:', error.message);
          return;
        }
        const rows = (data as { recording_id: string; score: number | null }[] | null) ?? [];
        setTrackScores((prev) => {
          const next = { ...prev };
          for (const r of rows) if (r.score != null) next[r.recording_id] = r.score;
          return next;
        });
      });
    return () => {
      cancelled = true;
    };
  }, [songs, userId]);

  // Debounced search on query change (300ms, like iOS)
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => runSearch(query), 300);
    return () => clearTimeout(debounceRef.current);
  }, [query, runSearch]);

  // Popular Searches telemetry — logs the query only once typing has settled
  // for 1.5s, separate from the 300ms debounce above that triggers the real
  // search RPCs. Routed through /api/search/popular's POST handler (service
  // role) rather than a direct client insert — confirmed live that a
  // logged-out (anon-role) client insert is rejected by this project's RLS,
  // the same trap search_misses' own real write path already avoids by
  // going through a server route instead of a raw client insert. Fire-and-
  // forget; failure is harmless, same spirit as the existing search_misses
  // writes.
  useEffect(() => {
    clearTimeout(logDebounceRef.current);
    const trimmed = query.trim();
    if (!isSearchable(trimmed)) return;
    logDebounceRef.current = setTimeout(() => {
      if (loggedQueryRef.current === trimmed) return;
      loggedQueryRef.current = trimmed;
      fetch('/api/search/popular', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: trimmed, platform: 'web' }),
      }).catch(() => {});
    }, 1500);
    return () => clearTimeout(logDebounceRef.current);
  }, [query]);

  // "All" is a reset action (always selects every category), not an
  // independent toggle, mutually exclusive with the individual category
  // pills — an EMPTY set *is* "All" (show every category), so selecting All
  // always clears any specific selection.
  function selectAllCategories() {
    setCategoryFilter(new Set());
  }

  // Choosing an individual category always deselects All (moving off the
  // empty set does that automatically). From All, the first tap narrows
  // down to just that one category rather than adding to an implicit
  // "everything" set; further taps multi-select normally. Deselecting the
  // last remaining category empties the set again, which — under this same
  // model — naturally falls back to All rather than needing a special case.
  function toggleCategory(cat: SearchCategory) {
    setCategoryFilter((prev) => {
      if (prev.size === 0) return new Set([cat]);
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }

  function addRelease(release: SJRelease) {
    if (!requireAuth()) return;
    setManualTarget({ release });
  }

  function dismiss(id: string) {
    setDismissedIds((prev) => new Set(prev).add(id));
  }

  async function rateSong(song: SongResult, score: number | null) {
    if (!userId) return;
    const prev = trackScores[song.id];
    const put = (v: number | null | undefined) =>
      setTrackScores((cur) => {
        const next = { ...cur };
        if (v == null) delete next[song.id];
        else next[song.id] = v;
        return next;
      });
    put(score);
    const { error } = await saveTrackRating(userId, song.id, score);
    if (error) put(prev);
  }

  async function saveQuickRating(score: number | null, release: SJRelease) {
    if (!userId) return;
    // Route through the app-wide store so the write propagates to every other
    // surface for this album (feed, charts, album page…), not just this page.
    await setRating(release.id, score);
    if (score == null) {
      // "Remove rating" from the modal used to silently no-op here
      setRatedIds((prev) => {
        const next = new Set(prev);
        next.delete(release.id);
        return next;
      });
      setSessionRatedIds((prev) => {
        const next = new Set(prev);
        next.delete(release.id);
        return next;
      });
      return;
    }
    markRated(release.id);
  }

  function markRated(id: string) {
    setRatedIds((prev) => new Set(prev).add(id));
    setSessionRatedIds((prev) => new Set(prev).add(id));
  }

  // Drag-to-rate: commit a quick score without opening the modal. Optimistically
  // marks the release rated so the card flips to its "rated" state immediately.
  function quickRate(release: SJRelease, score: number | null) {
    // Signed out, the optimistic ✓ would show for a write that never happens.
    if (!requireAuth()) return;
    // A drag back into the dead zone commits null → void the rating.
    if (score == null) {
      void saveQuickRating(null, release);
      return;
    }
    markRated(release.id);
    void saveQuickRating(score, release);
  }

  return (
    <div className="mx-auto max-w-5xl px-4 md:px-6 py-6">
      {/* Search bar */}
      <div className="flex items-center gap-2.5 px-4 h-12 rounded-xl bg-surface border border-divider focus-within:border-accent/60 transition max-w-2xl">
        <SearchIcon size={17} className="text-muted shrink-0" />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('sj.search.placeholder')}
          className="w-full bg-transparent text-[15px] text-ink placeholder-placeholder outline-none"
        />
        {searching ? (
          <span className="w-4 h-4 rounded-full border-2 border-divider border-t-accent animate-spin shrink-0" />
        ) : (
          query !== '' && (
            <button
              onClick={() => setQuery('')}
              aria-label={t('sj.search.clear')}
              className="text-muted hover:text-ink transition shrink-0"
            >
              <X size={16} />
            </button>
          )
        )}
      </div>

      {hasQuery && (
        <div className="flex gap-1.5 overflow-x-auto scrollbar-hide mt-3 max-w-2xl">
          <CategoryPill active={categoryFilter.size === 0} onClick={selectAllCategories}>
            {t('sj.search.all')}
          </CategoryPill>
          <CategoryPill active={categoryFilter.has('albums')} onClick={() => toggleCategory('albums')}>
            {t('sj.search.albums')}
          </CategoryPill>
          <CategoryPill active={categoryFilter.has('songs')} onClick={() => toggleCategory('songs')}>
            {t('sj.search.songs')}
          </CategoryPill>
          <CategoryPill active={categoryFilter.has('artists')} onClick={() => toggleCategory('artists')}>
            {t('sj.search.artists')}
          </CategoryPill>
          <CategoryPill active={categoryFilter.has('users')} onClick={() => toggleCategory('users')}>
            {t('sj.search.users')}
          </CategoryPill>
        </div>
      )}

      {hasQuery ? (
        <SearchResults
          artists={categoryFilter.size === 0 || categoryFilter.has('artists') ? artists : []}
          albums={categoryFilter.size === 0 || categoryFilter.has('albums')
              ? albums.filter((a) => !dismissedIds.has(a.id))
              : []}
          songs={categoryFilter.size === 0 || categoryFilter.has('songs') ? songs : []}
          users={categoryFilter.size === 0 || categoryFilter.has('users') ? users : []}
          searching={searching}
          query={query}
          ratedIds={ratedIds}
          sessionRatedIds={sessionRatedIds}
          trackScores={trackScores}
          onAdd={addRelease}
          onRate={quickRate}
          onRateSong={(song, score) => void rateSong(song, score)}
          onRateSongPrecise={(song) =>
            setManualTarget({
              release: song.release,
              track: { recordingId: song.id, title: song.title },
            })
          }
          onNotInterested={dismiss}
        />
      ) : (
        <>
          <PopularSearchChips onSelect={setQuery} />
          <Discovery
            ratedIds={ratedIds}
            sessionRatedIds={sessionRatedIds}
            dismissedIds={dismissedIds}
            onAdd={addRelease}
            onRate={quickRate}
            onNotInterested={dismiss}
          />
        </>
      )}

      {manualTarget && (
        <ManualRateModal
          open
          onClose={() => setManualTarget(null)}
          release={manualTarget.release}
          track={manualTarget.track ?? null}
          existingScore={
            manualTarget.track ? trackScores[manualTarget.track.recordingId] ?? null : null
          }
          ratingStep={ratingStep}
          onSave={(score) => {
            const tr = manualTarget.track;
            if (!tr) return saveQuickRating(score, manualTarget.release);
            const song = songs.find((x) => x.id === tr.recordingId);
            return song ? rateSong(song, score) : undefined;
          }}
        />
      )}
    </div>
  );
}

// ── Search results ──────────────────────────────────────────────────────────

function SearchResults({
  artists,
  albums,
  songs,
  users,
  searching,
  query,
  ratedIds,
  sessionRatedIds,
  trackScores,
  onAdd,
  onRate,
  onRateSong,
  onRateSongPrecise,
  onNotInterested,
}: {
  artists: SearchArtistRPC[];
  albums: SearchAlbumResult[];
  songs: SongResult[];
  users: SearchUserRPC[];
  searching: boolean;
  query: string;
  ratedIds: Set<string>;
  sessionRatedIds: Set<string>;
  trackScores: Record<string, number>;
  onAdd: (release: SJRelease) => void;
  onRate: (release: SJRelease, score: number | null) => void;
  onRateSong: (song: SongResult, score: number | null) => void;
  onRateSongPrecise: (song: SongResult) => void;
  onNotInterested: (id: string) => void;
}) {
  const { t } = useLanguage();
  const { profile } = useSession();
  const ratingStep = profile?.manual_rating_step ?? 0.5;
  const hasAny =
    artists.length > 0 || albums.length > 0 || songs.length > 0 || users.length > 0;

  // One menu instance for the whole artist column (see useContextMenuFor),
  // shared with the Top Match card below when the top match is an artist.
  const { onContextMenu: onArtistContextMenu, menu: artistContextMenu } =
    useContextMenuFor<SearchArtistRPC>((a) => [
      {
        key: 'open-new-tab',
        label: t('sj.context.openNewTab'),
        icon: <ExternalLink size={15} />,
        onSelect: () => openInNewTab(`/artist/${a.id}`),
      },
    ]);

  const { onContextMenu: onUserContextMenu, menu: userContextMenu } =
    useContextMenuFor<SearchUserRPC>((u) => [
      {
        key: 'open-new-tab',
        label: t('sj.context.openNewTab'),
        icon: <ExternalLink size={15} />,
        onSelect: () => openInNewTab(`/profile/${u.username}`),
      },
    ]);

  if (!hasAny) {
    if (searching || !isSearchable(query)) return <div className="py-20" />;
    return (
      <div className="py-24 flex flex-col items-center gap-3">
        <SearchIcon size={40} className="text-divider" />
        <p className="text-[14.5px] text-muted">
          {t('sj.search.noResults').replace('{q}', query)}
        </p>
      </div>
    );
  }

  // Each category is ranked internally, but scores are comparable across
  // categories (same scale, see 20260923000000) — pull whichever category's
  // best hit is the stronger match out into its own card above both
  // sections, so a great album match isn't buried under a mediocre artist
  // list (or vice versa).
  const topResult = pickTopResult(artists, albums, songs, query);
  const restArtists = topResult?.kind === 'artist' ? artists.slice(1) : artists;
  const restAlbums = topResult?.kind === 'album' ? albums.slice(1) : albums;
  const restSongs = topResult?.kind === 'song' ? songs.filter((s) => s.id !== topResult.song.id) : songs;

  return (
    <div className="mt-7">
      {topResult && (
        <section className="mb-7">
          <SectionLabel>{t('sj.search.topMatch')}</SectionLabel>
          {topResult.kind === 'artist' ? (
            <ul className="max-w-sm rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
              <ArtistRow artist={topResult.artist} onContextMenu={onArtistContextMenu} />
            </ul>
          ) : topResult.kind === 'song' ? (
            <ul className="max-w-md rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
              <SongRow
                song={topResult.song}
                score={trackScores[topResult.song.id] ?? null}
                ratingStep={ratingStep}
                onRatePrecise={() => onRateSongPrecise(topResult.song)}
                onRate={(score) => onRateSong(topResult.song, score)}
              />
            </ul>
          ) : (
            // w-36, matching the compact card size Discovery's shelves already
            // use (AlbumCard's bare w-full otherwise fills whatever container
            // it's given, which — alone in this row — read as oversized).
            <div className="w-36">
              <AlbumCard
                release={topResult.album}
                ratingStep={ratingStep}
                onAdd={() => onAdd(topResult.album)}
                onRate={(score) => onRate(topResult.album, score)}
                onNotInterested={() => onNotInterested(topResult.album.id)}
              />
            </div>
          )}
        </section>
      )}

      <div className="grid lg:grid-cols-[280px_1fr] gap-8 items-start">
        {/* Artists (left column on desktop) */}
        {restArtists.length > 0 && (
          <section className="lg:sticky lg:top-[76px]">
            <SectionLabel>{t('sj.search.artists')}</SectionLabel>
            <ul className="rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
              {restArtists.map((a) => (
                <ArtistRow key={a.id} artist={a} onContextMenu={onArtistContextMenu} />
              ))}
            </ul>
            {artistContextMenu}
          </section>
        )}

        <div className={restArtists.length === 0 ? 'lg:col-span-2' : ''}>
          {/* Albums grid */}
          {restAlbums.length > 0 && (
            <section>
              <SectionLabel>{t('sj.search.albums')}</SectionLabel>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-4">
                {restAlbums.map((release) => (
                  <AlbumCard
                    key={release.id}
                    release={release}
                    ratingStep={ratingStep}
                    onAdd={() => onAdd(release)}
                    onRate={(score) => onRate(release, score)}
                    onNotInterested={() => onNotInterested(release.id)}
                  />
                ))}
              </div>
            </section>
          )}

          {/* Songs */}
          {restSongs.length > 0 && (
            <section className="mt-8">
              <SectionLabel>{t('sj.search.songs')}</SectionLabel>
              <ul className="rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
                {restSongs.map((song) => (
                  <SongRow
                    key={song.id}
                    song={song}
                    score={trackScores[song.id] ?? null}
                    ratingStep={ratingStep}
                    onRatePrecise={() => onRateSongPrecise(song)}
                    onRate={(score) => onRateSong(song, score)}
                  />
                ))}
              </ul>
            </section>
          )}

          {/* Users */}
          {users.length > 0 && (
            <section className="mt-8">
              <SectionLabel>{t('sj.search.users')}</SectionLabel>
              <ul className="rounded-2xl bg-surface border border-divider/60 divide-y divide-divider overflow-hidden">
                {users.map((u) => (
                  <UserRow key={u.id} user={u} onContextMenu={onUserContextMenu} />
                ))}
              </ul>
              {userContextMenu}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function ArtistRow({
  artist: a,
  onContextMenu,
}: {
  artist: SearchArtistRPC;
  onContextMenu: (e: React.MouseEvent, a: SearchArtistRPC) => void;
}) {
  const { t } = useLanguage();
  const native = a.name_native && isPredominantlyHangul(a.name_native) ? a.name_native : null;
  return (
    <li onContextMenu={(e) => onContextMenu(e, a)}>
      <ArtistLink
        href={`/artist/${a.id}`}
        className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-page/60 transition"
      >
        {a.cover_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={a.cover_url}
            alt=""
            className="w-11 h-11 rounded-full object-cover shrink-0"
          />
        ) : (
          <span className="flex w-11 h-11 rounded-full bg-divider text-muted items-center justify-center text-[15px] font-bold shrink-0">
            {a.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-semibold text-ink truncate">{a.name}</span>
          {native && <span className="block text-[11.5px] text-muted truncate">{native}</span>}
          <span className="block text-[11.5px] text-muted">
            {a.release_count === 1
              ? t('sj.search.oneRelease')
              : t('sj.search.nReleases').replace('{n}', String(a.release_count))}
          </span>
        </span>
        <ChevronRight size={13} className="text-divider" />
      </ArtistLink>
    </li>
  );
}

function UserRow({
  user: u,
  onContextMenu,
}: {
  user: SearchUserRPC;
  onContextMenu: (e: React.MouseEvent, u: SearchUserRPC) => void;
}) {
  const label = u.display_name || u.username;
  return (
    <li onContextMenu={(e) => onContextMenu(e, u)}>
      <Link
        href={`/profile/${u.username}`}
        className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-page/60 transition"
      >
        {u.avatar_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={avatarSrc(u.avatar_url, 44)}
            alt=""
            loading="lazy"
            className="w-11 h-11 rounded-full object-cover shrink-0"
          />
        ) : (
          <span className="flex w-11 h-11 rounded-full bg-divider text-muted items-center justify-center text-[15px] font-bold shrink-0">
            {label.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-semibold text-ink truncate">{label}</span>
          <span className="block text-[11.5px] text-muted truncate">@{u.username}</span>
        </span>
        <ChevronRight size={13} className="text-divider" />
      </Link>
    </li>
  );
}

// ── Popular Searches (empty query) ──────────────────────────────────────────

/** Cross-user trending query chips, fed by /api/search/popular (Redis-cached,
 *  mirrors /api/discovery). Renders nothing while empty — the route itself
 *  already hides a too-sparse list rather than returning a half-populated one. */
function PopularSearchChips({ onSelect }: { onSelect: (q: string) => void }) {
  const { t } = useLanguage();
  const [queries, setQueries] = useState<string[]>([]);

  useEffect(() => {
    fetch('/api/search/popular')
      .then((r) => (r.ok ? r.json() : { queries: [] }))
      .then((d: { queries?: string[] }) => setQueries(d.queries ?? []))
      .catch(() => {});
  }, []);

  if (queries.length === 0) return null;

  return (
    <div className="mt-6">
      <SectionLabel>{t('sj.search.popularSearches')}</SectionLabel>
      <div className="flex gap-1.5 overflow-x-auto scrollbar-hide">
        {queries.map((q) => (
          <button
            key={q}
            onClick={() => onSelect(q)}
            className="px-3 py-1 rounded-full text-[12px] font-medium whitespace-nowrap transition bg-page text-muted border border-divider hover:text-ink"
          >
            {q}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Discovery (empty query) ─────────────────────────────────────────────────

function Discovery({
  ratedIds,
  sessionRatedIds,
  dismissedIds,
  onAdd,
  onRate,
  onNotInterested,
}: {
  ratedIds: Set<string>;
  sessionRatedIds: Set<string>;
  dismissedIds: Set<string>;
  onAdd: (release: SJRelease) => void;
  onRate: (release: SJRelease, score: number | null) => void;
  onNotInterested: (id: string) => void;
}) {
  const { t } = useLanguage();
  const { userId, ready, profile } = useSession();
  const ratingStep = profile?.manual_rating_step ?? 0.5;
  const [tasteAlbums, setTasteAlbums] = useState<SJRelease[]>([]);
  const [personalized, setPersonalized] = useState<SJRelease[]>([]);
  const [worlds, setWorlds] = useState<{ label: string; albums: SJRelease[] }[]>([]);
  const [blockedArtists, setBlockedArtists] = useState<Set<string>>(new Set());
  const [popular, setPopular] = useState<SJRelease[]>([]);
  const [newReleases, setNewReleases] = useState<SJRelease[]>([]);
  const [trending, setTrending] = useState<SJRelease[]>([]);
  // Separate flags: the shared shelves (/api/discovery, ~0.1s) used to wait for
  // the personal ones (/api/recommendations), which made the whole tab as slow
  // as the slowest request (2026-10-12).
  const [globalLoading, setGlobalLoading] = useState(true);
  const [personalLoading, setPersonalLoading] = useState(true);

  useEffect(() => {
    if (!supabase || !ready) return;
    let cancelled = false;

    const mapRows = (rows: any[] | null): SJRelease[] =>
      (rows ?? []).map((r) => ({
        id: r.id,
        title: r.title,
        artist: r.artist_display,
        coverUrl: r.cover_url,
        releaseType: r.release_group_type,
        releaseDate: r.first_release_date,
        titleNative: r.native_title,
        artistNative: null,
      }));

    (async () => {
      // Popular (prestige-ranked) / New Releases / Trending (bot-weighted) —
      // one globally-cached service-role route (/api/discovery). Falls back to
      // the old client-side queries if it fails, so a route outage degrades
      // rather than blanks the rows.
      const globalP = (async () => {
        try {
          const res = await fetch('/api/discovery');
          if (!res.ok) throw new Error(`discovery ${res.status}`);
          const payload: { popular: any[]; newReleases: any[]; trending: any[] } =
            await res.json();
          if (cancelled) return;
          setPopular(mapRows(payload.popular));
          setNewReleases(mapRows(payload.newReleases));
          setTrending(mapRows(payload.trending));
          return;
        } catch (err) {
          console.warn('[search] discovery route failed, using fallback:', err);
        }

        // Fallback: newest-first list (the old "Popular") only — the old
        // client-side trending had no bot filter, so it's not worth keeping.
        const { data } = await supabase!
          .from('release_groups')
          .select(RG_COLS)
          .in('release_group_type', ['album', 'ep'])
          .not('cover_url', 'is', null)
          .or(releasedFilter())
          .order('first_release_date', { ascending: false, nullsFirst: false })
          .limit(50);
        if (!cancelled) setNewReleases(mapRows(data as any[]));
      })();

      // From Your Taste (loved artists) + For You (taste-cluster reranked
      // discovery) — served by /api/recommendations (server-side, low-rated
      // artists suppressed, already-rated albums excluded). Falls back to the
      // old client-side loved-artist queries if the route fails, so a route
      // outage degrades rather than blanks the rows.
      const personalP = (async () => {
        if (!userId) return;
        try {
          const { data: sessionData } = await supabase!.auth.getSession();
          const token = sessionData.session?.access_token;
          if (!token) throw new Error('no session');
          const res = await fetch('/api/recommendations', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) throw new Error(`recs ${res.status}`);
          const payload: {
            fromYourTaste: any[];
            forYou: any[];
            worlds?: { label: string; albums: any[] }[];
            blockedArtists?: string[];
          } = await res.json();
          if (cancelled) return;
          setTasteAlbums(mapRows(payload.fromYourTaste));
          setPersonalized(mapRows(payload.forYou));
          setWorlds(
            (payload.worlds ?? []).map((w) => ({ label: w.label, albums: mapRows(w.albums) })),
          );
          // Popular/Trending are assembled from globally-shared queries — the
          // per-user ≤1.5★ artist suppression is applied to them client-side.
          setBlockedArtists(new Set(payload.blockedArtists ?? []));
          return;
        } catch (err) {
          console.warn('[search] recommendations route failed, using fallback:', err);
        }

        // Fallback: albums by artists the user rated ≥ 4 (client-side).
        const { data: ratedRows } = await supabase!
          .from('ratings')
          .select('score, release_groups(artist_display)')
          .eq('user_id', userId)
          .limit(200);
        if (cancelled) return;
        const all = (ratedRows as any[] | null) ?? [];
        const lovedArtists = Array.from(
          new Set(
            all
              .filter((r) => (r.score ?? 0) >= 4)
              .map((r) => r.release_groups?.artist_display)
              .filter(Boolean),
          ),
        ).slice(0, 30);

        if (lovedArtists.length > 0) {
          const { data } = await supabase!
            .from('release_groups')
            .select(RG_COLS)
            .in('artist_display', lovedArtists)
            .in('release_group_type', ['album', 'ep'])
            .not('cover_url', 'is', null)
            .or(releasedFilter())
            .order('first_release_date', { ascending: false, nullsFirst: false })
            .limit(200);
          if (cancelled) return;
          // Cap 3 per artist so one prolific artist doesn't flood the row
          const perArtist: Record<string, number> = {};
          const capped: SJRelease[] = [];
          for (const album of mapRows(data as any[])) {
            const n = perArtist[album.artist] ?? 0;
            if (n < 3) {
              capped.push(album);
              perArtist[album.artist] = n + 1;
            }
          }
          // Shuffle
          for (let i = capped.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [capped[i], capped[j]] = [capped[j], capped[i]];
          }
          setTasteAlbums(capped);
        }
      })();

      void globalP.finally(() => !cancelled && setGlobalLoading(false));
      void personalP.finally(() => !cancelled && setPersonalLoading(false));
      await Promise.all([globalP, personalP]);
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, userId]);

  const visible = (albums: SJRelease[]) =>
    albums.filter(
      (a) =>
        (!ratedIds.has(a.id) || sessionRatedIds.has(a.id)) &&
        !blockedArtists.has(a.artist) &&
        !dismissedIds.has(a.id),
    );

  const shelfSkeleton = (key: number) => (
    <div key={key} aria-hidden>
      <SkeletonLine w="w-40" h="h-6" className="mb-3" />
      <div className="flex gap-4 overflow-hidden">
        {Array.from({ length: 6 }).map((_, j) => (
          <Skeleton key={j} className="w-36 h-48 rounded-xl bg-surface shrink-0" />
        ))}
      </div>
    </div>
  );

  if (globalLoading && personalLoading) {
    return <div className="mt-8 space-y-8">{[0, 1].map(shelfSkeleton)}</div>;
  }

  const sections: { title: string; albums: SJRelease[] }[] = [
    { title: t('sj.search.fromYourTaste'), albums: visible(tasteAlbums) },
    { title: t('sj.search.forYou'), albums: visible(personalized) },
    ...worlds.map((w) => ({
      title: t('sj.search.becauseYouLove').replace('{genre}', w.label),
      albums: visible(w.albums),
    })),
    { title: t('sj.search.popular'), albums: visible(popular) },
    { title: t('sj.search.trending'), albums: visible(trending) },
    { title: t('sj.search.newReleases'), albums: visible(newReleases) },
  ].filter((s) => s.albums.length > 0);

  return (
    <div className="mt-8 space-y-9 pb-10">
      {/* Personal rows sort first; hold their place while they're still coming. */}
      {personalLoading && !!userId && shelfSkeleton(-1)}
      {sections.map(({ title, albums }) => (
        <section key={title}>
          <h2 className="text-[19px] font-bold text-ink mb-3">{title}</h2>
          <DragScrollShelf scrollClassName="gap-4 pb-2.5">
            {albums.slice(0, 24).map((release) => (
              <div key={release.id} className="w-36 shrink-0">
                <AlbumCard
                  release={release}
                  ratingStep={ratingStep}
                  onAdd={() => onAdd(release)}
                  onRate={(score) => onRate(release, score)}
                  onNotInterested={() => onNotInterested(release.id)}
                />
              </div>
            ))}
          </DragScrollShelf>
        </section>
      ))}
    </div>
  );
}

/** Round-rectangular filter pill — same visual convention as charts/page.tsx's
 *  FilterRow, reused here for the search category filter row. */
function CategoryPill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1 rounded-full text-[12px] font-medium whitespace-nowrap transition ${
        active ? 'bg-accent text-white' : 'bg-page text-muted border border-divider hover:text-ink'
      }`}
    >
      {children}
    </button>
  );
}

// ── Shared cards ────────────────────────────────────────────────────────────

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-[11px] font-semibold tracking-[0.1em] uppercase text-muted mb-3">
      {children}
    </h2>
  );
}

/** Cover overlays: revealed on hover/focus, always shown on touch (no hover). */
const REVEAL =
  'opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition';

function AlbumCard({
  release,
  ratingStep = 0.5,
  onAdd,
  onRate,
  onNotInterested,
}: {
  release: SJRelease;
  ratingStep?: number;
  onAdd: () => void;
  onRate: (score: number | null) => void;
  onNotInterested?: () => void;
}) {
  const { t } = useLanguage();
  const router = useRouter();
  const { isSaved, openChange } = useMixTarget();
  const artistId = useArtistIdFor(release.id);
  const menuAnchorRef = useRef<HTMLDivElement>(null);
  const myScore = useRating(release.id);
  const mixItem = { kind: 'album' as const, releaseGroupId: release.id };
  const mixMeta = { coverUrl: release.coverUrl, title: release.title };
  const artistName = displayName(release.artist, release.artistNative);

  return (
    <div className="group">
      <AlbumPeek
        releaseId={release.id}
        title={displayName(release.title, release.titleNative)}
        artist={artistName}
        release={release}
        onNotInterested={onNotInterested}
        className="relative"
      >
        <Link href={`/album/${release.id}`} draggable={false}>
          <Cover url={release.coverUrl} className="w-full aspect-square" rounded="rounded-xl" />
        </Link>
        <div ref={menuAnchorRef} className={`absolute top-2 left-2 ${REVEAL}`}>
          <AlbumOverflowMenu
            releaseGroupId={release.id}
            onNotInterested={onNotInterested}
            size={26}
            items={[
              {
                key: 'save-to-other-mix',
                label: t('sj.mix.saveToAnother'),
                icon: <BookmarkPlus size={15} />,
                onSelect: () => {
                  if (menuAnchorRef.current) openChange(mixItem, menuAnchorRef.current, mixMeta);
                },
              },
              ...(artistId
                ? [
                    {
                      key: 'go-to-artist',
                      label: t('sj.context.goToArtist'),
                      icon: <User size={15} />,
                      onSelect: () => router.push(`/artist/${artistId}`),
                    },
                  ]
                : []),
              {
                key: 'open-new-tab',
                label: t('sj.context.openNewTab'),
                icon: <ExternalLink size={15} />,
                onSelect: () => openInNewTab(`/album/${release.id}`),
              },
            ]}
          />
        </div>
        <SaveToMixButton
          item={mixItem}
          meta={mixMeta}
          size={26}
          // A saved album keeps its filled bookmark visible — that's state, not chrome.
          className={`absolute top-2 right-2 ${isSaved(mixItem) ? '' : REVEAL}`}
        />
        {/* Rated → the flower shows your score (same as home's feed cards) and
            stays re-ratable; the score comes from the app-wide RatingsStore. */}
        <FlowerRateControl
          ariaLabel={`${t('sj.rate.rateTooltip')} ${release.title}`}
          onRate={onRate}
          onRequestPrecise={onAdd}
          currentScore={myScore ?? null}
          size={30}
          className="absolute bottom-2 right-2 opacity-90 group-hover:opacity-100 transition"
          ratingStep={ratingStep}
        />
      </AlbumPeek>
      {/* Title → album, artist → artist: two links, not one wrapping both. */}
      <Link
        href={`/album/${release.id}`}
        draggable={false}
        className="block mt-1.5 text-[13px] font-semibold text-ink truncate hover:underline"
      >
        {displayName(release.title, release.titleNative)}
      </Link>
      <p className="flex items-center gap-1.5 text-[12px] text-muted min-w-0">
        <span className="px-1 py-0.5 rounded bg-accent/10 text-accent text-[9px] font-medium shrink-0">
          {t(typeLabelKey(release.releaseType))}
        </span>
        {artistId ? (
          <ArtistLink
            href={`/artist/${artistId}`}
            className="truncate hover:text-ink hover:underline"
          >
            {artistName}
          </ArtistLink>
        ) : (
          <span className="truncate">{artistName}</span>
        )}
      </p>
    </div>
  );
}

/**
 * A song result. Rating here rates the *track* (track_ratings), not its album —
 * the score chip shows your existing track score and reopens the precise sheet.
 */
function SongRow({
  song,
  score,
  ratingStep = 0.5,
  onRatePrecise,
  onRate,
}: {
  song: SongResult;
  score: number | null;
  ratingStep?: number;
  onRatePrecise: () => void;
  onRate: (score: number | null) => void;
}) {
  const { t } = useLanguage();
  const router = useRouter();
  const { requireAuth } = useSession();
  const { isSaved, openChange } = useMixTarget();
  const pointRef = useRef({ x: 0, y: 0 });
  const mixItem = {
    kind: 'song' as const,
    recordingId: song.id,
    releaseGroupId: song.release.id,
  };
  const mixMeta = { coverUrl: song.release.coverUrl, title: song.title };
  const href = trackAnchorHref(song.release.id, song.id);

  // Right-click parity with album cards (whose menu rides on AlbumPeek).
  const { onContextMenu, menu } = useContextMenu([
    {
      key: 'rate',
      label: t('sj.context.rate'),
      icon: <FlowerGlyph size={14} src="/icon-flower.svg" />,
      onSelect: () => requireAuth() && onRatePrecise(),
    },
    {
      key: 'save-to-other-mix',
      label: t('sj.mix.saveToAnother'),
      icon: <BookmarkPlus size={15} />,
      onSelect: () => openChange(mixItem, pointRef.current, mixMeta),
    },
    {
      key: 'open-album',
      label: t('sj.context.openAlbum'),
      icon: <ChevronRight size={15} />,
      onSelect: () => router.push(`/album/${song.release.id}`),
    },
    {
      key: 'open-new-tab',
      label: t('sj.context.openNewTab'),
      icon: <ExternalLink size={15} />,
      onSelect: () => openInNewTab(href),
    },
  ]);

  return (
    <li
      onContextMenu={(e) => {
        pointRef.current = { x: e.clientX, y: e.clientY };
        onContextMenu(e);
      }}
      className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-page/60 transition group"
    >
      {menu}
      <Link href={href} className="flex items-center gap-3 min-w-0 flex-1">
        <Cover url={song.release.coverUrl} className="w-11 h-11" rounded="rounded-md" />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5">
            <span className="text-[13.5px] font-semibold text-ink truncate">{song.title}</span>
            <span className="px-1 py-0.5 rounded bg-accent/10 text-accent text-[9px] font-medium shrink-0">
              {t('sj.type.song')}
            </span>
          </span>
          <span className="block text-[12px] text-muted truncate">
            {song.artists ?? song.release.artist} · {song.release.title}
          </span>
        </span>
      </Link>
      <SaveToMixButton
        item={mixItem}
        meta={mixMeta}
        variant="inline"
        size={30}
        className={`shrink-0 ${isSaved(mixItem) ? '' : REVEAL}`}
      />
      {score != null ? (
        <button
          type="button"
          onClick={onRatePrecise}
          aria-label={`${t('sj.context.rate')} ${song.title}`}
          className="shrink-0 min-w-[30px] h-[30px] px-1.5 rounded-full bg-accent/10 text-accent text-[12px] font-bold tabular-nums hover:bg-accent/20 transition"
        >
          {formatScore(score)}
        </button>
      ) : (
        <FlowerRateControl
          ariaLabel={`${t('sj.context.rate')} ${song.title}`}
          onRate={(s) => requireAuth() && onRate(s)}
          onRequestPrecise={() => requireAuth() && onRatePrecise()}
          size={30}
          className="shrink-0 !bg-accent/[0.12] !shadow-none"
          ratingStep={ratingStep}
        />
      )}
    </li>
  );
}
